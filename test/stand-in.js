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

/** A chat's tab. `tell` does what the page in it would do; `posted` is what the page was sent. */
class Panel {
  constructor(type, title, column) {
    Object.assign(this, { type, title, column, visible: true, shown: 0, posted: [], closed: false });
    this.webview = {
      cspSource: 'self-source',
      asWebviewUri: (uri) => uri.path,
      postMessage: (message) => { this.posted.push(structuredClone(message)); },
      onDidReceiveMessage: (handler) => { this.tell = handler; },
    };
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
function start(folder, { settings = {}, tabGroups = [], storage = '/nowhere' } = {}) {
  const board = { terminals: [], panels: [], opened: [], errors: [], infos: [], asked: [], diffs: [], answers: [], commands: {}, refreshes: 0 };
  const answer = (kind, detail) => {
    board.asked.push({ kind, ...detail });
    assert.ok(board.answers.length, `unexpected question: ${JSON.stringify(detail)}`);
    return board.answers.shift();
  };
  const listen = () => ({ dispose() {} });
  board.view = { selection: [], message: undefined, onDidChangeVisibility: listen, dispose() {} };
  vscode = {
    Uri,
    ViewColumn: { Active: -1, One: 1, Two: 2 },
    FileType: { File: 1 },
    RelativePattern: class { constructor(base, pattern) { Object.assign(this, { base, pattern }); } },
    env: { openExternal: (uri) => board.opened.push(uri.text) },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(label) { this.label = label; } },
    EventEmitter: class { event = listen; fire() { board.refreshes += 1; } dispose() {} },
    window: {
      terminals: board.terminals,
      tabGroups: { all: tabGroups },
      createTreeView: (id, options) => { board.provider = options.treeDataProvider; return board.view; },
      createTerminal: (options) => {
        const terminal = { name: options.name, options, shown: 0, show() { this.shown += 1; } };
        board.terminals.push(terminal);
        return terminal;
      },
      createWebviewPanel: (type, title, column) => {
        const panel = new Panel(type, title, column);
        board.panels.push(panel);
        return panel;
      },
      registerWebviewPanelSerializer: (type, serializer) => { board.serializer = serializer; return listen(); },
      showTextDocument: (uri) => board.opened.push(uri.path),
      showInputBox: async (options) => answer('input', { title: options.title }),
      showQuickPick: async (items, options) => {
        const label = answer('pick', { title: options.title, labels: items.map((i) => i.label) });
        return items.find((i) => i.label === label);
      },
      showWarningMessage: async (message, options) =>
        (options?.modal ? answer('warning', { message }) : void board.infos.push(message)),
      showErrorMessage: (message) => board.errors.push(message),
      showInformationMessage: (message) => board.infos.push(message),
      withProgress: (options, work) => work(),
      onDidOpenTerminal: listen,
      onDidCloseTerminal: (handler) => { board.closed = handler; return listen(); },
    },
    workspace: {
      workspaceFolders: folder ? [{ uri: Uri.file(folder) }] : undefined,
      getConfiguration: () => ({ get: (key) => settings[key] }),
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
        if (id === 'vscode.changes') board.diffs.push(args);
        return board.commands[id]?.(...args);
      },
    },
  };
  delete require.cache[require.resolve('../extension.js')];
  delete require.cache[require.resolve('../lib/tabs.js')];
  delete require.cache[require.resolve('../lib/chat.js')];
  const extension = require('../extension.js');
  extension.activate({ subscriptions: [], extensionUri: Uri.file(path.join(__dirname, '..')), globalStorageUri: Uri.file(storage) });
  board.deactivate = extension.deactivate;
  board.rows = () => board.provider.getChildren();
  board.items = async () => (await board.rows()).map((row) => board.provider.getTreeItem(row));
  board.run = (name, row, ...answers) => {
    board.answers = answers;
    return board.commands[`agentBoard.${name}`](row);
  };
  return board;
}

module.exports = { start, Panel };
