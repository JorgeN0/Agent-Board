'use strict';

const path = require('node:path');
const vscode = require('vscode');
const gitLib = require('./lib/git');
const agentsLib = require('./lib/agents');

const { AGENTS } = agentsLib;
const VIEW = 'agentBoard.tasks';
const ORIGINAL_SCHEME = 'agent-board-original';

function activate(context) {
  const changed = new vscode.EventEmitter();
  const refresh = () => changed.fire();
  const view = vscode.window.createTreeView(VIEW, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren: (row) => (row ? [] : loadRows(view)),
      getTreeItem: toTreeItem,
    },
  });

  /**
   * Registers a command that reports its errors to the user, then reloads the list. A second click
   * on the same thing is ignored until the first is finished, so it cannot start two agents.
   */
  const running = new Set();
  const command = (name, run) =>
    vscode.commands.registerCommand(`agentBoard.${name}`, async (clicked) => {
      const row = clicked || view.selection[0];
      const key = `${name} ${name === 'newTask' ? '' : row?.task?.folder}`;
      if (running.has(key)) return;
      running.add(key);
      try {
        await run(row);
      } catch (error) {
        vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
      } finally {
        running.delete(key);
      }
      refresh();
    });
  const refreshIfOurs = (terminal) => {
    if (started.has(terminal) || isOurTab(terminal.name)) refresh();
  };

  context.subscriptions.push(
    changed,
    view,
    vscode.workspace.registerTextDocumentContentProvider(ORIGINAL_SCHEME, {
      provideTextDocumentContent(uri) {
        const { folder, commit, file } = JSON.parse(uri.query);
        return gitLib.readOriginal(folder, commit, file);
      },
    }),
    command('newTask', newTask),
    command('refresh', () => {}),
    command('openAgent', (row) => row && openAgent(row)),
    command('reviewChanges', (row) => row && reviewChanges(row)),
    command('handOver', (row) => row && handOver(row)),
    view.onDidChangeVisibility(({ visible }) => visible && refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.window.onDidOpenTerminal(refreshIfOurs),
    vscode.window.onDidCloseTerminal((terminal) => {
      explainQuickExit(terminal);
      refreshIfOurs(terminal);
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// The list

/** Version 1 works on one project per window: the first folder that is open. */
function projectFolder() {
  const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file');
  if (!folder) throw new Error('Open a folder that is a Git repository first.');
  return folder.uri.fsPath;
}

async function loadProject() {
  try {
    return await gitLib.listTasks(projectFolder());
  } catch (error) {
    if (error.notARepo) throw new Error('The open folder is not a Git repository.');
    throw error;
  }
}

async function loadRows(view) {
  let project;
  try {
    project = await loadProject();
  } catch (error) {
    setReady(false);
    view.message = error.message;
    return [];
  }
  view.message = undefined;
  setReady(true);
  const { main, tasks } = project;
  return Promise.all(tasks.map(async (task) => {
    const row = { task, main, agent: agentsLib.agentFor(task) };
    try {
      row.count = (await gitLib.listChanges(task, main)).files.length;
    } catch (error) {
      row.problem = error.message; // One broken task must not hide the others.
    }
    return row;
  }));
}

// Shows the "No tasks yet" text only when the project could be read.
const setReady = (ready) => vscode.commands.executeCommand('setContext', 'agentBoard.ready', ready);

function toTreeItem({ task, agent: assigned, count, problem }) {
  const working = agentAtWork(task.folder);
  const isOpen = Boolean(working);
  const agent = working || assigned;
  const item = new vscode.TreeItem(shortName(task));
  item.id = task.folder;
  item.description = [
    agent ? AGENTS[agent].label : 'No agent',
    problem ? 'changes unknown' : `${count} ${count === 1 ? 'file' : 'files'} changed`,
    isOpen && 'tab open',
  ].filter(Boolean).join(' · ');
  item.tooltip = [`Branch: ${task.branch}`, `Folder: ${task.folder}`, problem].filter(Boolean).join('\n');
  item.iconPath = new vscode.ThemeIcon(problem ? 'warning' : isOpen ? 'terminal' : 'git-branch');
  item.contextValue = 'task';
  item.command = { command: 'agentBoard.openAgent', title: 'Open Agent', arguments: [{ task, agent }] };
  return item;
}

/** "claude/fix-login" -> "fix-login". Branches made by hand keep their full name. */
function shortName({ branch }) {
  const [prefix, ...rest] = branch.split('/');
  const known = Object.values(AGENTS).some((a) => a.prefixes.includes(prefix));
  return known && rest.length ? rest.join('/') : branch;
}

// ---------------------------------------------------------------------------------------------
// Agent tabs

// What this window started: from terminal to { agent, folder, isReview, action, at }.
// It keeps working when a tab is renamed. After a window reload it is empty, and names are used.
const started = new WeakMap();

function findTab(agent, folder, isReview = false) {
  const name = agentsLib.tabName(agent, folder, isReview);
  return vscode.window.terminals.find((terminal) => {
    if (terminal.exitStatus) return false;
    const tab = started.get(terminal);
    if (!tab) return terminal.name === name;
    return tab.agent === agent && tab.folder === folder && tab.isReview === isReview;
  });
}

/** The agent whose (non-review) tab is open in this folder, whatever branch it is on by now. */
const agentAtWork = (folder) => Object.keys(AGENTS).find((agent) => findTab(agent, folder));

const isTabOf = (agent, name) =>
  name.startsWith(agentsLib.tabName(agent, '')) || name.startsWith(agentsLib.tabName(agent, '', true));
const isOurTab = (name) => Object.keys(AGENTS).some((agent) => isTabOf(agent, name));

/**
 * Puts the two agents side by side: a tab goes in the column the other agent is not using. The
 * other agent's tab for the same task counts first, so a review never covers the work it reviews.
 */
function columnFor(agent, folder) {
  const other = agentsLib.otherAgent(agent);
  const sameTask = [agentsLib.tabName(other, folder), agentsLib.tabName(other, folder, true)];
  const groupWith = (matches) => vscode.window.tabGroups.all.find((g) => g.tabs.some((tab) => matches(tab.label)));
  const group = groupWith((label) => sameTask.includes(label)) || groupWith((label) => isTabOf(other, label));
  if (!group) return vscode.ViewColumn.Active;
  return group.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
}

function launchSettings() {
  const config = vscode.workspace.getConfiguration('agentBoard');
  return Object.fromEntries(['claudePath', 'codexPath', 'astraModel'].map((key) => [key, config.get(key)]));
}

/** Stops with a clear message if the agent's program is not on this computer. */
function requireProgram(agent) {
  const { program } = agentsLib.buildLaunch(agent, 'continue', undefined, launchSettings());
  if (agentsLib.programExists(program)) return;
  throw new Error(`Could not find the program "${program}". Install it, or put its full path in the setting agentBoard.${AGENTS[agent].pathSetting}.`);
}

function startAgent(task, agent, action, prompt) {
  requireProgram(agent);
  const { program, args, env } = agentsLib.buildLaunch(agent, action, prompt, launchSettings());
  const isReview = action === 'review';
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
  terminal.show();
}

/** Both programs stop at once when there is nothing to continue. Says what to do about it. */
function explainQuickExit(terminal) {
  const tab = started.get(terminal);
  if (tab?.action !== 'continue' || !terminal.exitStatus?.code || Date.now() - tab.at > 10_000) return;
  vscode.window.showWarningMessage(
    `${AGENTS[tab.agent].label} stopped right away. If this task has no earlier conversation, open it again and choose "Start fresh".`,
  );
}

/** Reads a row's task from Git again: the list may be out of date. Matches by folder, not branch. */
async function reload({ task }) {
  const { main, tasks } = await loadProject();
  const current = tasks.find((t) => t.folder === task.folder);
  if (!current) {
    throw new Error(`"${shortName(task)}" cannot be used right now: its folder is gone, or it is not on a branch (for example during a rebase).`);
  }
  return { task: current, main };
}

/** The task's agent. Asks, and remembers the answer, when nothing tells. */
async function resolveAgent(task) {
  const agent = agentAtWork(task.folder) || agentsLib.agentFor(task);
  if (agent) return agent;
  const picked = await pickAgent(`Which agent works on "${task.branch}"?`);
  if (picked) await gitLib.storeAgent(task.folder, task.branch, picked);
  return picked;
}

async function pickAgent(title) {
  const items = [
    { label: 'Claude', description: 'Claude Code', id: 'claude' },
    { label: 'Astra', description: 'Codex', id: 'astra' },
  ];
  return (await vscode.window.showQuickPick(items, { title, ignoreFocusOut: true }))?.id;
}

const askDescription = (title) =>
  vscode.window.showInputBox({
    title,
    prompt: 'What should the agent do? Leave empty to explain it in the tab instead.',
    ignoreFocusOut: true,
  });

// ---------------------------------------------------------------------------------------------
// Commands

async function newTask() {
  const { main } = await loadProject();
  await gitLib.startingBranch(main); // Fail before asking anything if no task can be created.

  const name = await vscode.window.showInputBox({
    title: 'New Task: name',
    prompt: 'A short name. It becomes the branch and folder name.',
    ignoreFocusOut: true,
    validateInput: (text) => (gitLib.slugify(text) ? undefined : 'Use at least one letter (a-z) or number.'),
  });
  if (!name) return;
  const agent = await pickAgent('New Task: agent');
  if (!agent) return;
  // Both of these fail, if they must, before the description is asked for and anything is created.
  requireProgram(agent);
  const plan = await gitLib.planTask(main, agent, name);
  const description = await askDescription('New Task: description (optional)');
  if (description === undefined) return;

  if (await gitLib.hasUncommitted(main.path)) {
    const go = 'Create Anyway';
    const answer = await vscode.window.showWarningMessage(
      'The main folder has uncommitted changes.',
      { modal: true, detail: `The new task starts from the last commit on "${plan.base}" and will not include them.` },
      go,
    );
    if (answer !== go) return;
  }

  const task = await vscode.window.withProgress(
    { location: { viewId: VIEW } },
    () => gitLib.createTask(main, agent, name),
  );
  startAgent(task, agent, 'new', agentsLib.taskPrompt({ ...task, name: name.trim(), description }));
}

async function openAgent(row) {
  const working = agentAtWork(row.task.folder);
  if (working) return findTab(working, row.task.folder).show();

  const { task } = await reload(row);
  const agent = await resolveAgent(task);
  if (!agent) return;
  const resume = { label: 'Continue last conversation' };
  const fresh = { label: 'Start fresh' };
  const choice = await vscode.window.showQuickPick([resume, fresh], {
    title: `${AGENTS[agent].label}: ${shortName(task)}`,
  });
  if (choice === resume) return startAgent(task, agent, 'continue');
  if (choice !== fresh) return;
  const description = await askDescription('Start fresh: description (optional)');
  if (description === undefined) return;
  startAgent(task, agent, 'new', agentsLib.taskPrompt({ ...task, name: shortName(task), description }));
}

/** The task's changes, or null after telling the user that there are none. */
async function changesOf(task, main) {
  const changes = await gitLib.listChanges(task, main);
  if (changes.files.length) return changes;
  vscode.window.showInformationMessage(`"${shortName(task)}" has no changes yet.`);
  return null;
}

async function reviewChanges(row) {
  const { task, main } = await reload(row);
  const changes = await changesOf(task, main);
  if (!changes) return;
  const resources = changes.files.map(({ path: file, status }) => {
    const modified = vscode.Uri.file(path.join(task.folder, file));
    const original = vscode.Uri.from({
      scheme: ORIGINAL_SCHEME,
      path: `/${file}`,
      query: JSON.stringify({ folder: task.folder, commit: changes.commit, file }),
    });
    return [modified, status === 'A' ? undefined : original, status === 'D' ? undefined : modified];
  });
  await vscode.commands.executeCommand('vscode.changes', `Changes: ${shortName(task)}`, resources);
}

async function handOver(row) {
  const { task, main } = await reload(row);
  const agent = await resolveAgent(task);
  if (!agent) return;
  const reviewer = agentsLib.otherAgent(agent);
  const tab = findTab(reviewer, task.folder, true);
  if (tab) return tab.show();

  const changes = await changesOf(task, main);
  if (!changes) return;
  startAgent(task, reviewer, 'review', agentsLib.reviewPrompt({ branch: task.branch, commit: changes.commit }));
}

module.exports = { activate, deactivate() {} };
