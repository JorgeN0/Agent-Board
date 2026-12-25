'use strict';

// A stand-in for VS Code. It records which tabs, chats and diffs the extension asks for.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

// Programs called `claude` and `codex` that only have to exist: these tests never start them.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-bin-'));
for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
process.on('exit', () => fs.rmSync(bin, { recursive: true, force: true }));

let vscode; // The stand-in for the running test. The extension asks for it with require('vscode').
const realLoad = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : realLoad(request, ...rest));

class Uri {
  constructor(parts) { Object.assign(this, { scheme: '', path: '', query: '' }, parts); }
  static file(p) { return new Uri({ scheme: 'file', path: p }); }
  static from(parts) { return new Uri(parts); }
  static joinPath(base, ...parts) { return new Uri({ ...base, path: path.join(base.path, ...parts) }); }
  static parse(text) { return new Uri({ scheme: /^([a-z][\w+.-]*):/i.exec(text)?.[1].toLowerCase(), text }); }
  get fsPath() { return this.path; }
}

/**
 * A chat's tab, or the chat view in the side bar. `tell` does what the page in it would do, with
 * the key of the chat it was last told to draw; `posted` is what the page was sent.
 */
class Panel {
  constructor(type, title, column) {
    Object.assign(this, { type, title, column, visible: true, shown: 0, posted: [], closed: false, badge: undefined });
    this.webview = {
      cspSource: 'self-source',
      asWebviewUri: (uri) => uri.path,
      postMessage: (message) => { this.posted.push(structuredClone(message)); },
      onDidReceiveMessage: (handler) => { this.receive = handler; },
    };
  }
  tell(message) {
    if (!message || typeof message !== 'object' || message.type === 'ready') return this.receive(message);
    return this.receive({ key: this.posted.findLast((m) => m.type === 'init')?.key, ...message });
  }
  onDidChangeVisibility(handler) { this.viewChanged = handler; }
  show() {
    this.shown += 1;
    this.visible = true;
  }
  onDidChangeViewState(handler) { this.viewChanged = handler; }
  onDidDispose(handler) { this.disposed = handler; }
  reveal() { this.shown += 1; }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.disposed?.();
  }
  events(type) { return this.posted.filter((m) => m.type === 'event' && m.event.type === type).map((m) => m.event); }
}

/** Starts the extension on `folder`. `answers` are given, in order, to whatever it asks. */
function start(folder, { settings = {}, tabGroups = [], storage = '/nowhere', memory = new Map(), global = new Map(), chats, realDialogs } = {}) {
  // The other agents' programs may be installed on this computer. No test starts a real one.
  settings.programs ??= Object.fromEntries(['gemini', 'grok', 'copilot', 'cursor', 'qwen', 'kimi', 'vibe'].map((id) => [id, `/nowhere/${id}`]));
  const board = {
    terminals: [], panels: [], opened: [], errors: [], infos: [], asked: [], diffs: [], answers: [], popups: [], commands: {},
    executed: [], settings, memory, global,
    press: undefined, // The button clicked on the next message that is not modal.
  };
  const closed = [];
  const state = (map) => ({
    get: (key) => structuredClone(map.get(key)),
    update: (key, value) => { map.set(key, structuredClone(value)); },
  });
  const button = (message, items) => {
    board.infos.push(message);
    return Promise.resolve(items.includes(board.press) ? board.press : undefined);
  };
  const answer = (kind, detail) => {
    board.asked.push({ kind, ...detail });
    assert.ok(board.answers.length, `unexpected question: ${JSON.stringify(detail)}`);
    return board.answers.shift();
  };
  const listen = () => ({ dispose() {} });
  vscode = {
    Uri,
    Disposable: { from: (...parts) => ({ dispose: () => parts.forEach((part) => part.dispose()) }) },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    FileType: { File: 1 },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    env: { openExternal: (uri) => board.opened.push(uri.text), clipboard: { writeText: async (text) => { board.clipboard = text; } } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1 },
    window: {
      state: { focused: true },
      onDidChangeWindowState: (handler) => {
        board.focus = (focused) => {
          vscode.window.state = { focused };
          handler({ focused });
        };
        return listen();
      },
      terminals: board.terminals,
      tabGroups: { all: tabGroups },
      createStatusBarItem: () => {
        board.status = { visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        return board.status;
      },
      createTerminal: (options) => {
        const terminal = {
          name: options.name, options, shown: 0, state: { isInteractedWith: false },
          show() { this.shown += 1; }, dispose() { this.disposed = true; },
        };
        board.terminals.push(terminal);
        return terminal;
      },
      createWebviewPanel: (type, title, column) => {
        const panel = new Panel(type, title, column);
        board.panels.push(panel);
        return panel;
      },
      registerWebviewViewProvider: (id, provider) => { board.viewProvider = provider; return listen(); },
      registerWebviewPanelSerializer: (type, serializer) => { board.serializer = serializer; return listen(); },
      showSaveDialog: async () => {
        const file = answer('save', {});
        return file && Uri.file(file);
      },
      showTextDocument: (uri) => board.opened.push(uri.path),
      // There is no other way to ask or tell something: the owner wants no popups.
      showInformationMessage: (message, ...items) => {
        board.popups.push(message);
        return button(message, items);
      },
      withProgress: (options, work) => work(),
      onDidOpenTerminal: listen,
      onDidCloseTerminal: (handler) => {
        closed.push(handler);
        board.closed = (terminal) => closed.forEach((each) => each(terminal));
        return listen();
      },
      onDidStartTerminalShellExecution: (handler) => { board.shellStarted = (terminal) => handler({ terminal }); return listen(); },
      onDidEndTerminalShellExecution: (handler) => { board.shellEnded = (terminal) => handler({ terminal }); return listen(); },
    },
    workspace: {
      workspaceFolders: folder ? [{ uri: Uri.file(folder) }] : undefined,
      getConfiguration: () => ({ get: (key) => settings[key], update: async (key, value) => { settings[key] = value; } }),
      onDidChangeConfiguration: listen,
      registerFileSystemProvider: (scheme, provider) => {
        for (const name of ['stat', 'readFile', 'readDirectory', 'createDirectory', 'writeFile', 'delete', 'rename']) {
          assert.equal(typeof provider[name], 'function', `VS Code needs ${name}`);
        }
        board.originals = provider;
        return listen();
      },
      onDidChangeWorkspaceFolders: listen,
    },
    commands: {
      registerCommand: (id, handler) => { board.commands[id] = handler; return listen(); },
      executeCommand: async (id, ...args) => {
        board.executed.push([id, ...args]);
        if (id === 'vscode.changes') board.diffs.push(args);
        if (id === 'agentBoard.chat.focus') board.focusChat();
        return board.commands[id]?.(...args);
      },
    },
  };
  // Every file that asks for `vscode` is loaded again, so that it gets this stand-in.
  for (const file of ['extension', 'lib/dialogs', 'lib/tabs', 'lib/chat', 'lib/team-chats', 'lib/chat-actions', 'lib/chat-pages', 'lib/board', 'lib/commands']) {
    delete require.cache[require.resolve(`../${file}.js`)];
  }
  if (chats) {
    const file = require.resolve('../lib/chat.js');
    require.cache[file] = { id: file, filename: file, loaded: true, exports: chats };
  }
  // The questions of the panel are answered from `answers`, unless the test is about the page.
  if (!realDialogs) {
    const tell = async (level, text, { label, run } = {}) => {
      if (level === 'error') board.errors.push(text);
      else if (await button(text, [label])) return run?.();
    };
    Object.assign(require('../lib/dialogs.js'), {
      confirm: async (message, detail, buttons = [], cancel) => answer('warning', {
        message, detail, cancel,
        buttons: buttons.map((one) => one.label || one),
        danger: buttons.filter((one) => one.danger).map((one) => one.label),
      }),
      pick: async (items, { title, many }) => {
        const label = answer('pick', { title, labels: items.map((i) => i.label), items });
        return many ? label && items.filter((i) => label.includes(i.label)) : items.find((i) => i.label === label);
      },
      input: async ({ title, value }) => answer('input', { title, value }),
      tell,
      news: (text, more) => tell('info', text, more),
    });
  }
  // The list, as the page in the side bar is sent it.
  const boardLib = require('../lib/board.js');
  const { createBoard } = boardLib;
  let list;
  boardLib.createBoard = (...args) => (list = createBoard(...args));
  const extension = require('../extension.js');
  extension.activate({
    subscriptions: [],
    extensionUri: Uri.file(path.join(__dirname, '..')),
    globalStorageUri: Uri.file(storage),
    workspaceState: state(memory),
    globalState: state(global),
  });
  /** Shows the chat view in the side bar, which VS Code makes the first time. */
  board.focusChat = () => {
    if (board.sideBar) return board.sideBar.show();
    board.sideBar = new Panel('agentBoard.chat', 'Agent Board');
    // VS Code's own title stays the same, so this is what the header of the page says.
    Object.defineProperty(board.sideBar, 'title', {
      get() {
        const { task } = this.posted.findLast((message) => message.type === 'init') || {};
        return task ? `${task.agentLabel}${task.isReview ? ' review' : ''} · ${task.name}` : 'Agent Board';
      },
      set(title) {
        if (title !== 'Agent Board') throw new Error('The title of the view repeats what the page says.');
      },
    });
    board.viewProvider.resolveWebviewView(board.sideBar);
  };
  board.window = vscode.window;
  board.deactivate = extension.deactivate;
  // A row of the list: the task's fields, and `task` as the commands name it.
  const rowsOf = ({ groups }) => groups.flatMap((group) => group.tasks).map((task) => (
    { ...task, label: task.name, description: task.detail, task: { folder: task.id, branch: task.branch } }
  ));
  // What the list shows now; `rows` and `items` are as after Refresh.
  const refreshed = async () => {
    await board.commands['agentBoard.refresh']();
    return list.summary();
  };
  board.shownItems = async () => rowsOf(await list.summary());
  board.rows = async () => rowsOf(await refreshed());
  board.items = board.rows;
  /** The headings, each with the titles under it. */
  board.groups = async () => (await refreshed()).groups.map((group) => [group.title, group.tasks.map((task) => task.name)]);
  board.message = async () => (await refreshed()).message;
  /** What the menu of a row in the page does. */
  board.onRow = async (name, row) => {
    const message = { type: 'board', name, id: row.task.folder };
    if (!chats) {
      // Not `ready`: a page that is there would count as having seen its chat.
      if (!board.sideBar) board.focusChat();
      return board.sideBar.receive(message);
    }
    try {
      await chats.handlers.runOnTask(name, message.id);
    } catch (error) {
      board.errors.push(error.message);
    }
  };
  board.run = (name, row, ...answers) => {
    board.answers = answers;
    return row?.task ? board.onRow(name, row) : board.commands[`agentBoard.${name}`](row);
  };
  return board;
}

/**
 * Stands in for lib/chat.js where a test is about the list: it holds chats in the state the test
 * puts them in, and records what the board asks of them.
 */
function fakeChats() {
  const all = new Map();
  const key = (agent, folder, isReview = false) => JSON.stringify([folder, agent, isReview]);
  const fake = {
    calls: [],
    handlers: {},
    redraws: 0, // How often the list was to be drawn again.
    known: { claude: null, astra: null },
    /** A chat of `task` in the state `about`: status, unread, failed, lastText, running. */
    add(task, agent, about = {}, isReview = false) {
      const chat = {
        task, agent, isReview,
        state: { status: 'idle', unread: false, failed: false, running: true, ...about },
        status: () => chat.state.status,
        live: () => chat.state.live ?? {},
        summary: () => ({ unread: chat.state.unread, failed: chat.state.failed, lastText: chat.state.lastText, at: chat.state.at }),
        stop: () => fake.calls.push(['stop', agent]),
        show: () => fake.calls.push(['show', agent, task.branch]),
        markUnread: () => { chat.state.unread = true; },
      };
      all.set(key(agent, task.folder, isReview), chat);
      return chat;
    },
    /** As when a chat's state changes while the extension runs. */
    change(chat, about) {
      Object.assign(chat.state, about);
      fake.handlers.onChange(chat);
    },
    setUp: (context, handlers) => { fake.handlers = handlers; return { dispose() {} }; },
    findChat: (agent, folder, isReview) => all.get(key(agent, folder, isReview)),
    getChat: (task, agent, isReview) => fake.findChat(agent, task.folder, isReview) || fake.add(task, agent, { running: false }, isReview),
    workingChat: (folder) => [...all.values()].find((c) => c.task.folder === folder && !c.isReview && c.state.running),
    waiting: () => [...all.values()].filter((c) => c.status() === 'needs you').length,
    showChat: (task, agent) => fake.calls.push(['showChat', agent, task.branch]),
    showStart: () => fake.calls.push(['showStart']),
    currentFolder: () => fake.current,
    laterCount: (folder) => [...all.values()].filter((c) => c.task.folder === folder).reduce((sum, c) => sum + (c.state.later ?? 0), 0),
    openConnect: () => fake.calls.push(['openConnect']),
    setBadge: () => {},
    available: () => ['claude', 'astra'],
    plans: () => ['claude', 'astra'],
    redrawTitles: () => fake.calls.push(['redrawTitles']),
    redrawTasks: () => { fake.redraws += 1; },
    showChanges: (view) => fake.calls.push(['showChanges', view]),
    startChat: (task, agent, isReview, what) => fake.calls.push(['startChat', agent, task.branch, what]),
    openSideBySide: (list) => fake.calls.push(['sideBySide', list.map((c) => `${c.agent} ${c.task.branch}`)]),
    insert: (text) => fake.calls.push(['insert', text]),
    endTask: (folder) => {
      fake.calls.push(['endTask', folder]);
      for (const [id, chat] of all) if (chat.task.folder === folder) all.delete(id);
    },
    limits: () => fake.known,
    refreshLimits: async () => fake.calls.push(['refreshLimits']),
    closeAll: async () => {},
    teamLabel: () => undefined,
    sameTeam: () => false,
    isTeamStep: () => false,
    teamRemoved: () => {},
    appChanged: () => {},
    isClosing: () => false,
  };
  return fake;
}

// No test may reach the Ollama of this computer.
const ollama = require('../lib/ollama');
for (const name of ['listModels', 'makeRoom', 'removeCopies']) {
  ollama[name] = async () => { throw new Error('Ollama is not running on this computer.'); };
}

module.exports = { start, Panel, fakeChats };
