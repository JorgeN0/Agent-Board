'use strict';

// Puts the list, its commands, the chats and the status bar together.

const path = require('node:path');
const vscode = require('vscode');
const chat = require('./lib/chat');
const dialogs = require('./lib/dialogs');
const tabs = require('./lib/tabs');
const { createBoard, createStatus, notifier, loadProject, liveOf } = require('./lib/board');
const { createCommands, originals, ORIGINAL_SCHEME } = require('./lib/commands');
const { openNotes } = require('./lib/task-notes');
const { openReviewed } = require('./lib/reviewed');

// Run on a row, and do nothing without one.
const ON_ROW = [
  'openAgent', 'reviewChanges', 'handOver', 'stop', 'rename', 'pin', 'unpin', 'markUnread', 'markDone',
  'restore', 'openFolder', 'runChecks', 'runApp',
];
// These ask which task when they are not run on a row, so they also work from the command palette.
const ASKS = ['finish', 'removeTask', 'compare', 'openTerminal'];
const ALONE = ['sideBySide', 'nextQuestion', 'usage', 'checksCommand', 'setupCommand', 'appCommand', 'cleanUp',
  'nextTask', 'previousTask'];
// What the list in the panel may run: on a task, and without one.
const FROM_PANEL = [...ON_ROW, ...ASKS];
const FROM_PANEL_ALONE = ['refresh', 'compare', 'usage', 'nextQuestion', 'toggleGroups', 'connect',
  'checksCommand', 'setupCommand', 'appCommand', 'cleanUp'];

function activate(context) {
  const notes = openNotes(context.globalState);
  const board = createBoard(notes);
  const { titleOf, redraw, refresh } = board;
  const storage = path.join(context.globalStorageUri.fsPath, 'chats');
  tabs.setUp(storage);
  const commands = createCommands({
    notes, titleOf, storage, memory: context.globalState, reviewed: openReviewed(context.workspaceState),
    alsoChanged: board.alsoChanged, listOrder: board.order, rowOf: board.rowOf,
  });
  const status = createStatus();
  const notify = notifier(titleOf);

  /**
   * Registers a command that reports its errors to the user, then reloads the list. A second click
   * on the same thing is ignored until the first is finished, so it cannot start two agents.
   */
  const running = new Set();
  const command = (name, run, subject = () => '') =>
    vscode.commands.registerCommand(`agentBoard.${name}`, async (...args) => {
      const key = `${name} ${subject(...args)}`;
      if (running.has(key)) return void dialogs.showOpen(); // It may be waiting for an answer.
      running.add(key);
      try {
        return await run(...args);
      } catch (error) {
        dialogs.tell('error', error.message);
      } finally {
        running.delete(key);
        refresh();
      }
    });
  // A menu may hand over something that is not a row.
  const taskRow = (row) => (row?.task ? row : undefined);
  const refreshIfOurs = (terminal) => {
    if (tabs.isOurTerminal(terminal)) refresh();
  };

  /** A done task whose agent starts again, or asks something, is not done. */
  async function bringBack(task) {
    if (!notes.get(task.folder).done) return;
    const { main } = await loadProject();
    await notes.set(task.folder, main.path, { done: false });
    redraw();
  }

  // Only the end of a turn can have changed files, so otherwise the rows are not read again.
  const chatChanged = (changedChat) => {
    chat.setBadge(chat.waiting());
    notify(changedChat);
    // A turn has ended, also when its helpers go on.
    if (['idle', 'background'].includes(changedChat.status())) return refresh();
    redraw();
    // Without a project there is nothing to bring back.
    if (!changedChat.isReview) bringBack(changedChat.task).catch(() => {});
  };

  async function runOnTask(name, id) {
    if (!(id === undefined ? FROM_PANEL_ALONE : FROM_PANEL).includes(name)) return undefined;
    const row = id === undefined ? undefined : await board.rowOf(id);
    if (id !== undefined && !row) throw new Error('That task is not in the list any more.');
    return vscode.commands.executeCommand(`agentBoard.${name}`, row);
  }

  // What the buttons in a chat's page may run.
  const onAction = (name, task, data) => {
    if (name === 'branches') return commands.branches();
    if (name === 'newTask') {
      // The start page is told of a failure or a "no", so that the text is not lost.
      if (data) return commands.newTask(data).finally(refresh);
      return vscode.commands.executeCommand('agentBoard.newTask');
    }
    if (!task) return undefined;
    if (name === 'currentTask') return commands.currentTask(task);
    if (name === 'changesSince') return commands.changesSince({ task }, data.id);
    if (['reviewChanges', 'handOver', 'finish', 'sideBySide', 'runChecks', 'runApp'].includes(name)) {
      return vscode.commands.executeCommand(`agentBoard.${name}`, { task });
    }
    return undefined;
  };

  context.subscriptions.push(
    board,
    status,
    chat.setUp(context, { onAction, onChange: chatChanged, onLimits: status.update, titleOf, listTasks: board.summary, liveOf, runOnTask, onShown: refresh }),
    vscode.workspace.registerFileSystemProvider(ORIGINAL_SCHEME, originals, { isCaseSensitive: true, isReadonly: true }),
    // Only what names an agent says which task to make.
    command('newTask', (data) => commands.newTask(data?.agents ? data : undefined)),
    command('refresh', () => {}),
    command('toggleGroups', () => {
      const config = vscode.workspace.getConfiguration('agentBoard');
      return config.update('groupTasks', config.get('groupTasks') === false, vscode.ConfigurationTarget.Global);
    }),
    command('connect', () => chat.openConnect()),
    command('addToChat', commands.addToChat),
    ...ON_ROW.map((name) => command(name, async (clicked) => {
      const row = taskRow(clicked);
      if (row) await commands[name](row);
    }, (clicked) => taskRow(clicked)?.task.folder)),
    ...ASKS.map((name) => command(name, (clicked) => commands[name](taskRow(clicked)), (clicked) => taskRow(clicked)?.task.folder)),
    ...ALONE.map((name) => command(name, () => commands[name]())),
    vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    ...tabs.watch(),
    vscode.workspace.onDidChangeConfiguration((event) => event.affectsConfiguration('agentBoard.groupTasks') && redraw()),
    vscode.window.onDidOpenTerminal(refreshIfOurs),
    vscode.window.onDidCloseTerminal((terminal) => {
      tabs.explainQuickExit(terminal);
      refreshIfOurs(terminal);
    }),
  );
  status.update();
}

function deactivate() {
  tabs.releaseAll();
  return chat.closeAll();
}

module.exports = { activate, deactivate };
