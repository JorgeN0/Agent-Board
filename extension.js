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

  /** Registers a command that reports its errors to the user, then reloads the list. */
  const command = (name, run) =>
    vscode.commands.registerCommand(`agentBoard.${name}`, async (row) => {
      try {
        await run(row || view.selection[0]);
      } catch (error) {
        vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
      }
      refresh();
    });
  const refreshIfOurs = (terminal) => {
    if (isOurTab(terminal.name)) refresh();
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
    vscode.window.onDidCloseTerminal(refreshIfOurs),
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

function toTreeItem({ task, agent, count, problem }) {
  const isOpen = Boolean(agent && findTab(agentsLib.tabName(agent, task.branch)));
  const item = new vscode.TreeItem(shortName(task));
  item.id = task.branch;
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

const findTab = (name) => vscode.window.terminals.find((t) => t.name === name && !t.exitStatus);

const isTabOf = (agent, name) =>
  name.startsWith(agentsLib.tabName(agent, '')) || name.startsWith(agentsLib.tabName(agent, '', true));
const isOurTab = (name) => Object.keys(AGENTS).some((agent) => isTabOf(agent, name));

/** Puts the two agents side by side: a tab goes in the column the other agent is not using. */
function columnFor(agent) {
  const other = agentsLib.otherAgent(agent);
  const group = vscode.window.tabGroups.all.find((g) => g.tabs.some((tab) => isTabOf(other, tab.label)));
  if (!group) return vscode.ViewColumn.Active;
  return group.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
}

function startAgent(task, agent, action, prompt) {
  const config = vscode.workspace.getConfiguration('agentBoard');
  const { program, args, env } = agentsLib.buildLaunch(agent, action, prompt, {
    claudePath: config.get('claudePath'),
    codexPath: config.get('codexPath'),
    astraModel: config.get('astraModel'),
  });
  // The program and its arguments are passed separately, never as one command line, so nothing in
  // a task description can run as a command.
  const terminal = vscode.window.createTerminal({
    name: agentsLib.tabName(agent, task.branch, action === 'review'),
    cwd: task.folder,
    shellPath: program,
    shellArgs: args,
    env,
    iconPath: new vscode.ThemeIcon(action === 'review' ? 'eye' : 'terminal'),
    location: { viewColumn: columnFor(agent) },
  });
  terminal.show();
}

/** The task's agent. Asks, and remembers the answer, when the branch name does not tell. */
async function resolveAgent({ task, agent }) {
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
  const plan = await gitLib.planTask(main, agent, name); // Fails here if the name is taken.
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
  const agent = await resolveAgent(row);
  if (!agent) return;
  const { task } = row;
  const tab = findTab(agentsLib.tabName(agent, task.branch));
  if (tab) return tab.show();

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

/** Reads the task's changes now, not from the list, which may be out of date. */
async function currentChanges({ task }) {
  const { main } = await loadProject();
  const changes = await gitLib.listChanges(task, main);
  if (changes.files.length) return changes;
  vscode.window.showInformationMessage(`"${shortName(task)}" has no changes yet.`);
  return null;
}

async function reviewChanges(row) {
  const changes = await currentChanges(row);
  if (!changes) return;
  const { task } = row;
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
  const agent = await resolveAgent(row);
  if (!agent) return;
  const { task } = row;
  const reviewer = agentsLib.otherAgent(agent);
  const tab = findTab(agentsLib.tabName(reviewer, task.branch, true));
  if (tab) return tab.show();

  const changes = await currentChanges(row);
  if (!changes) return;
  startAgent(task, reviewer, 'review', agentsLib.reviewPrompt({ branch: task.branch, commit: changes.commit }));
}

module.exports = { activate, deactivate() {} };
