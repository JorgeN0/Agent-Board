'use strict';

// What the user sees of the tasks: the list (its groups and rows), the plan usage in the status bar
// and the message when a chat that nobody looks at is done.

const fs = require('node:fs');
const vscode = require('vscode');
const gitLib = require('./git');
const agentsLib = require('./agents');
const checks = require('./checks');
const runApp = require('./run-app');
const chat = require('./chat');
const dialogs = require('./dialogs');
const tabs = require('./tabs');
const { shortPeriod } = require('../media/transcript');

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
  if (has('working') || has('background')) return 'review running';
  if (reviews.some((review) => review.summary().unread)) return 'review ready';
  return Object.keys(AGENTS).some((agent) => tabs.findTab(agent, folder, true)) ? 'review tab open' : '';
}

/** The chats of a task: the one that is its own, and `shown`, the one whose doings the list shows. */
function chatsNow(folder, assigned) {
  const running = agentAtWork(folder);
  const works = chatsOf(folder, false);
  const work = works.find((c) => c.status() !== 'idle') || works.find((c) => c.agent === (running?.agent || assigned)) || works[0];
  const reviews = chatsOf(folder, true);
  const all = [work, ...reviews].filter(Boolean);
  // One that waits for the user goes first, also when it is a review.
  const shown = all.find((c) => c.status() === 'needs you') || work;
  return { running, work, reviews, all, shown };
}

/** What the task does now, as the list says it. */
const liveOf = (folder, agent) => chatsNow(folder, agent).shown?.live() ?? {};

function activity({ task, agent: assigned }) {
  const { folder } = task;
  const { running, work, reviews, all, shown } = chatsNow(folder, assigned);
  const is = (status) => all.some((c) => c.status() === status);
  const terminal = Boolean(tabs.workingTab(folder));
  const summary = work?.summary();
  return {
    agent: running?.agent || work?.agent || assigned,
    terminal,
    live: shown?.live() ?? {},
    // What the task's own chat does.
    own: work && work.status() !== 'idle' ? work.status().replace('background', 'helpers at work') : '',
    needs: is('needs you'),
    working: is('working') || is('background'),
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
// Tasks that change the same files

const MAX_SHARED = 5; // Names of files, for one task.
const MAX_SHARED_TASKS = 3; // In the question of Finish task.
// Windows and macOS take `App.js` and `app.js` for one file.
const fileKey = process.platform === 'linux' ? (file) => file : (file) => file.toLowerCase();

/**
 * The name a task was made to compare under: its branch without the agent in front and at the end
 * (`claude/login-claude`, `codex/login-codex`, old ones `astra/login-astra`). Only an ending that
 * names the branch's own agent counts, so a task that the user called `try-codex` for Claude keeps it.
 */
function comparedAs({ branch }) {
  const [prefix, ...rest] = branch.split('/');
  const id = Object.keys(AGENTS).find((one) => AGENTS[one].prefixes.includes(prefix));
  const name = rest.join('/');
  const ending = id && AGENTS[id].prefixes.find((one) => name.endsWith(`-${one}`));
  return ending ? { id, name: name.slice(0, -ending.length - 1), length: ending.length } : undefined;
}

function isComparison(a, b) {
  const [one, two] = [comparedAs(a), comparedAs(b)];
  if (!one || !two || one.id === two.id) return false;
  // A long name was cut to make room for the ending, more for a longer one (`namesFor`).
  const room = 49 - Math.max(one.length, two.length);
  const cut = ({ name }) => name.slice(0, room).replace(/-+$/, '');
  return cut(one) === cut(two);
}

/** Gives every row `shared`: from another row to the files that both changed. */
function markShared(rows) {
  const byFile = new Map(); // From a file to the rows that changed it.
  for (const row of rows) {
    const files = new Map();
    for (const { path, status } of row.files || []) {
      const key = fileKey(path);
      files.set(key, { row, path, isGone: status === 'D' && files.get(key)?.isGone !== false });
    }
    for (const [key, entry] of files) {
      if (byFile.has(key)) byFile.get(key).push(entry);
      else byFile.set(key, [entry]);
    }
    row.shared = new Map();
    delete row.files;
  }
  for (const entries of byFile.values()) {
    for (const mine of entries) {
      for (const other of entries) {
        // Deleted in both: merging both cannot go wrong there.
        if (mine === other || (mine.isGone && other.isGone)) continue;
        const paths = mine.row.shared.get(other.row);
        if (paths) paths.push(mine.path);
        else mine.row.shared.set(other.row, [mine.path]);
      }
    }
  }
  for (const row of rows) {
    for (const other of row.shared.keys()) if (isComparison(row.task, other.task)) row.shared.delete(other);
  }
}

/** A path may have a line break in it, which must not look like a line of ours. */
function someNames(paths) {
  const shown = paths.slice(0, MAX_SHARED).map((path) => path.replace(/[\r\n]+/g, ' ')).join(', ');
  return paths.length > MAX_SHARED ? `${shown} and ${paths.length - MAX_SHARED} more` : shown;
}

const sharedLine = ({ name, files }) => `Also changed in "${name}": ${someNames(files)}`;

/** What the question of Finish task says of them. */
function sharedSentences(others) {
  if (!others.length) return [];
  const more = others.length - MAX_SHARED_TASKS;
  return [
    ...others.slice(0, MAX_SHARED_TASKS).map((other) => `${sharedLine(other)}.`),
    ...(more > 0 ? [`Also in ${plural(more, 'other task')}.`] : []),
    others.length > 1
      ? 'If you merge them all, the later ones may need more care.'
      : 'If you merge both, the second one may need more care.',
  ];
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
function hintFor({ task, main, behind, uncommitted, problem }, now, others) {
  return [
    `Branch: ${task.branch}`,
    now.lastText && `Last answer: ${short(now.lastText, MAX_ANSWER)}`,
    behind > 0 && `${plural(behind, 'commit')} behind ${task.base || main.branch}`,
    uncommitted > 0 && `Not committed: ${plural(uncommitted, 'file')}`,
    ...others.map(sharedLine),
    problem,
  ].filter(Boolean);
}

/** What a row says next to the name and the agent. */
function describe(row, now) {
  return [
    row.problem ? `changes unknown: ${short(row.problem, 80)}` : `${plural(row.count, 'file')} changed`,
    row.ahead > 0 && plural(row.ahead, 'commit'),
    age(now.at || madeAt(row.task.folder)),
    (!now.live.line && now.own) || (now.terminal && 'tab open'), // The live line says more.
    now.review,
    checks.runningIn(row.task.folder) && `${checks.runningIn(row.task.folder)} running`,
    runApp.isRunning(row.task.folder) && 'app running',
  ].filter(Boolean).join(' · ');
}

/** What the menus of a row go by. */
const flagsOf = (row, now, note) => ({
  pinned: Boolean(note.pinned),
  done: Boolean(note.done),
  busy: Boolean(now.working || now.needs),
  merged: !row.problem && row.ahead === 0 && !row.uncommitted && row.count === 0,
});

async function loadRow(task, main) {
  const row = { task, main, agent: agentsLib.agentFor(task) };
  try {
    const [changes, health] = await Promise.all([
      gitLib.listChanges(task, main),
      gitLib.health({ ...task, base: task.base || main.branch }),
    ]);
    Object.assign(row, { count: changes.files.length, files: changes.files }, health);
  } catch (error) {
    row.problem = error.message; // One broken task must not hide the others.
  }
  return row;
}

// The keys for a new task and the next question work only when the project could be read.
const setReady = (ready) => vscode.commands.executeCommand('setContext', 'agentBoard.ready', ready);

// ---------------------------------------------------------------------------------------------
// Outside the list: the use of both plans, and chats that are done

/** The windows of an agent's plan whose use is known. */
const knownWindows = (limits) => (limits?.windows || []).filter((w) => Number.isFinite(w.usedPercent));

const resets = (window) => window.resetsAt && `resets ${new Date(window.resetsAt).toLocaleString()}`;
const readAt = ({ at }) => at && `read at ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

/** One line for every window of every plan, for the tooltip and for Plan Usage. */
function usageLines() {
  const limits = chat.limits();
  return chat.plans().flatMap((agent) => {
    const { label } = AGENTS[agent];
    const known = knownWindows(limits[agent]);
    if (!known.length) return [{ label: `${label}: not known`, description: limits[agent]?.note || '' }];
    return known.map((w) => ({
      label: `${label} · ${w.label}: ${Math.round(w.usedPercent)}%`,
      description: [resets(w), readAt(limits[agent])].filter(Boolean).join(', '),
    }));
  });
}

function createStatus() {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
  item.name = 'Agent Board: plan usage';
  item.command = 'agentBoard.usage';
  function update() {
    const limits = chat.limits();
    const plans = chat.plans();
    const used = plans.map((agent) => knownWindows(limits[agent])
      .map((w) => `${shortPeriod(w.label)} ${Math.round(w.usedPercent)}%`).join(' '));
    if (!used.some(Boolean)) return item.hide();
    item.text = plans.map((agent, i) => `${AGENTS[agent].label} ${used[i] || '—'}`).join(' · ');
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
    if (chat.isTeamStep(changed)) return; // The team says when it has finished.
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
  let usual; // The branch new tasks start from.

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
    usual = project.main.branch;
    setReady(true);
    tabs.holdFound(project.tasks);
    await notes.prune(project.main.path, project.tasks.map((task) => task.folder));
    const loaded = await Promise.all(project.tasks.map((task) => loadRow(task, project.main)));
    markShared(loaded);
    return loaded;
  }

  /** The rows as they are now, pinned ones first, each with the group it belongs in. */
  async function sorted() {
    if (isStale) rows = loadRows();
    isStale = false;
    const pinned = (row) => Number(Boolean(notes.get(row.task.folder).pinned));
    return [...await rows].sort((a, b) => pinned(b) - pinned(a));
  }

  /** The other tasks that changed files of this one too. Members of one team are meant to. */
  const othersOf = (row) => [...row.shared]
    .filter(([other]) => !chat.sameTeam(row.task, other.task))
    .map(([other, files]) => ({ name: titleOf(other.task), files }));

  const isGrouped = () => vscode.workspace.getConfiguration('agentBoard').get('groupTasks') !== false;

  /** The same list for the page of the chats. The messages are described in docs/chat-panel.md. */
  async function summary() {
    const all = await sorted();
    const entries = all.map((row) => {
      const { task } = row;
      const now = activity(row);
      const note = notes.get(task.folder);
      const group = groupOf(row, now, note);
      const team = chat.teamLabel(task.folder);
      const others = othersOf(row);
      const also = others.length > 1 ? `also in ${others.length} other tasks` : others[0] && `also in "${others[0].name}"`;
      return {
        group,
        task: {
          id: task.folder, name: titleOf(task), branch: task.branch,
          agent: now.agent || null, agentLabel: now.agent ? AGENTS[now.agent].label : 'No agent',
          state: group === 'review' ? 'ready' : group, detail: describe(row, now), hint: hintFor(row, now, others),
          unread: Boolean(now.unread), live: now.live, ...flagsOf(row, now, note), ...(team && { team }), ...(also && { also }),
        },
      };
    });
    const tasksIn = (id) => entries.filter((entry) => entry.group === id).map((entry) => entry.task);
    const groups = isGrouped()
      ? GROUPS.map(([id, title]) => ({ id: id === 'review' ? 'ready' : id, title, tasks: tasksIn(id) })).filter((group) => group.tasks.length)
      : [{ id: 'all', title: '', tasks: entries.map((entry) => entry.task) }].filter((group) => group.tasks.length);
    return { groups, ...(message && { message }), ...(!message && usual && { from: usual }) };
  }

  /** The row of a task, if it is in the list. */
  const rowOf = async (folder) => (await sorted()).find((row) => row.task.folder === folder);

  return {
    titleOf,
    redraw,
    summary,
    rowOf,
    /** The tasks' folders in the order of the list. */
    order: async () => (await summary()).groups.flatMap((group) => group.tasks.map((task) => task.id)),
    /** Sentences about the other tasks that changed the same files, from the rows as last read. */
    async alsoChanged(folder) {
      const row = await rowOf(folder);
      return row ? sharedSentences(othersOf(row)) : [];
    },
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
  VIEW, createBoard, createStatus, notifier, usageLines, projectFolder, loadProject, agentAtWork, chatsOf, liveOf,
};
