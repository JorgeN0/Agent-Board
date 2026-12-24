'use strict';

// The terminal tabs the agents run in: starting them, finding them again and placing them.

const vscode = require('vscode');
const agentsLib = require('./agents');
const dialogs = require('./dialogs');
const folderLock = require('./folder-lock');

const { AGENTS } = agentsLib;

// What this window started: from terminal to { agent, folder, isReview, action, at }.
// It keeps working when a tab is renamed. After a window reload it is empty, and names are used.
const started = new WeakMap();

// Two windows must not work in one folder, so an agent's terminal holds the folder's lock.
const held = new Map(); // terminal -> gives the lock free
let storage; // Where the locks are, shared with the chats.

const setUp = (locks) => { storage = locks; };

function hold(terminal, folder, isReview) {
  held.set(terminal, folderLock.take(storage, { folder, isReview }));
}

function release(terminal) {
  held.get(terminal)?.();
  held.delete(terminal);
}

const releaseAll = () => [...held.keys()].forEach(release);

/** After a window reload the terminals are back, but not their locks. */
function holdFound(tasks) {
  for (const { folder } of tasks) {
    for (const agent of Object.keys(AGENTS)) {
      for (const isReview of [false, true]) {
        const terminal = findTab(agent, folder, isReview);
        if (terminal && !held.has(terminal) && !folderLock.isTaken(storage, { folder, isReview })) hold(terminal, folder, isReview);
      }
    }
  }
}

function findTab(agent, folder, isReview = false) {
  const names = agentsLib.tabNamesOf(agent, folder, isReview);
  return vscode.window.terminals.find((terminal) => {
    if (terminal.exitStatus) return false;
    const tab = started.get(terminal);
    if (!tab) return names.includes(terminal.name);
    return tab.agent === agent && tab.folder === folder && tab.isReview === isReview;
  });
}

/** The agent with an open (non-review) tab in this folder, whatever branch it is on by now. */
function workingTab(folder) {
  for (const agent of Object.keys(AGENTS)) {
    const terminal = findTab(agent, folder);
    if (terminal) return { agent, show: () => terminal.show() };
  }
  return undefined;
}

/** An agent's work and review tab names for a folder. With no folder, the fixed start of each name. */
const tabNames = (agent, folder) => [false, true].flatMap((isReview) => agentsLib.tabNamesOf(agent, folder, isReview));

const isTabOf = (agent, name) => tabNames(agent, '').some((start) => name.startsWith(start));

const isOurTerminal = (terminal) =>
  started.has(terminal) || Object.keys(AGENTS).some((agent) => isTabOf(agent, terminal.name));

/**
 * Puts the two agents side by side: a tab goes in the column the other agent is not using. The
 * other agent's tab for the same task counts first, so a review never covers the work it reviews.
 * `chatTabs` are the names of its chat tabs for this task, which carry the task's title.
 */
function columnFor(agent, folder, chatTabs = []) {
  const other = agentsLib.otherAgent(agent);
  const sameTask = [...tabNames(other, folder), ...chatTabs];
  const groupWith = (matches) => vscode.window.tabGroups.all.find((g) => g.tabs.some((tab) => matches(tab.label)));
  const group = groupWith((label) => sameTask.includes(label)) || groupWith((label) => isTabOf(other, label));
  if (!group) return vscode.ViewColumn.Active;
  return group.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
}

function launchSettings() {
  const config = vscode.workspace.getConfiguration('agentBoard');
  return Object.fromEntries(['claudePath', 'codexPath', 'codexModel', 'astraModel', 'programs'].map((key) => [key, config.get(key)]));
}

/** Stops with a clear message if the agent's program is not on this computer. */
function requireProgram(agent) {
  const program = agentsLib.programFor(agent, launchSettings());
  if (agentsLib.programExists(program)) return;
  const { pathSetting } = AGENTS[agent];
  const setting = pathSetting ? `agentBoard.${pathSetting}` : `agentBoard.programs, under "${agent}"`;
  throw new Error(`Could not find the program "${program}". Install it, or put its full path in the setting ${setting}.`);
}

function startAgent(task, agent, action, prompt) {
  const launch = agentsLib.buildLaunch(agent, action, prompt, launchSettings());
  openTerminal(task, agent, launch, action === 'review', action);
}

/** Continues a conversation of the chat panel in a terminal. */
function resumeInTerminal(task, agent, id, isReview) {
  openTerminal(task, agent, agentsLib.buildResume(agent, id, isReview, launchSettings()), isReview, 'resume');
}

function openTerminal(task, agent, { program, args, env }, isReview, action) {
  requireProgram(agent);
  if (folderLock.isReserved(task.folder)) {
    throw new Error('The files of this task are being changed right now. Try again in a moment.');
  }
  if (folderLock.isTaken(storage, { folder: task.folder, isReview })) {
    throw new Error('Another VS Code window has an agent working on this task.');
  }
  // The program and its arguments are passed separately, never as one command line, so nothing in
  // a task description can run as a command.
  const terminal = vscode.window.createTerminal({
    name: agentsLib.tabName(agent, task.folder, isReview),
    cwd: task.folder,
    shellPath: program,
    shellArgs: args,
    env,
    iconPath: new vscode.ThemeIcon(isReview ? 'eye' : 'terminal'),
    location: { viewColumn: columnFor(agent, task.folder) },
  });
  started.set(terminal, { agent, folder: task.folder, isReview, action, at: Date.now() });
  hold(terminal, task.folder, isReview);
  terminal.show();
}

/** Both programs stop at once when there is nothing to continue. Says what to do about it. */
function explainQuickExit(terminal) {
  const tab = started.get(terminal);
  if (tab?.action !== 'continue' || !terminal.exitStatus?.code || Date.now() - tab.at > 10_000) return;
  dialogs.tell('warning', `${AGENTS[tab.agent].label} stopped right away. If this task has no earlier conversation, open it again and choose "Start fresh".`);
}

// ---------------------------------------------------------------------------------------------
// Plain terminals, for the user

const plain = new Map(); // terminal -> folder
const running = new Set(); // Terminals in which a command runs.

const openPlain = (name, folder) => {
  const terminal = vscode.window.createTerminal({ name, cwd: folder });
  plain.set(terminal, folder);
  terminal.show();
};

/** Closes those in a removed folder where nothing runs, as far as VS Code can tell. */
function closeIdle(folder) {
  for (const [terminal, at] of plain) {
    // Without shell integration only a terminal nobody has typed in is known to be idle.
    const isIdle = !running.has(terminal) && (terminal.shellIntegration || terminal.state?.isInteractedWith === false);
    if (at === folder && isIdle) terminal.dispose();
  }
}

const watch = () => [
  vscode.window.onDidStartTerminalShellExecution(({ terminal }) => running.add(terminal)),
  vscode.window.onDidEndTerminalShellExecution(({ terminal }) => running.delete(terminal)),
  vscode.window.onDidCloseTerminal((terminal) => {
    release(terminal);
    plain.delete(terminal);
    running.delete(terminal);
  }),
];

module.exports = {
  setUp, holdFound, releaseAll, openPlain, closeIdle, watch,
  findTab, workingTab, isOurTerminal, columnFor, launchSettings, requireProgram, startAgent, resumeInTerminal, explainQuickExit,
};
