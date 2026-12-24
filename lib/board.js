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
const MAX_ANSWER = 200; // Of the last answer, in a row's hint.
const VIEW = 'agentBoard.chat';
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

/** On one line, and not longer than `most`. */
function short(text, most) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > most ? `${line.slice(0, most)}…` : line;
}

/** What a row says when the pointer rests on it, one line each. */
function hintFor({ task, main, behind, uncommitted, problem }, now) {
  return [
    `Branch: ${task.branch}`,
    now.lastText && `Last answer: ${short(now.lastText, MAX_ANSWER)}`,
    behind > 0 && `${plural(behind, 'commit')} behind ${task.base || main.branch}`,
    uncommitted > 0 && `Not committed: ${plural(uncommitted, 'file')}`,
    problem,
  ].filter(Boolean);
}

/** What a row says next to the name and the agent. */
function describe(row, now) {
  return [
    row.problem ? `changes unknown: ${short(row.problem, 80)}` : `${plural(row.count, 'file')} changed`,
    row.ahead > 0 && plural(row.ahead, 'commit'),
    age(now.at || madeAt(row.task.folder)),
    now.own || (now.terminal && 'tab open'),
    now.review,
  ].filter(Boolean).join(' · ');
}

/** What the menus of a row go by. */
const flagsOf = (row, now, note) => ({
  pinned: Boolean(note.pinned),
  done: Boolean(note.done),
  busy: Boolean(now.working || now.needs),
  merged: !row.problem && row.ahead === 0 && !row.uncommitted && row.count === 0,
});

/** One line for each file, also for those in a new folder. */
async function countUncommitted(folder) {
  const lines = await gitLib.git(folder, ['status', '--porcelain', '--untracked-files=all']);
  return lines.split('\n').filter(Boolean).length;
}

async function loadRow(task, main) {
  const row = { task, main, agent: agentsLib.agentFor(task) };
  try {
    const [changes, health] = await Promise.all([
      gitLib.listChanges(task, main),
      gitLib.health({ ...task, base: task.base || main.branch }),
    ]);
    Object.assign(row, { count: changes.files.length }, health, {
      uncommitted: health.uncommitted ? await countUncommitted(task.folder) : 0,
    });
  } catch (error) {
    row.problem = error.message; // One broken task must not hide the others.
  }
  return row;
}

// The keys for a new task and the next question work only when the project could be read.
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
  return chat.PLANS.flatMap((agent) => {
    const { label } = AGENTS[agent];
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
    const used = chat.PLANS.map((agent) => highest(limits[agent]));
    if (used.every((value) => value === undefined)) return item.hide();
    item.text = chat.PLANS.map((agent, i) => `${AGENTS[agent].label} ${used[i] === undefined ? '—' : `${used[i]}%`}`).join(' · ');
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
  // One action often causes several refreshes (the command ends, a tab opens). They become one.
  let timer;
  const redraw = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      chat.redrawTasks();
    }, 100);
  };
  let rows; // Loaded last, or still loading.
  let isStale = true;
  let message; // Why there is no list.

  const titleOf = (task) => notes.get(task.folder).title || agentsLib.shortName(task);

  async function loadRows() {
    let project;
    try {
      project = await loadProject();
    } catch (error) {
      setReady(false);
      message = error.message;
      return [];
    }
    message = undefined;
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
          state: group === 'review' ? 'ready' : group, detail: describe(row, now), hint: hintFor(row, now),
          unread: Boolean(now.unread), ...flagsOf(row, now, note),
        },
      };
    });
    const tasksIn = (id) => entries.filter((entry) => entry.group === id).map((entry) => entry.task);
    const groups = isGrouped()
      ? GROUPS.map(([id, title]) => ({ id: id === 'review' ? 'ready' : id, title, tasks: tasksIn(id) })).filter((group) => group.tasks.length)
      : [{ id: 'all', title: '', tasks: entries.map((entry) => entry.task) }].filter((group) => group.tasks.length);
    return { groups, ...(message && { message }) };
  }

  /** The row of a task, if it is in the list. */
  const rowOf = async (folder) => (await sorted()).find((row) => row.task.folder === folder);

  return {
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
    },
  };
}

module.exports = {
  VIEW, createBoard, createStatus, notifier, usageLines, projectFolder, loadProject, agentAtWork, chatsOf,
};
