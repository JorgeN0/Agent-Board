'use strict';

// What the user sees of the tasks: the list (its groups and rows), the plan usage in the status bar
// and the message when a chat that nobody looks at is done.

const fs = require('node:fs');
const vscode = require('vscode');
const gitLib = require('./git');
const agentsLib = require('./agents');
const chat = require('./chat');
const dialogs = require('./dialogs');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const VIEW = 'agentBoard.tasks';
const GROUPS = [
  ['needs', 'Needs you'], ['working', 'Working'], ['review', 'Ready for review'], ['idle', 'Idle'], ['done', 'Done'],
];

// ---------------------------------------------------------------------------------------------
// The project

/** One project per window: the first folder that is open. */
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

/** The agent with a terminal open in this folder or a chat's program running there, or undefined. */
const agentAtWork = (folder) => tabs.workingTab(folder) || chat.workingChat(folder);

// ---------------------------------------------------------------------------------------------
// What is going on in a task. None of this reads Git.

const chatsOf = (folder, isReview) =>
  Object.keys(AGENTS).map((agent) => chat.findChat(agent, folder, isReview)).filter(Boolean);

function reviewState(folder, reviews) {
  const has = (status) => reviews.some((review) => review.status() === status);
  if (has('needs you')) return 'review needs you';
  if (has('working')) return 'review running';
  if (reviews.some((review) => review.summary().unread)) return 'review ready';
  return Object.keys(AGENTS).some((agent) => tabs.findTab(agent, folder, true)) ? 'review tab open' : '';
}

function activity({ task, agent: assigned }) {
  const { folder } = task;
  const running = agentAtWork(folder);
  const works = chatsOf(folder, false);
  const work = works.find((c) => c.status() !== 'idle') || works.find((c) => c.agent === (running?.agent || assigned)) || works[0];
  const reviews = chatsOf(folder, true);
  const all = [work, ...reviews].filter(Boolean);
  const is = (status) => all.some((c) => c.status() === status);
  const terminal = Boolean(tabs.workingTab(folder));
  const summary = work?.summary();
  return {
    agent: running?.agent || work?.agent || assigned,
    terminal,
    own: work && work.status() !== 'idle' ? work.status() : '', // What the task's own chat does.
    needs: is('needs you'),
    working: is('working'),
    unread: all.some((c) => c.summary().unread),
    failed: Boolean(summary?.failed),
    lastText: summary?.lastText,
    at: summary?.at,
    review: reviewState(folder, reviews),
  };
}

function groupOf(row, now, note) {
  if (now.needs) return 'needs';
  if (now.working) return 'working';
  if (note.done) return 'done';
  // A terminal does not tell whether its agent is busy. It counts as at work.
  if (now.terminal) return 'working';
  return row.count > 0 || now.unread ? 'review' : 'idle';
}

// ---------------------------------------------------------------------------------------------
// Rows

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** How long ago, or '' for just now. */
function age(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (!(minutes >= 1)) return '';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / (24 * 60))} days`;
}

const madeAt = (folder) => fs.statSync(folder, { throwIfNoEntry: false })?.birthtimeMs || undefined;

function iconFor(row, now, group) {
  const icon = (id, color) => new vscode.ThemeIcon(id, color && new vscode.ThemeColor(color));
  if (row.problem) return icon('warning', 'list.warningForeground');
  if (group === 'needs') return icon('bell-dot', 'list.warningForeground');
  if (now.working) return icon('sync~spin', 'charts.blue');
  if (now.failed) return icon('error', 'list.errorForeground');
  if (now.unread) return icon('circle-filled', 'charts.blue'); // The dot for "not read yet".
  if (group === 'done') return icon('check', 'disabledForeground');
  if (now.terminal) return icon('terminal');
  return group === 'review' ? icon('diff', 'charts.green') : icon('git-branch');
}

/** `isAlone`: the agent is not named next to it already. */
function describe(row, now, isAlone = true) {
  const work = now.own || (now.terminal && 'tab open');
  return [
    isAlone && (now.agent ? AGENTS[now.agent].label : 'No agent'),
    row.problem ? 'changes unknown' : `${plural(row.count, 'file')} changed`,
    row.ahead > 0 && plural(row.ahead, 'commit'),
    age(now.at || madeAt(row.task.folder)),
    work,
    now.review,
  ].filter(Boolean).join(' · ');
}

function tooltipFor(row, now) {
  const { task } = row;
  const answer = now.lastText && (now.lastText.length > 600 ? `${now.lastText.slice(0, 600)}…` : now.lastText);
  // A plain string: VS Code shows it as it is, so nothing an agent wrote is read as Markdown.
  return [
    `Branch: ${task.branch}`,
    `Folder: ${task.folder}`,
    row.uncommitted ? 'Has changes that are not committed' : undefined,
    row.behind > 0 ? `${plural(row.behind, 'commit')} behind ${task.base || row.main.branch}` : undefined,
    row.problem,
    answer && `\nLast answer:\n${answer}`,
  ].filter(Boolean).join('\n');
}

/** What the menus of a row go by. */
const flagsOf = (row, now, note) => ({
  pinned: Boolean(note.pinned),
  done: Boolean(note.done),
  busy: Boolean(now.working || now.needs),
  merged: !row.problem && row.ahead === 0 && !row.uncommitted && row.count === 0,
});

const contextOf = (...about) =>
  ['task', ...Object.entries(flagsOf(...about)).filter(([, is]) => is).map(([name]) => name)].join(' ');

async function loadRow(task, main) {
  const row = { task, main, agent: agentsLib.agentFor(task) };
  try {
    const [changes, health] = await Promise.all([
      gitLib.listChanges(task, main),
      gitLib.health({ ...task, base: task.base || main.branch }),
    ]);
    Object.assign(row, { count: changes.files.length }, health);
  } catch (error) {
    row.problem = error.message; // One broken task must not hide the others.
  }
  return row;
}

// Shows the "No tasks yet" text only when the project could be read.
const setReady = (ready) => vscode.commands.executeCommand('setContext', 'agentBoard.ready', ready);

// ---------------------------------------------------------------------------------------------
// Outside the list: the use of both plans, and chats that are done

/** The highest window of each agent, or undefined when nothing is known about it. */
function highest(limits) {
  const used = (limits?.windows || []).map((w) => w.usedPercent).filter(Number.isFinite);
  return used.length ? Math.round(Math.max(...used)) : undefined;
}

const resets = (window) => (window.resetsAt ? `resets ${new Date(window.resetsAt).toLocaleString()}` : '');

/** One line for every window of every plan, for the tooltip and for Plan Usage. */
function usageLines() {
  const limits = chat.limits();
  return Object.entries(AGENTS).flatMap(([agent, { label }]) => {
    const known = (limits[agent]?.windows || []).filter((w) => Number.isFinite(w.usedPercent));
    if (!known.length) return [{ label: `${label}: not known`, description: limits[agent]?.note || '' }];
    return known.map((w) => ({ label: `${label} · ${w.label}: ${Math.round(w.usedPercent)}%`, description: resets(w) }));
  });
}

function createStatus() {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  item.name = 'Agent Board: plan usage';
  item.command = 'agentBoard.usage';
  function update() {
    const limits = chat.limits();
    const used = Object.keys(AGENTS).map((agent) => highest(limits[agent]));
    if (used.every((value) => value === undefined)) return item.hide();
    item.text = Object.values(AGENTS).map(({ label }, i) => `${label} ${used[i] === undefined ? '—' : `${used[i]}%`}`).join(' · ');
    item.tooltip = usageLines().map((line) => [line.label, line.description].filter(Boolean).join(', ')).join('\n');
    item.show();
  }
  return { update, dispose: () => item.dispose() };
}

/** Tells the user, once per turn, that a chat no page shows has finished or failed. */
function notifier(titleOf) {
  const last = new WeakMap(); // From chat to its status before.

  function tell(changed) {
    const { unread, failed } = changed.summary();
    // A chat is only unread when its turn ended while no page showed it.
    if (!unread) return;
    const { label } = AGENTS[changed.agent];
    const what = `${label}${changed.isReview ? ' review' : ''} ${failed ? 'stopped with a problem' : 'finished'}`;
    dialogs.news(`${what} in "${titleOf(changed.task)}".`, { label: 'Open', run: () => changed.show() }, changed.key);
  }

  return (changed) => {
    const status = changed.status();
    const before = last.get(changed);
    last.set(changed, status);
    if (status !== 'idle' || !before || before === 'idle') return;
    if (vscode.workspace.getConfiguration('agentBoard').get('notifyWhenDone') === false) return;
    // The chat may mark itself unread just after it says that it is idle.
    setImmediate(tell, changed);
  };
}

// ---------------------------------------------------------------------------------------------
// The view

function createBoard(notes) {
  const changed = new vscode.EventEmitter();
  // One action often causes several refreshes (the command ends, a tab opens). They become one.
  let timer;
  const redraw = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      changed.fire();
      chat.redrawTasks();
    }, 100);
  };
  let rows; // Loaded last, or still loading.
  let isStale = true;
  let view;

  const titleOf = (task) => notes.get(task.folder).title || agentsLib.shortName(task);

  async function loadRows() {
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
    tabs.holdFound(project.tasks);
    await notes.prune(project.main.path, project.tasks.map((task) => task.folder));
    return Promise.all(project.tasks.map((task) => loadRow(task, project.main)));
  }

  /** The rows as they are now, pinned ones first, each with the group it belongs in. */
  async function sorted() {
    if (isStale) rows = loadRows();
    isStale = false;
    const pinned = (row) => Number(Boolean(notes.get(row.task.folder).pinned));
    return [...await rows].sort((a, b) => pinned(b) - pinned(a));
  }

  const isGrouped = () => vscode.workspace.getConfiguration('agentBoard').get('groupTasks') !== false;

  async function getChildren(element) {
    if (element) return element.rows || [];
    const all = await sorted();
    if (!isGrouped()) return all;
    const grouped = Map.groupBy(all, (row) => groupOf(row, activity(row), notes.get(row.task.folder)));
    return GROUPS.filter(([id]) => grouped.has(id)).map(([id, label]) => ({ group: id, label, rows: grouped.get(id) }));
  }

  function getTreeItem(element) {
    if (element.group) {
      const state = element.group === 'done'
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.Expanded;
      const item = new vscode.TreeItem(element.label, state);
      item.id = `group:${element.group}`; // With an id VS Code remembers whether it is open.
      item.description = String(element.rows.length);
      item.contextValue = 'group';
      return item;
    }
    const now = activity(element);
    const { task } = element;
    const note = notes.get(task.folder);
    const item = new vscode.TreeItem(titleOf(task));
    item.id = task.folder;
    item.description = describe(element, now);
    item.tooltip = tooltipFor(element, now);
    item.iconPath = iconFor(element, now, groupOf(element, now, note));
    item.contextValue = contextOf(element, now, note);
    item.command = { command: 'agentBoard.openAgent', title: 'Open Agent', arguments: [{ task, agent: now.agent }] };
    return item;
  }

  /** The same list for the page of the chats. The messages are described in docs/chat-panel.md. */
  async function summary() {
    const all = await sorted();
    const entries = all.map((row) => {
      const { task } = row;
      const now = activity(row);
      const note = notes.get(task.folder);
      const group = groupOf(row, now, note);
      return {
        group,
        task: {
          id: task.folder, name: titleOf(task), branch: task.branch,
          agent: now.agent || null, agentLabel: now.agent ? AGENTS[now.agent].label : 'No agent',
          state: group === 'review' ? 'ready' : group, detail: describe(row, now, false),
          unread: Boolean(now.unread), ...flagsOf(row, now, note),
        },
      };
    });
    const tasksIn = (id) => entries.filter((entry) => entry.group === id).map((entry) => entry.task);
    const groups = isGrouped()
      ? GROUPS.map(([id, title]) => ({ id: id === 'review' ? 'ready' : id, title, tasks: tasksIn(id) })).filter((group) => group.tasks.length)
      : [{ id: 'all', title: '', tasks: entries.map((entry) => entry.task) }].filter((group) => group.tasks.length);
    return { groups, ...(view.message && { message: view.message }) };
  }

  /** The row of a task, if it is in the list. */
  const rowOf = async (folder) => (await sorted()).find((row) => row.task.folder === folder);

  view = vscode.window.createTreeView(VIEW, {
    treeDataProvider: { onDidChangeTreeData: changed.event, getChildren, getTreeItem },
  });

  return {
    view,
    titleOf,
    redraw,
    summary,
    rowOf,
    /** Reads Git again. */
    refresh() {
      isStale = true;
      redraw();
    },
    dispose() {
      clearTimeout(timer);
      changed.dispose();
      view.dispose();
    },
  };
}

module.exports = {
  VIEW, createBoard, createStatus, notifier, usageLines, projectFolder, loadProject, agentAtWork, chatsOf,
};
