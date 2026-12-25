'use strict';

// Commit, "not committed" and "reviewed" on the Changes view, on throwaway repos.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { run, makeRepo, write } = require('./helpers');
const standIn = require('./stand-in');
const gitLib = require('../lib/git');
const { messageFor, diffFor } = require('../lib/changes-view');

/** A repo with one task, made the way the user makes it. */
async function withTask(t) {
  const repo = makeRepo(t, { 'a.txt': 'one\n', 'b.txt': 'two\n', '.gitignore': 'ignored/\n' });
  const chats = standIn.fakeChats();
  const board = standIn.start(repo.main, { settings: { openIn: 'sideBar' }, chats });
  await board.run('newTask', { name: 'fix-login', agents: ['claude'] });
  assert.deepEqual(board.errors, []);
  const folder = path.join(repo.root, 'project-fix-login');
  const open = async () => {
    const row = (await board.rows()).find((r) => r.task.folder === folder);
    chats.calls.length = 0;
    await board.run('reviewChanges', row);
    return chats.calls.findLast(([name]) => name === 'showChanges')?.[1];
  };
  const commit = async (view, ...answers) => {
    board.answers = answers;
    board.infos.length = board.errors.length = board.asked.length = 0;
    return view.commit();
  };
  return { ...repo, board, chats, folder, open, commit };
}

const head = (folder) => run(folder, 'rev-parse', 'HEAD');
const status = (folder) => run(folder, 'status', '--porcelain', '--untracked-files=all');
const paths = (files) => files.map((file) => file.path).sort();
const said = (board) => board.asked.map((one) => one.detail || one.message || '').join('\n');

function hook(main, name, body) {
  const file = path.join(main, '.git', 'hooks', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

test('the Changes view has all changes and those not committed; Commit commits all of those', async (t) => {
  const { folder, open, commit, board, main } = await withTask(t);
  write(folder, 'committed.txt', 'x\n');
  run(folder, 'add', '-A');
  run(folder, 'commit', '-qm', 'first');
  write(folder, 'a.txt', 'changed\n');
  write(folder, 'sub/new.txt', 'new\n');
  write(folder, '.env', 'SECRET=1\n');
  write(folder, 'ignored/x', 'x\n');
  fs.rmSync(path.join(folder, 'b.txt'));
  const view = await open();
  const message = messageFor(view);
  assert.deepEqual(paths(message.files), ['.env', 'a.txt', 'b.txt', 'committed.txt', 'sub/new.txt']);
  assert.deepEqual(paths(message.uncommitted.files), ['.env', 'a.txt', 'b.txt', 'sub/new.txt']);
  assert.match((await diffFor(view.head, 'a.txt')).diff, /\+changed/);

  const before = head(main);
  const next = await commit(view, 'Fix it');
  assert.deepEqual(board.errors, []);
  assert.equal(board.asked[0].value, 'fix-login');
  const [asked] = board.asked;
  assert.equal(asked.kind, 'input');
  assert.equal(run(folder, 'log', '-1', '--format=%s'), 'Fix it');
  assert.equal(run(folder, 'rev-list', '--count', 'main..HEAD'), '2', 'nothing is amended');
  assert.equal(status(folder), '');
  assert.equal(head(main), before);
  assert.deepEqual(board.infos, ['Committed 4 files on claude/fix-login. Nothing was uploaded.']);
  assert.deepEqual(next.head.files, []);
  assert.equal(next.head.detail, 'Everything is committed.');
});

test('the question names the branch, the count, files that look private, hooks and signing', async (t) => {
  const { folder, open, main } = await withTask(t);
  for (const name of ['.env', 'deep/id_rsa', 'server.key', 'cert.pem', 'credentials.json', 'plain.txt']) write(folder, name, 'x\n');
  hook(main, 'pre-commit', 'exit 0');
  run(main, 'config', 'commit.gpgsign', 'true');
  const view = await open();
  let prompt;
  const dialogs = require('../lib/dialogs');
  const input = dialogs.input;
  dialogs.input = async (what) => { prompt = what; return undefined; };
  t.after(() => { dialogs.input = input; });
  await view.commit();
  assert.equal(prompt.title, 'Commit 6 files');
  for (const part of ['claude/fix-login', '6 files', '.env', 'deep/id_rsa', 'server.key', 'cert.pem', 'credentials.json', 'pre-commit', 'signs']) {
    assert.ok(prompt.prompt.includes(part), part);
  }
  assert.ok(!prompt.prompt.includes('plain.txt'));
  assert.equal(prompt.validate('  '), 'Type a message.');
  assert.equal(prompt.validate('ok'), undefined);
  assert.equal(status(folder).split('\n').length, 6, 'Cancel commits nothing');
});

test('a file or branch that changed since the user looked stops the commit and shows the new state', async (t) => {
  const { folder, open, commit, board } = await withTask(t);
  write(folder, 'a.txt', 'seen\n');
  const view = await open();
  const before = head(folder);
  write(folder, 'a.txt', 'not seen\n');
  const next = await commit(view);
  assert.equal(head(folder), before);
  assert.equal(board.asked.length, 0);
  assert.match(board.infos.join(), /changed since you looked/);
  assert.match((await diffFor(next.head, 'a.txt')).diff, /not seen/);

  // Also when it happens while the question is open.
  const dialogs = require('../lib/dialogs');
  const input = dialogs.input;
  dialogs.input = async () => { write(folder, 'late.txt', 'late\n'); return 'msg'; };
  t.after(() => { dialogs.input = input; });
  const again = await commit(next);
  assert.equal(head(folder), before);
  assert.match(board.errors.join(), /changed since you looked/);
  assert.deepEqual(paths(again.head.files), ['a.txt', 'late.txt']);

  dialogs.input = async () => { run(folder, 'commit', '-qm', 'by the user', '--allow-empty'); return 'msg'; };
  const moved = head(folder);
  await commit(again);
  assert.notEqual(head(folder), moved);
  assert.equal(run(folder, 'log', '-1', '--format=%s'), 'by the user');
  assert.match(board.errors.join(), /changed since you looked/);
});

test('an agent or a command in the folder stops the commit, also one that starts while it is asked', async (t) => {
  const { folder, open, commit, board, chats, root } = await withTask(t);
  write(folder, 'a.txt', 'changed\n');
  const view = await open();
  const before = head(folder);
  const task = { folder, branch: 'claude/fix-login' };
  const chat = chats.add(task, 'claude', { status: 'working' });
  await commit(view, undefined);
  assert.match(board.asked[0].message, /cannot be committed yet/);
  assert.match(said(board), /still busy/);
  chat.state.status = 'background';
  await commit(view, undefined);
  assert.match(said(board), /helpers|Helpers/);
  chat.state.status = 'idle';

  const dialogs = require('../lib/dialogs');
  const input = dialogs.input;
  dialogs.input = async () => { chat.state.status = 'working'; return 'msg'; };
  t.after(() => { dialogs.input = input; });
  await commit(view, undefined);
  assert.equal(head(folder), before);
  assert.match(said(board), /still busy/);
  dialogs.input = input;
  chat.state.status = 'idle';

  const lock = require('../lib/folder-lock');
  const release = lock.reserve(path.join(root, 'locks'), folder, 'The checks run.');
  await commit(view, undefined);
  assert.match(said(board), /The checks run\./);
  release();
  assert.equal(head(folder), before);
});

test('a failing hook leaves the files and what was staged as they were', async (t) => {
  const { folder, open, commit, board, main } = await withTask(t);
  write(folder, 'a.txt', 'staged\n');
  run(folder, 'add', 'a.txt');
  write(folder, 'a.txt', 'staged, then more\n');
  write(folder, 'new.txt', 'new\n');
  hook(main, 'pre-commit', 'echo "lint failed <img>" >&2\nexit 1');
  const view = await open();
  const before = head(folder);
  const index = run(folder, 'ls-files', '-s');
  const state = status(folder);
  await commit(view, 'msg');
  assert.equal(head(folder), before);
  assert.equal(status(folder), state);
  assert.equal(run(folder, 'ls-files', '-s'), index);
  assert.match(board.errors.join(), /Nothing was committed.*lint failed/s);
  const gitDir = run(folder, 'rev-parse', '--absolute-git-dir');
  assert.ok(!fs.existsSync(path.join(gitDir, 'index.lock')));
});

test('a signing program that fails commits nothing', async (t) => {
  const { folder, open, commit, board, main } = await withTask(t);
  write(folder, 'a.txt', 'changed\n');
  run(main, 'config', 'commit.gpgsign', 'true');
  run(main, 'config', 'gpg.program', 'false');
  const view = await open();
  const before = head(folder);
  await commit(view, 'msg');
  assert.equal(head(folder), before);
  assert.equal(status(folder), 'M a.txt'.padStart(6));
  assert.match(board.errors.join(), /Nothing was committed/);
});

test('hooks run; one that changes what goes in is reported', async (t) => {
  const { folder, open, commit, board, main } = await withTask(t);
  write(folder, 'a.txt', 'changed\n');
  hook(main, 'pre-commit', 'echo formatted > b.txt\ngit add b.txt');
  await commit(await open(), 'msg');
  assert.deepEqual(board.errors, []);
  assert.match(board.infos.join(), /Agent Board uploaded nothing\. The project's hooks ran\. A hook changed/);
  assert.equal(run(folder, 'show', 'HEAD:b.txt'), 'formatted');
  assert.equal(status(folder), '');
});

test('no name, a lock, a repository inside, files Git does not look at, and a conflict all refuse', async (t) => {
  const { folder, open, main, root } = await withTask(t);
  write(folder, 'a.txt', 'changed\n');
  const view = await open();
  const task = { folder, branch: 'claude/fix-login', base: 'main' };
  const info = { path: main, branch: 'main' };
  const shown = await gitLib.commitState(folder);
  const check = () => gitLib.commitCheck(info, task, shown);
  assert.equal((await check()).ok, true);

  const gitDir = run(folder, 'rev-parse', '--absolute-git-dir');
  fs.writeFileSync(path.join(gitDir, 'index.lock'), '');
  await assert.rejects(gitLib.commit(info, task, shown, 'm'), /using Git/);
  assert.ok(fs.existsSync(path.join(gitDir, 'index.lock')), 'the lock of another is left alone');
  fs.rmSync(path.join(gitDir, 'index.lock'));

  const was = { HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => { for (const [k, v] of Object.entries(was)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  Object.assign(process.env, { HOME: root, XDG_CONFIG_HOME: root, GIT_CONFIG_NOSYSTEM: '1' });
  run(main, 'config', '--unset', 'user.email');
  const named = await check();
  assert.equal(named.code, 'identity');
  assert.match(named.reason, /git config --global user\.email/);
  run(main, 'config', 'user.email', 'test@example.invalid');

  run(folder, 'update-index', '--assume-unchanged', 'b.txt');
  assert.equal((await check()).code, 'unwatched');
  run(folder, 'update-index', '--no-assume-unchanged', 'b.txt');

  fs.mkdirSync(path.join(folder, 'inner'));
  run(path.join(folder, 'inner'), 'init', '-q');
  write(folder, 'inner/x', 'x\n');
  assert.equal((await check()).code, 'nested');
  fs.rmSync(path.join(folder, 'inner'), { recursive: true });

  assert.equal((await gitLib.commitCheck({ path: folder, branch: 'main' }, task, shown)).code, 'main');
  run(folder, 'checkout', '-q', '--detach');
  assert.equal((await check()).code, 'detached');
  run(folder, 'checkout', '-q', 'claude/fix-login');
  assert.equal((await gitLib.commitCheck(info, { ...task, base: 'claude/fix-login' }, shown)).code, 'base');

  fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), `${head(folder)}\n`);
  assert.equal((await check()).code, 'busy');
  fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));

  run(folder, 'stash', '-q');
  write(folder, 'a.txt', 'other\n');
  run(folder, 'commit', '-qam', 'other');
  assert.throws(() => run(folder, 'stash', 'pop', '-q'));
  assert.equal((await check()).code, 'unmerged');
  assert.ok(view);
});

test('line endings, odd names, staged work and a submodule go in as they were shown', async (t) => {
  const { folder, open, commit, board, main } = await withTask(t);
  run(main, 'config', 'core.autocrlf', 'true');
  write(folder, 'win.txt', 'one\r\ntwo\r\n');
  write(folder, '-n --output=x.txt', 'x\n');
  write(folder, 'ünï code.txt', 'x\n');
  write(folder, 'ignored/forced', 'x\n');
  run(folder, 'add', '-f', 'ignored/forced');
  run(folder, 'rm', '-q', '--cached', 'b.txt'); // Still on disk, so `add -A` takes it up again.
  const other = makeRepo(t);
  run(folder, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', other.main, 'module');
  const view = await open();
  await commit(view, '--only ünï "quoted" $(id)');
  assert.deepEqual(board.errors, []);
  assert.equal(run(folder, 'log', '-1', '--format=%s'), '--only ünï "quoted" $(id)');
  assert.equal(run(folder, 'cat-file', '-p', 'HEAD:win.txt'), 'one\ntwo');
  assert.equal(run(folder, 'show', 'HEAD:b.txt'), 'two');
  assert.equal(run(folder, 'show', 'HEAD:ignored/forced'), 'x');
  assert.match(run(folder, 'ls-tree', 'HEAD', 'module'), /^160000/);
  assert.equal(status(folder), '');
});

test('a mark for reviewed belongs to the exact content, is kept, and goes with the task', async (t) => {
  const { folder, open, board, main } = await withTask(t);
  write(folder, 'a.txt', 'changed\n');
  let view = await open();
  assert.equal(await view.review('a.txt', false, true), undefined, 'not seen yet, so it cannot be ticked');
  assert.equal(messageFor(view).files[0].reviewed, undefined);
  await diffFor(view, 'a.txt', (hash) => view.seen('a.txt', false, hash));
  // Nothing is committed, so both lists show the same.
  assert.equal(await view.review('a.txt', false, true), true);
  const state = status(folder);
  view = await open();
  assert.equal(messageFor(view).files[0].reviewed, true);
  assert.equal(messageFor(view).uncommitted.files[0].reviewed, true);
  assert.equal(status(folder), state, 'it never affects Git');
  write(folder, 'a.txt', 'changed again\n');
  view = await open();
  assert.equal(messageFor(view).files[0].reviewed, undefined);
  write(folder, 'a.txt', 'changed\n');
  assert.equal([...board.memory.values()].flatMap((all) => Object.keys(all)).includes(folder), true);
  run(folder, 'commit', '-qam', 'done');
  run(main, 'merge', '-q', '--no-ff', '-m', 'm', 'claude/fix-login');
  await board.run('removeTask', (await board.rows())[0], 'Remove Folder and Branch');
  assert.ok(!fs.existsSync(folder));
  assert.deepEqual(board.memory.get('agentBoard.reviewed'), {});
});
