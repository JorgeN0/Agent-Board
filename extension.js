'use strict';

// The task list and its commands.

const path = require('node:path');
const vscode = require('vscode');
const gitLib = require('./lib/git');
const agentsLib = require('./lib/agents');
const chat = require('./lib/chat');
const tabs = require('./lib/tabs');

const { AGENTS, shortName } = agentsLib;
const VIEW = 'agentBoard.tasks';
const ORIGINAL_SCHEME = 'agent-board-original';
// VS Code loads every file of a diff at once. Thousands of them take gigabytes of memory.
const MAX_DIFFS = 300;

function activate(context) {
  const changed = new vscode.EventEmitter();
  // One action often causes several refreshes (the command ends, a tab opens). They become one.
  let timer;
  const redraw = () => {
    clearTimeout(timer);
    timer = setTimeout(() => changed.fire(), 100);
  };
  let rows; // Loaded last, or still loading.
  let isStale = true;
  const refresh = () => {
    isStale = true;
    redraw();
  };
  const view = vscode.window.createTreeView(VIEW, {
    treeDataProvider: {
      onDidChangeTreeData: changed.event,
      getChildren(row) {
        if (row) return [];
        if (isStale) rows = loadRows(view);
        isStale = false;
        return rows;
      },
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
    if (tabs.isOurTerminal(terminal)) refresh();
  };

  // Only the end of a turn can have changed files, so otherwise the rows are not read again.
  const chatChanged = (changedChat) => {
    const count = chat.waiting();
    view.badge = count ? { value: count, tooltip: `${count} ${count === 1 ? 'question' : 'questions'} for you` } : undefined;
    if (changedChat.status() === 'idle') refresh();
    else redraw();
  };

  context.subscriptions.push(
    changed,
    view,
    { dispose: () => clearTimeout(timer) },
    chat.setUp(context, { onAction: runForTask, onChange: chatChanged }),
    vscode.workspace.registerFileSystemProvider(ORIGINAL_SCHEME, originals, { isCaseSensitive: true, isReadonly: true }),
    command('newTask', newTask),
    command('refresh', () => {}),
    command('openAgent', (row) => row && openAgent(row)),
    command('reviewChanges', (row) => row && reviewChanges(row)),
    command('handOver', (row) => row && handOver(row)),
    view.onDidChangeVisibility(({ visible }) => visible && refresh()),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.window.onDidOpenTerminal(refreshIfOurs),
    vscode.window.onDidCloseTerminal((terminal) => {
      tabs.explainQuickExit(terminal);
      refreshIfOurs(terminal);
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// The project and its list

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
  return Promise.all(project.tasks.map((task) => loadRow(task, project.main)));
}

async function loadRow(task, main) {
  const row = { task, main, agent: agentsLib.agentFor(task) };
  try {
    row.count = (await gitLib.listChanges(task, main)).files.length;
  } catch (error) {
    row.problem = error.message; // One broken task must not hide the others.
  }
  return row;
}

// Shows the "No tasks yet" text only when the project could be read.
const setReady = (ready) => vscode.commands.executeCommand('setContext', 'agentBoard.ready', ready);

/** The agent with a terminal open in this folder or a chat's program running there, or undefined. */
const agentAtWork = (folder) => tabs.workingTab(folder) || chat.workingChat(folder);

/** For right before a start: someone may have begun there while the questions were open. */
function unlessAtWork(folder, start) {
  const working = agentAtWork(folder);
  return working ? working.show() : start();
}

// What the buttons in a chat's page may run.
function runForTask(name, task) {
  const allowed = task ? ['reviewChanges', 'handOver'] : ['newTask'];
  if (allowed.includes(name)) return vscode.commands.executeCommand(`agentBoard.${name}`, task && { task });
}

/** What the agent is doing. A terminal does not tell, so for that it is just "tab open". */
function describeWork(working) {
  if (!working) return '';
  if (!working.status) return 'tab open';
  return working.status() === 'idle' ? '' : working.status();
}

function toTreeItem({ task, agent: assigned, count, problem }) {
  const working = agentAtWork(task.folder);
  const agent = working?.agent || assigned;
  const changes = problem ? 'changes unknown' : `${count} ${count === 1 ? 'file' : 'files'} changed`;

  const item = new vscode.TreeItem(shortName(task));
  item.id = task.folder;
  const work = describeWork(working);
  item.description = [agent ? AGENTS[agent].label : 'No agent', changes, work]
    .filter(Boolean).join(' · ');
  item.tooltip = [`Branch: ${task.branch}`, `Folder: ${task.folder}`, problem].filter(Boolean).join('\n');
  item.iconPath = new vscode.ThemeIcon(problem ? 'warning' : work ? 'terminal' : 'git-branch');
  item.contextValue = 'task';
  item.command = { command: 'agentBoard.openAgent', title: 'Open Agent', arguments: [{ task, agent }] };
  return item;
}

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
  tabs.requireProgram(agent);
  const plan = await gitLib.planTask(main, agent, name);
  const description = await askDescription('New Task: description (optional)');
  if (description === undefined) return;
  if (await gitLib.hasUncommitted(main.path) && !(await confirmLeavingChanges(plan.base))) return;

  const task = await vscode.window.withProgress(
    { location: { viewId: VIEW } },
    () => gitLib.createTask(main, agent, name),
  );
  await unlessAtWork(task.folder, () => (opensInChat()
    ? chat.startChat(task, agent, false, description)
    : startInTerminal(task, agent, name.trim(), description)));
}

async function openAgent(row) {
  const working = agentAtWork(row.task.folder);
  if (working) return working.show();

  const { task } = await reload(row);
  const agent = await resolveAgent(task);
  if (!agent) return;
  if (opensInChat()) return unlessAtWork(task.folder, () => chat.showChat(task, agent));
  const resume = { label: 'Continue last conversation' };
  const fresh = { label: 'Start fresh' };
  const choice = await vscode.window.showQuickPick([resume, fresh], {
    title: `${AGENTS[agent].label}: ${shortName(task)}`,
  });
  if (choice === resume) return unlessAtWork(task.folder, () => tabs.startAgent(task, agent, 'continue'));
  if (choice !== fresh) return;
  const description = await askDescription('Start fresh: description (optional)');
  if (description === undefined) return;
  unlessAtWork(task.folder, () => startInTerminal(task, agent, shortName(task), description));
}

async function reviewChanges(row) {
  const { task, main } = await reload(row);
  const changes = await changesOf(task, main);
  if (!changes) return;
  const files = changes.files.filter((file) => !file.noDiff);
  explainMissingDiffs(changes.files, files);
  if (!files.length) return;
  const resources = files.slice(0, MAX_DIFFS).map(({ path: file, status }) => {
    const modified = vscode.Uri.file(path.join(task.folder, file));
    const original = originalUri(task.folder, changes.commit, file);
    return [modified, status === 'A' ? undefined : original, status === 'D' ? undefined : modified];
  });
  await vscode.commands.executeCommand('vscode.changes', `Changes: ${shortName(task)}`, resources);
}

async function handOver(row) {
  const { task, main } = await reload(row);
  const agent = await resolveAgent(task);
  if (!agent) return;
  const reviewer = agentsLib.otherAgent(agent);
  const reviewTab = () => tabs.findTab(reviewer, task.folder, true);
  if (reviewTab()) return reviewTab().show();

  const useChat = opensInChat();
  // Unlike findChat, getChat also opens a saved review.
  const review = useChat ? chat.getChat(task, reviewer, true) : chat.findChat(reviewer, task.folder, true);
  if (review && review.status() !== 'idle') return review.show();
  if (useChat && review.log().events().some((event) => event.type === 'user')) {
    const last = { label: 'Show the last review' };
    const again = { label: 'Review again' };
    const choice = await vscode.window.showQuickPick([last, again], {
      title: `${AGENTS[reviewer].label} review: ${shortName(task)}`,
    });
    if (choice === last) return review.show();
    if (choice !== again) return;
  }

  const changes = await changesOf(task, main);
  if (!changes) return;
  const prompt = agentsLib.reviewPrompt({ branch: task.branch, commit: changes.commit });
  if (reviewTab()) return reviewTab().show();
  if (useChat) await chat.startChat(task, reviewer, true, 'Review the changes in this task.', prompt);
  else tabs.startAgent(task, reviewer, 'review', prompt);
}

// ---------------------------------------------------------------------------------------------
// Steps shared by the commands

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
  const agent = agentAtWork(task.folder)?.agent || agentsLib.agentFor(task);
  if (agent) return agent;
  const picked = await pickAgent(`Which agent works on "${task.branch}"?`);
  if (picked) await gitLib.storeAgent(task.folder, task.branch, picked);
  return picked;
}

async function pickAgent(title) {
  const items = Object.entries(AGENTS).map(([id, { label, tool }]) => ({ label, description: tool, id }));
  return (await vscode.window.showQuickPick(items, { title, ignoreFocusOut: true }))?.id;
}

const askDescription = (title) =>
  vscode.window.showInputBox({
    title,
    prompt: 'What should the agent do? Leave empty to explain it afterwards.',
    ignoreFocusOut: true,
  });

async function confirmLeavingChanges(base) {
  const go = 'Create Anyway';
  const answer = await vscode.window.showWarningMessage(
    'The main folder has uncommitted changes.',
    { modal: true, detail: `The new task starts from the last commit on "${base}" and will not include them.` },
    go,
  );
  return answer === go;
}

const opensInChat = () => vscode.workspace.getConfiguration('agentBoard').get('openIn') !== 'terminal';

/** Opens a terminal with a new conversation that begins with the task. */
function startInTerminal(task, agent, name, description) {
  tabs.startAgent(task, agent, 'new', agentsLib.taskPrompt({ ...task, name, description }));
}

/** The task's changes, or null after telling the user that there are none. */
async function changesOf(task, main) {
  const changes = await gitLib.listChanges(task, main);
  if (changes.files.length) return changes;
  vscode.window.showInformationMessage(`"${shortName(task)}" has no changes yet.`);
  return null;
}

function explainMissingDiffs(all, diffs) {
  const skipped = all.filter((file) => file.noDiff).map((file) => file.path);
  if (skipped.length) {
    const names = skipped.slice(0, 5).join(', ') + (skipped.length > 5 ? ` and ${skipped.length - 5} more` : '');
    vscode.window.showWarningMessage(
      `Changed, but not shown: ${names}. Submodules, and files whose names are not valid UTF-8, cannot be opened as a diff.`,
    );
  }
  if (diffs.length > MAX_DIFFS) {
    vscode.window.showWarningMessage(
      `Showing the first ${MAX_DIFFS} of ${diffs.length} changed files, because opening all of them could freeze VS Code. If most are new files made by a tool, add their folder to .gitignore.`,
    );
  }
}

// The left side of a diff is not a file on disk. Its address says what to read from Git.
const originalUri = (folder, commit, file) =>
  vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: `/${file}`, query: JSON.stringify({ folder, commit, file }) });

const readAddress = (uri) => {
  const { folder, ...original } = JSON.parse(uri.query);
  return [folder, original];
};

const refuse = () => {
  throw new Error('Agent Board only reads original files.');
};

// Hands out bytes, not text, so VS Code decodes both sides of a diff in the same way.
const originals = {
  onDidChangeFile: () => ({ dispose() {} }), // What is in a commit never changes.
  watch: () => ({ dispose() {} }),
  readFile: (uri) => gitLib.readOriginal(...readAddress(uri)),
  stat: async (uri) =>
    ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: await gitLib.originalSize(...readAddress(uri)) }),
  // VS Code does not accept a file system without these.
  readDirectory: refuse,
  createDirectory: refuse,
  writeFile: refuse,
  delete: refuse,
  rename: refuse,
};

module.exports = { activate, deactivate: chat.closeAll };
