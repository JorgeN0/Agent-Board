'use strict';

// Runs the real extension code against a stand-in for VS Code, on throwaway repos. It shows which
// tabs and diffs the extension asks for; it does not prove how VS Code itself displays them.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { run, makeRepo, write, commitAll } = require('./helpers');
const manifest = require('../package.json');

let vscode; // The stand-in for the running test. The extension asks for it with require('vscode').
const realLoad = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : realLoad(request, ...rest));

class Uri {
  constructor(parts) { Object.assign(this, { scheme: '', path: '', query: '' }, parts); }
  static file(p) { return new Uri({ scheme: 'file', path: p }); }
  static from(parts) { return new Uri(parts); }
  get fsPath() { return this.path; }
}

/** Starts the extension on `folder`. `answers` are given, in order, to whatever it asks. */
function start(folder, { settings = {}, tabGroups = [] } = {}) {
  const board = { terminals: [], errors: [], infos: [], asked: [], diffs: [], answers: [], commands: {} };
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
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(label) { this.label = label; } },
    EventEmitter: class { event = listen; fire() {} dispose() {} },
    window: {
      terminals: board.terminals,
      tabGroups: { all: tabGroups },
      createTreeView: (id, options) => { board.provider = options.treeDataProvider; return board.view; },
      createTerminal: (options) => {
        const terminal = { name: options.name, options, shown: 0, show() { this.shown += 1; } };
        board.terminals.push(terminal);
        return terminal;
      },
      showInputBox: async (options) => answer('input', { title: options.title }),
      showQuickPick: async (items, options) => {
        const label = answer('pick', { title: options.title, labels: items.map((i) => i.label) });
        return items.find((i) => i.label === label);
      },
      showWarningMessage: async (message) => answer('warning', { message }),
      showErrorMessage: (message) => board.errors.push(message),
      showInformationMessage: (message) => board.infos.push(message),
      withProgress: (options, work) => work(),
      onDidOpenTerminal: listen,
      onDidCloseTerminal: listen,
    },
    workspace: {
      workspaceFolders: folder ? [{ uri: Uri.file(folder) }] : undefined,
      getConfiguration: () => ({ get: (key) => settings[key] }),
      registerTextDocumentContentProvider: (scheme, provider) => { board.originals = provider; return listen(); },
      onDidChangeWorkspaceFolders: listen,
    },
    commands: {
      registerCommand: (id, handler) => { board.commands[id] = handler; return listen(); },
      executeCommand: async (id, ...args) => { if (id === 'vscode.changes') board.diffs.push(args); },
    },
  };
  delete require.cache[require.resolve('../extension.js')];
  require('../extension.js').activate({ subscriptions: [] });
  board.rows = () => board.provider.getChildren();
  board.items = async () => (await board.rows()).map((row) => board.provider.getTreeItem(row));
  board.run = (name, row, ...answers) => {
    board.answers = answers;
    return board.commands[`agentBoard.${name}`](row);
  };
  return board;
}

/** Starts what a tab would start, but with a program that writes down what it was given. */
function whatTheAgentGets(root, { shellPath, shellArgs, cwd, env }) {
  const out = path.join(root, 'received.json');
  const childEnv = { ...process.env, ANTHROPIC_API_KEY: 'must-not-arrive', OUT: out };
  for (const [name, value] of Object.entries(env)) if (value === null) delete childEnv[name];
  execFileSync(shellPath, shellArgs, { cwd, env: childEnv });
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

function fakeAgent(root) {
  const file = path.join(root, 'fake agent');
  fs.writeFileSync(file, `#!${process.execPath}
require('fs').writeFileSync(process.env.OUT, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null }));
`, { mode: 0o755 });
  return file;
}

test('New Task creates the folder and opens the agent in it', async (t) => {
  const { root, main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'Fix login', 'Claude', 'Make it work');
  assert.deepEqual(board.errors, []);
  assert.equal(board.terminals.length, 1);
  const { options, shown } = board.terminals[0];
  assert.equal(shown, 1);
  assert.equal(options.name, 'Claude: claude/fix-login');
  assert.equal(options.cwd, path.join(root, 'project-fix-login'));
  assert.equal(options.shellPath, 'claude');
  assert.equal(options.shellArgs.length, 1);
  assert.ok(options.shellArgs[0].startsWith('Task: Fix login\n\nMake it work\n\n'));
  const [item] = await board.items();
  assert.equal(item.label, 'fix-login');
  assert.equal(item.description, 'Claude · 0 files changed · tab open');
});

test('a hostile description reaches the agent as plain text and runs nothing', async (t) => {
  const { root, main } = makeRepo(t);
  const agent = fakeAgent(root);
  const board = start(main, { settings: { claudePath: agent, codexPath: agent } });
  const bait = path.join(root, 'bait');
  const nasty = [
    `$(touch "${bait}")`, `; touch "${bait}"`, `\`touch "${bait}"\``, `&& touch "${bait}" #`, `' " ''' """ \\`,
    '--dangerously-skip-permissions', '-s danger-full-access', '$HOME %PATH% !! * ? ~ {a,b}', 'é 日本 🙂',
  ];
  for (const [index, text] of nasty.entries()) {
    const label = index % 2 ? 'Astra' : 'Claude';
    await board.run('newTask', undefined, `n${index}`, label, text);
    const got = whatTheAgentGets(root, board.terminals.at(-1).options);
    const before = label === 'Astra' ? ['-m', 'gpt-6.3-astra'] : [];
    assert.deepEqual(got.args.slice(0, -1), before);
    assert.ok(got.args.at(-1).startsWith(`Task: n${index}\n\n${text}\n\n`), text);
    assert.equal(got.cwd, path.join(root, `project-n${index}`));
    if (label === 'Claude') assert.equal(got.key, null, 'the API key must not reach Claude');
  }
  assert.deepEqual(board.errors, []);
  assert.equal(fs.existsSync(bait), false);
});

test('cancelling any question creates nothing', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, undefined);
  await board.run('newTask', undefined, 'x', undefined);
  await board.run('newTask', undefined, 'x', 'Claude', undefined);
  write(main, 'dirty.txt', 'x');
  await board.run('newTask', undefined, 'x', 'Claude', '', undefined);
  assert.match(board.asked.at(-1).message, /uncommitted changes/);
  assert.equal(run(main, 'branch', '--list', 'claude/*'), '');
  await board.run('newTask', undefined, 'x', 'Claude', '', 'Create Anyway');
  assert.equal(board.terminals.length, 1);
  assert.deepEqual(board.errors, []);
});

test('a taken name is reported before the description is asked for', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  await board.run('newTask', undefined, 'x', 'Claude');
  assert.match(board.errors[0], /already exists/);
  assert.equal(board.terminals.length, 1);
});

test('Open Agent shows an open tab, also one found again by name; otherwise it offers a choice', async (t) => {
  const { main } = makeRepo(t);
  let board = start(main);
  await board.run('newTask', undefined, 'x', 'Astra', '');
  const [row] = await board.rows();
  await board.run('openAgent', row);
  assert.equal(board.terminals.length, 1);
  assert.equal(board.terminals[0].shown, 2);

  board = start(main); // As after a window reload: new extension, but the terminal is still there.
  const kept = { name: 'Astra: astra/x', shown: 0, show() { this.shown += 1; } };
  board.terminals.push(kept);
  await board.run('openAgent', row);
  assert.equal(kept.shown, 1);

  kept.exitStatus = { code: 0 };
  await board.run('openAgent', row, 'Continue last conversation');
  assert.deepEqual(board.terminals.at(-1).options.shellArgs, ['resume', '--last', '-m', 'gpt-6.3-astra']);
  board.terminals.length = 0;
  await board.run('openAgent', row, 'Start fresh', 'again');
  assert.ok(board.terminals[0].options.shellArgs.at(-1).startsWith('Task: x\n\nagain\n\n'));
  board.terminals.length = 0;
  await board.run('openAgent', row, undefined);
  assert.equal(board.terminals.length, 0);
});

test('asks once for the agent of a worktree made by hand', async (t) => {
  const { root, main } = makeRepo(t);
  run(main, 'worktree', 'add', '-q', '-b', 'my-branch', path.join(root, 'hand'));
  const board = start(main);
  assert.equal((await board.items())[0].description, 'No agent · 0 files changed');
  await board.run('openAgent', (await board.rows())[0], 'Claude', 'Continue last conversation');
  assert.deepEqual(board.terminals[0].options.shellArgs, ['--continue']);
  assert.equal((await board.items())[0].description, 'Claude · 0 files changed · tab open');
});

test('Review Changes opens one diff per file, with the right sides', async (t) => {
  const { main } = makeRepo(t, { 'edit #1?.txt': 'old\n', 'gone.txt': 'was here\n' });
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [row] = await board.rows();
  await board.run('reviewChanges', row);
  assert.match(board.infos[0], /no changes yet/);

  write(row.task.folder, 'edit #1?.txt', 'new\n');
  commitAll(row.task.folder, 'edit');
  fs.rmSync(path.join(row.task.folder, 'gone.txt'));
  write(row.task.folder, 'added.txt', 'hi\n');
  await board.run('reviewChanges', row);
  const [title, resources] = board.diffs[0];
  assert.equal(title, 'Changes: x');
  const sides = resources.map(([uri, original, modified]) => [path.basename(uri.path), Boolean(original), Boolean(modified)]);
  assert.deepEqual(sides, [['added.txt', false, true], ['edit #1?.txt', true, true], ['gone.txt', true, false]]);
  assert.equal(await board.originals.provideTextDocumentContent(resources[1][1]), 'old\n');
  assert.equal(await board.originals.provideTextDocumentContent(resources[2][1]), 'was here\n');
  assert.equal((await board.items())[0].description, 'Claude · 3 files changed · tab open');
});

test('Hand Over opens the other agent read-only, in the same folder, beside the first', async (t) => {
  for (const [label, name, before] of [
    ['Claude', 'Astra review: claude/x', ['-m', 'gpt-6.3-astra', '-s', 'read-only']],
    ['Astra', 'Claude review: astra/x', ['--permission-mode', 'plan']],
  ]) {
    const { main } = makeRepo(t);
    const tabGroups = [{ viewColumn: 1, tabs: [{ label: `${label}: ${label.toLowerCase()}/x` }] }];
    const board = start(main, { tabGroups });
    await board.run('newTask', undefined, 'x', label, '');
    const [row] = await board.rows();
    await board.run('handOver', row);
    assert.equal(board.terminals.length, 1, 'nothing to review yet');

    write(row.task.folder, 'a.txt', 'two\n');
    await board.run('handOver', row);
    const { options } = board.terminals[1];
    assert.equal(options.name, name);
    assert.equal(options.cwd, row.task.folder);
    assert.equal(options.location.viewColumn, 2);
    assert.deepEqual(options.shellArgs.slice(0, -1), before);
    assert.ok(options.shellArgs.at(-1).includes(run(main, 'rev-parse', 'main')));

    await board.run('handOver', row);
    assert.equal(board.terminals.length, 2, 'an open review is shown, not started twice');
    assert.deepEqual(board.errors, []);
  }
});

test('one broken task does not hide the others', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'good', 'Claude', '');
  await board.run('newTask', undefined, 'bad', 'Claude', '');
  run(main, 'config', 'branch.claude/bad.agentBoardBase', 'no-such-branch');
  const items = await board.items();
  assert.deepEqual(items.map((i) => [i.label, i.description]), [ // Git lists worktrees by path.
    ['bad', 'Claude · changes unknown · tab open'], ['good', 'Claude · 0 files changed · tab open'],
  ]);
});

test('says what is wrong when there is no project', async (t) => {
  const { root } = makeRepo(t);
  let board = start(undefined);
  assert.deepEqual(await board.rows(), []);
  assert.match(board.view.message, /Open a folder/);
  board = start(root);
  assert.deepEqual(await board.rows(), []);
  assert.match(board.view.message, /not a Git repository/);
});

test('the manifest keeps the promises made in the README', () => {
  const settings = manifest.contributes.configuration.properties;
  for (const [name, setting] of Object.entries(settings)) assert.equal(setting.scope, 'machine', name);
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported, false);
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.private, true);
  assert.doesNotMatch(`${manifest.name} ${manifest.displayName}`, /claude|anthropic/i);
  const board = start(undefined);
  assert.deepEqual(Object.keys(board.commands).sort(), manifest.contributes.commands.map((c) => c.command).sort());
});
