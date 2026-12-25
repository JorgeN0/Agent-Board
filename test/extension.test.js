'use strict';

// Runs the real extension code against a stand-in for VS Code, on throwaway repos. It shows which
// tabs and diffs the extension asks for; it does not prove how VS Code itself displays them.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { run, makeRepo, write, commitAll } = require('./helpers');
const standIn = require('./stand-in');
const manifest = require('../package.json');
const gitLib = require('../lib/git');
const folderLock = require('../lib/folder-lock');
const { openNotes } = require('../lib/task-notes');

// Unless they give fake chats, these tests are about terminal tabs; test/chat.test.js has the chats.
const start = (folder, { settings, chats = standIn.fakeChats(), ...rest } = {}) =>
  Object.assign(standIn.start(folder, { settings: { openIn: 'terminal', ...settings }, chats, ...rest }), { chats });

/** A board that opens chats, and in it one task per name, made the way the user makes them. */
async function withTasks(t, names, options = {}) {
  const repo = makeRepo(t);
  const board = start(repo.main, { ...options, settings: { openIn: 'sideBar', ...options.settings } });
  for (const name of names) await board.run('newTask', { name, agents: ['claude'] });
  assert.deepEqual(board.errors, []);
  board.chats.calls.length = 0;
  const rowFor = async (name) => (await board.rows()).find((r) => r.task.branch === `claude/${name}`);
  const folderOf = (name) => path.join(repo.root, `project-${name}`);
  return { ...repo, board, chats: board.chats, rowFor, folderOf };
}

/** The changes the board last asked the panel to show. */
const shownChanges = (board) => board.chats.calls.findLast(([name]) => name === 'showChanges')[1];

/** Commits a new file in a task, so that there is something to merge. */
function work(folder, name = 'new.txt') {
  write(folder, name, 'new\n');
  commitAll(folder, `add ${name}`);
}

const settled = () => new Promise((resolve) => { setTimeout(resolve, 150); }); // Refreshes wait 100 ms.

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
  assert.equal(options.name, 'Claude: project-fix-login');
  assert.equal(options.cwd, path.join(root, 'project-fix-login'));
  assert.equal(options.shellPath, 'claude');
  assert.equal(options.shellArgs.length, 1);
  assert.ok(options.shellArgs[0].startsWith('Task: Fix login\n\nMake it work\n\n'));
  const [item] = await board.items();
  assert.equal(item.label, 'fix-login');
  assert.deepEqual([item.agentLabel, item.description], ['Claude', '0 files changed · tab open']);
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
    const label = index % 2 ? 'Codex' : 'Claude';
    await board.run('newTask', undefined, `n${index}`, label, text);
    const got = whatTheAgentGets(root, board.terminals.at(-1).options);
    assert.deepEqual(got.args.slice(0, -1), []);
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

test('after a reload, a tab from when Codex was called Astra is still the agent at work there', async (t) => {
  const { main } = makeRepo(t);
  let board = start(main);
  await board.run('newTask', undefined, 'x', 'Codex', '');
  const [row] = await board.rows();
  board = start(main);
  const kept = { name: 'Astra: project-x', shown: 0, show() { this.shown += 1; } };
  board.terminals.push(kept);
  await board.run('openAgent', row);
  assert.deepEqual([board.terminals, kept.shown, board.asked], [[kept], 1, []]);
});

test('Open Agent shows an open tab, also one found again by name; otherwise it offers a choice', async (t) => {
  const { main } = makeRepo(t);
  let board = start(main);
  await board.run('newTask', undefined, 'x', 'Codex', '');
  const [row] = await board.rows();
  await board.run('openAgent', row);
  assert.equal(board.terminals.length, 1);
  assert.equal(board.terminals[0].shown, 2);

  board = start(main); // As after a window reload: new extension, but the terminal is still there.
  const kept = { name: 'Codex: project-x', shown: 0, show() { this.shown += 1; } };
  board.terminals.push(kept);
  await board.run('openAgent', row);
  assert.equal(kept.shown, 1);

  kept.exitStatus = { code: 0 };
  await board.run('openAgent', row, 'Continue last conversation');
  assert.deepEqual(board.terminals.at(-1).options.shellArgs, ['resume', '--last']);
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
  const [before] = await board.items();
  assert.deepEqual([before.agentLabel, before.description], ['No agent', '0 files changed']);
  await board.run('openAgent', (await board.rows())[0], 'Claude', 'Continue last conversation');
  assert.deepEqual(board.terminals[0].options.shellArgs, ['--continue']);
  const [after] = await board.items();
  assert.deepEqual([after.agentLabel, after.description], ['Claude', '0 files changed · tab open']);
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
  const view = shownChanges(board);
  assert.equal(view.title, 'Changes: x');
  assert.deepEqual(view.files.map((f) => `${f.status} ${f.path}`), ['M edit #1?.txt', 'D gone.txt', 'A added.txt']);
  assert.equal(String(await view.before(view.files[1])), 'was here\n');
  assert.equal(String(await view.after(view.files[2])), 'hi\n');
  assert.deepEqual(board.diffs, [], 'no diff editor unless it is asked for');
  await view.openInEditor();
  const [title, resources] = board.diffs[0];
  assert.equal(title, 'Changes: x');
  const sides = resources.map(([uri, original, modified]) => [path.basename(uri.path), Boolean(original), Boolean(modified)]);
  assert.deepEqual(sides, [['edit #1?.txt', true, true], ['gone.txt', true, false], ['added.txt', false, true]]);
  assert.equal(String(await board.originals.readFile(resources[0][1])), 'old\n');
  assert.equal(String(await board.originals.readFile(resources[1][1])), 'was here\n');
  assert.equal((await board.originals.stat(resources[1][1])).size, 9);
  assert.equal((await board.items())[0].description, '3 files changed · 1 commit · tab open');
});

test('Review Changes opens at most 300 files, your own edits first, and says so', async (t) => {
  const { main } = makeRepo(t, { 'z-edited.txt': 'old\n' });
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [row] = await board.rows();
  write(row.task.folder, 'z-edited.txt', 'new\n');
  for (let i = 0; i < 400; i += 1) write(row.task.folder, `generated/${i}.txt`, 'x');
  await board.run('reviewChanges', row);
  assert.equal(shownChanges(board).files.length, 401);
  await shownChanges(board).openInEditor();
  const [, resources] = board.diffs[0];
  assert.equal(resources.length, 300);
  assert.equal(path.basename(resources[0][0].path), 'z-edited.txt');
  assert.match(board.infos[0], /first 300 of 401 changed files.*\.gitignore/);
});

test('Hand Over opens the other agent read-only, in the same folder, beside the first', async (t) => {
  for (const [label, name, before] of [
    ['Claude', 'Codex review: project-x', ['-s', 'read-only']],
    ['Codex', 'Claude review: project-x', ['--permission-mode', 'plan']],
  ]) {
    const { main } = makeRepo(t);
    const tabGroups = [{ viewColumn: 1, tabs: [{ label: `${label}: project-x` }] }];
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

test('a double click starts one review, not two', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [row] = await board.rows();
  write(row.task.folder, 'a.txt', 'two\n');
  await Promise.all([board.run('handOver', row), board.run('handOver', row)]);
  assert.equal(board.terminals.length, 2);
  board.terminals.pop();
  await board.run('handOver', row); // Not blocked afterwards.
  assert.equal(board.terminals.length, 2);
});

test('an agent that switches branch keeps its tab, so no second agent starts in its folder', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [old] = await board.rows();
  run(old.task.folder, 'switch', '-q', '-c', 'something-else');
  const [item] = await board.items();
  assert.equal(item.label, 'something-else');
  assert.equal(item.agentLabel, 'Claude');
  assert.match(item.description, / tab open$/);
  for (const row of [old, (await board.rows())[0]]) await board.run('openAgent', row);
  assert.equal(board.terminals.length, 1);
  board.terminals[0].name = 'renamed by the user';
  await board.run('openAgent', old);
  assert.equal(board.terminals.length, 1);
  assert.deepEqual(board.errors, []);
});

test('an agent never reviews its own work, even when the branch name points to the other agent', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [row] = await board.rows();
  run(row.task.folder, 'switch', '-q', '-c', 'astra/looks-like-the-other');
  write(row.task.folder, 'a.txt', 'two\n');
  await board.run('handOver', (await board.rows())[0]);
  assert.equal(board.terminals[1].name, 'Codex review: project-x');
});

test('closing a tab updates the list once, also when the user renamed it; other terminals do not', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const terminal = Object.assign(board.terminals.pop(), { name: 'renamed', exitStatus: { code: 0 } });
  await settled();
  const before = board.chats.redraws;
  board.closed({ name: 'zsh', exitStatus: { code: 0 } });
  await settled();
  assert.equal(board.chats.redraws, before);
  board.closed(terminal);
  board.closed(terminal);
  await settled();
  assert.equal(board.chats.redraws, before + 1);
});

test('a missing program is reported before anything is created', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { claudePath: '/nowhere/claude', codexPath: 'no-such-program' } });
  await board.run('newTask', undefined, 'x', 'Claude');
  await board.run('newTask', undefined, 'x', 'Codex');
  assert.match(board.errors[0], /"\/nowhere\/claude".*agentBoard\.claudePath/);
  assert.match(board.errors[1], /"no-such-program".*agentBoard\.codexPath/);
  assert.deepEqual(await board.rows(), []);
  assert.equal(board.terminals.length, 0);
});

test('explains what to do when there was nothing to continue', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const close = (code) => {
    const terminal = board.terminals.pop();
    terminal.exitStatus = { code };
    board.closed(terminal);
  };
  close(1); // A new task that fails is not about continuing.
  assert.deepEqual(board.infos, []);
  const [row] = await board.rows();
  await board.run('openAgent', row, 'Continue last conversation');
  close(0);
  assert.deepEqual(board.infos, []);
  await board.run('openAgent', row, 'Continue last conversation');
  close(1);
  assert.match(board.infos[0], /Start fresh/);
});

test('a row whose folder is gone starts nothing', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'x', 'Claude', '');
  const [row] = await board.rows();
  board.terminals.length = 0;
  fs.rmSync(row.task.folder, { recursive: true });
  for (const name of ['openAgent', 'reviewChanges', 'handOver']) await board.run(name, row);
  assert.equal(board.errors.length, 3);
  assert.match(board.errors[0], /its folder is gone/);
  assert.equal(board.terminals.length, 0);
});

test('a review does not cover the work it reviews when the agent has tabs in both columns', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { tabGroups: [
    { viewColumn: 1, tabs: [{ label: 'Claude: project-a' }] }, { viewColumn: 2, tabs: [{ label: 'Claude: project-b' }] },
  ] });
  for (const [name, column] of [['a', 2], ['b', 1]]) {
    await board.run('newTask', undefined, name, 'Claude', '');
    const row = (await board.rows()).find((r) => r.task.branch === `claude/${name}`);
    write(row.task.folder, 'a.txt', 'two\n');
    await board.run('handOver', row);
    assert.equal(board.terminals.at(-1).options.location.viewColumn, column, name);
  }
});

test('one broken task does not hide the others', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'good', 'Claude', '');
  await board.run('newTask', undefined, 'bad', 'Claude', '');
  run(main, 'config', 'branch.claude/bad.agentBoardBase', 'no-such-branch');
  const items = await board.items();
  assert.deepEqual(items.map((i) => i.label), ['bad', 'good']); // Git lists worktrees by path.
  assert.match(items[0].description, /^changes unknown: .*no-such-branch.* · tab open$/);
  assert.match(items[0].hint.at(-1), /no-such-branch/);
  assert.equal(items[1].description, '0 files changed · tab open');
});

test('says what is wrong when there is no project', async (t) => {
  const { root } = makeRepo(t);
  let board = start(undefined);
  assert.deepEqual(await board.rows(), []);
  assert.match(await board.message(), /Open a folder/);
  board = start(root);
  assert.deepEqual(await board.rows(), []);
  assert.match(await board.message(), /not a Git repository/);
});

test('tasks are grouped by what they are doing, pinned ones first', async (t) => {
  const { board, chats, rowFor, folderOf } = await withTasks(t, ['ask', 'busy', 'changed', 'old', 'quiet', 'z']);
  chats.add((await rowFor('ask')).task, 'claude', { status: 'needs you' });
  chats.add((await rowFor('busy')).task, 'claude', { status: 'working' });
  write(folderOf('changed'), 'a.txt', 'two\n');
  await board.run('markDone', await rowFor('old'));
  await board.run('pin', await rowFor('z'));
  assert.deepEqual(await board.groups(), [
    ['Needs you', ['ask']], ['Working', ['busy']], ['Ready for review', ['changed']], ['Idle', ['z', 'quiet']], ['Done', ['old']],
  ]);
  await board.run('toggleGroups');
  assert.equal(board.settings.groupTasks, false);
  assert.deepEqual((await board.shownItems()).map((i) => i.label), ['z', 'ask', 'busy', 'changed', 'old', 'quiet']);
  assert.deepEqual(board.errors, []);
});

test('a done task whose agent starts again moves back, and stays back', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x']);
  await board.run('markDone', await rowFor('x'));
  const chat = chats.add((await rowFor('x')).task, 'claude');
  chats.change(chat, { status: 'working' });
  await settled();
  chats.change(chat, { status: 'idle' });
  assert.deepEqual(await board.groups(), [['Idle', ['x']]]);
  await board.run('markDone', await rowFor('x'));
  await board.run('restore', await rowFor('x'));
  assert.deepEqual(await board.groups(), [['Idle', ['x']]]);
});

test('a title of its own, a pin and done are kept for the folder; the branch keeps its name', async (t) => {
  const { main, board, rowFor, folderOf } = await withTasks(t, ['x']);
  await board.run('rename', await rowFor('x'), undefined);
  assert.equal((await rowFor('x')).label, 'x', 'cancelling changes nothing');
  assert.equal(board.global.size, 0);
  await board.run('rename', await rowFor('x'), '  Sign-in page ');
  await board.run('pin', await rowFor('x'));
  const item = await rowFor('x');
  assert.equal(item.label, 'Sign-in page');
  assert.equal(item.pinned, true);
  assert.equal(run(folderOf('x'), 'branch', '--show-current'), 'claude/x');

  const again = start(main, { global: board.global });
  assert.equal((await again.items())[0].label, 'Sign-in page');
  await again.run('rename', (await again.rows())[0], '');
  await again.run('unpin', (await again.rows())[0]);
  assert.equal((await again.items())[0].label, 'x');
});

test('notes of folders that are gone are forgotten, only for the project that was listed', async () => {
  const memory = new Map();
  const notes = openNotes({ get: (k) => structuredClone(memory.get(k)), update: (k, v) => { memory.set(k, v); } });
  await notes.set('/gone/a', '/one', { pinned: true });
  await notes.set('/gone/b', '/two', { done: true });
  await notes.set(__dirname, '/one', { title: 'here' });
  await notes.prune('/one', []);
  assert.deepEqual(Object.keys(memory.get('agentBoard.taskNotes')), ['/gone/b', __dirname]);
});

test('a row says what is going on', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x']);
  const { task } = await rowFor('x');
  work(task.folder);
  chats.add(task, 'claude', { unread: true, at: Date.now() - 3 * 60 * 60_000 });
  chats.add(task, 'astra', { status: 'working' }, true);
  const item = await rowFor('x');
  assert.equal(item.description, '1 file changed · 1 commit · 3 h · review running');
  assert.deepEqual([item.agentLabel, item.state, item.busy, item.unread], ['Claude', 'working', true, true]);
  await board.run('stop', await rowFor('x'));
  assert.deepEqual(chats.calls, [['stop', 'astra']]);
});

test('the hint of a row has the branch, the last answer and how it stands next to main', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['x']);
  assert.deepEqual((await rowFor('x')).hint, ['Branch: claude/x']);
  write(main, 'late.txt', 'x\n');
  commitAll(main, 'late');
  write(folderOf('x'), 'new/one.txt', '1\n');
  write(folderOf('x'), 'new/two.txt', '2\n');
  chats.add((await rowFor('x')).task, 'claude', { lastText: `All\n  done. ${'z'.repeat(300)}` });
  const { hint } = await rowFor('x');
  assert.equal(hint[1], `Last answer: All done. ${'z'.repeat(190)}…`);
  assert.deepEqual(hint.slice(2), ['1 commit behind main', 'Not committed: 2 files']);
  assert.deepEqual(board.errors, []);
});

/** Writes these files in a task, without committing them. */
const touch = (folder, ...files) => files.forEach((file) => write(folder, file, `${folder}\n`));
const bySharing = async (board) => Object.fromEntries((await board.rows()).map((row) => [row.task.branch, row.also]));

test('a row says which other task changes the same files, and Finish Task says it before the merge', async (t) => {
  const { main, board, rowFor, folderOf } = await withTasks(t, ['x', 'dark-mode', 'third', 'empty']);
  const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => `src/${name}.js`);
  work(folderOf('x'), 'shared.txt');
  touch(folderOf('x'), ...many, 'only-x.txt');
  run(folderOf('x'), 'add', '-A');
  run(folderOf('x'), 'commit', '-qm', 'more');
  touch(folderOf('dark-mode'), ...many, 'only-dark.txt');
  const first = await rowFor('x');
  assert.equal(first.also, 'also in "dark-mode"');
  assert.equal(first.hint.at(-1), 'Also changed in "dark-mode": src/a.js, src/b.js, src/c.js, src/d.js, src/e.js and 2 more');
  assert.equal((await rowFor('third')).also, undefined);

  touch(folderOf('third'), 'shared.txt');
  assert.equal((await board.run('refresh'), await rowFor('x')).also, 'also in 2 other tasks');
  assert.equal((await rowFor('third')).also, 'also in "x"');
  assert.equal((await rowFor('empty')).also, undefined);

  await board.run('finish', await rowFor('x'), undefined);
  const { detail } = board.asked.at(-1);
  assert.match(detail, /^2 commits with 9 changed files go into the branch "main".*Nothing is sent anywhere\.\n\n/);
  assert.deepEqual(detail.split('\n\n').slice(1), [
    'Also changed in "dark-mode": src/a.js, src/b.js, src/c.js, src/d.js, src/e.js and 2 more.',
    'Also changed in "third": shared.txt.',
    'If you merge them all, the later ones may need more care.',
  ]);
  assert.equal(run(main, 'log', '--format=%s', '-1', 'main'), run(main, 'log', '--format=%s', '-1'));
  assert.deepEqual(board.errors, []);
});

test('a file deleted in both tasks is no overlap, one deleted in only one is', async (t) => {
  const { main, board, folderOf } = await withTasks(t, []);
  write(main, 'old.txt', 'old\n');
  commitAll(main, 'old');
  for (const name of ['x', 'y']) await board.run('newTask', { name, agents: ['claude'] });
  fs.rmSync(path.join(folderOf('x'), 'old.txt'));
  fs.rmSync(path.join(folderOf('y'), 'old.txt'));
  assert.deepEqual(await bySharing(board), { 'claude/x': undefined, 'claude/y': undefined });
  write(folderOf('y'), 'old.txt', 'changed\n');
  await board.run('refresh');
  assert.deepEqual(await bySharing(board), { 'claude/x': 'also in "y"', 'claude/y': 'also in "x"' });
});

test('tasks made to compare, or members of one team, do not warn of each other', async (t) => {
  const { board, chats } = await withTasks(t, []);
  const long = 'a-very-long-name-of-a-task-that-is-cut-before-the-ending';
  for (const name of ['login', long]) await board.run('newTask', { name, agents: ['claude', 'astra'] });
  await board.run('newTask', { name: 'try-codex', agents: ['claude'] });
  await board.run('newTask', { name: 'try', agents: ['astra'] });
  const rows = await board.rows();
  assert.equal(rows.length, 6);
  for (const { task } of rows) {
    const compared = /\/(login|a-very)/.test(task.branch) && (task.branch.includes('login') ? 'login.txt' : 'long.txt');
    touch(task.folder, compared || 'mine.txt');
  }
  await board.run('refresh');
  const also = await bySharing(board);
  // Only the two that are not one task twice: the user's own "try-codex" for Claude keeps its ending.
  assert.deepEqual(Object.entries(also).filter(([, value]) => value).sort(),
    [['claude/try-codex', 'also in "try"'], ['codex/try', 'also in "try-codex"']]);
  chats.sameTeam = () => true;
  await board.run('refresh');
  assert.ok(Object.values(await bySharing(board)).every((value) => !value));
});

test('Mark as Unread marks the chat of the task', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x']);
  await board.run('markUnread', await rowFor('x'));
  assert.equal(chats.findChat('claude', (await rowFor('x')).task.folder).summary().unread, true);
  assert.equal((await rowFor('x')).unread, true);
});

test('Finish Task merges after a yes, then removes only after a second yes that names the ignored files', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['x']);
  write(main, '.gitignore', '.env\nnode_modules/\n*.log\n');
  commitAll(main, 'ignore');
  const folder = folderOf('x');
  run(folder, 'merge', '-q', 'main');
  work(folder);
  write(folder, '.env', 'secret');
  write(folder, 'node_modules/dep/index.js', '');
  for (let i = 10; i < 30; i += 1) write(folder, `${i}.log`, '');
  const head = () => run(main, 'rev-parse', 'main');
  const before = head();

  await board.run('finish', await rowFor('x'), undefined);
  assert.equal(head(), before, 'cancelled: nothing merged');
  assert.match(board.asked.at(-1).message, /Merge "x" into "main"\?/);
  assert.match(board.asked.at(-1).detail, /1 commit with 1 changed file/);

  await board.run('finish', await rowFor('x'), 'Merge', 'Keep Them');
  assert.notEqual(head(), before);
  assert.ok(fs.existsSync(folder), 'merged, but kept');
  const question = board.asked.at(-1);
  assert.deepEqual(question.buttons, ['Remove Folder and Branch']);
  assert.deepEqual(question.danger, ['Remove Folder and Branch'], 'it is marked as the one that loses something');
  assert.equal(question.cancel, 'Keep Them');
  assert.match(question.detail, /\.env/);
  assert.match(question.detail, /and 7 more/);
  assert.doesNotMatch(question.detail, /send later/);
  assert.equal(question.detail.split('\n').filter((line) => /\.log$|^\.env$|^node_modules\/$/.test(line)).length, 15);
  assert.equal((await board.items())[0].merged, true);

  chats.calls.length = 0;
  await board.run('removeTask', await rowFor('x'), undefined);
  assert.ok(fs.existsSync(folder));
  assert.deepEqual(chats.calls, [], 'a closed dialog ends no program');
  chats.add((await rowFor('x')).task, 'claude', { later: 1 });
  await board.run('removeTask', await rowFor('x'), 'Remove Folder and Branch');
  assert.match(board.asked.at(-1).detail, /\n1 message set to send later is dropped too\.\n/);
  assert.deepEqual(board.errors, []);
  assert.deepEqual(chats.calls, [['endTask', folder]]);
  assert.equal(fs.existsSync(folder), false);
  assert.equal(run(main, 'branch', '--list', 'claude/x'), '');
  assert.deepEqual(await board.rows(), []);
});

test('an agent at work blocks merge and removal, also when it starts while the dialog is open', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['x']);
  work(folderOf('x'));
  const before = run(main, 'rev-parse', 'main');
  const { task } = await rowFor('x');
  const chat = chats.add(task, 'claude', { status: 'working' });
  for (const name of ['finish', 'removeTask']) {
    await board.run(name, await rowFor('x'), 'Show Agent');
    assert.match(board.asked.at(-1).detail, /still busy/);
  }
  assert.deepEqual(chats.calls, [['show', 'claude', 'claude/x'], ['show', 'claude', 'claude/x']]);

  chat.state.status = 'idle';
  const row = await rowFor('x');
  board.answers = [];
  const real = board.answers;
  real.push('Merge', undefined);
  // The answer is given by a user who took so long that the agent began again.
  real.shift = () => { chat.state.status = 'needs you'; delete real.shift; return real.shift(); };
  await board.onRow('finish', row);
  assert.equal(run(main, 'rev-parse', 'main'), before);

  chat.state.status = 'idle';
  const release = folderLock.reserve('/nowhere', folderOf('x'));
  await board.run('finish', await rowFor('x'), undefined);
  assert.match(board.asked.at(-1).detail, /being changed/);
  release();
  board.terminals.push({ name: 'Claude: project-x', show() {} });
  await board.run('finish', await rowFor('x'), undefined);
  assert.match(board.asked.at(-1).detail, /terminal tab/);
  assert.equal(run(main, 'rev-parse', 'main'), before);
  assert.ok(fs.existsSync(folderOf('x')));
  assert.deepEqual(board.errors, []);
});

test('each reason not to merge gets its own sentence, and uncommitted work is asked for, not sent', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['x']);
  const folder = folderOf('x');
  const refused = async (pattern, ...answers) => {
    await board.run('finish', await rowFor('x'), ...(answers.length ? answers : [undefined]));
    assert.match(board.asked.at(-1).detail, pattern);
    return board.asked.at(-1);
  };
  await refused(/already in "main"/);
  write(folder, 'a.txt', 'task\n');
  assert.deepEqual((await refused(/not committed/)).buttons, ['Ask the Agent to Commit']);
  assert.deepEqual(chats.calls, []);
  await refused(/not committed/, 'Ask the Agent to Commit');
  assert.deepEqual(chats.calls.map(([name]) => name), ['showChat', 'insert']);
  assert.match(chats.calls[1][1], /^Commit your work/);

  commitAll(folder, 'task');
  write(main, 'a.txt', 'main\n');
  await refused(/main folder has changes/);
  commitAll(main, 'main');
  await refused(/same lines/);
  run(main, 'switch', '-q', '-c', 'other');
  await refused(/not on that branch now/);
  assert.equal(run(folder, 'log', '-1', '--format=%s'), 'task');
  assert.deepEqual(board.errors, []);
});

test('New Task with Both makes one task for each agent; a failing second keeps the first', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  await board.run('newTask', undefined, 'Fix it', 'Claude and Codex', 'go');
  assert.deepEqual(board.terminals.map((x) => x.name), ['Claude: project-fix-it-claude', 'Codex: project-fix-it-codex']);
  assert.deepEqual(board.errors, []);

  const real = gitLib.createTask;
  t.after(() => { gitLib.createTask = real; });
  gitLib.createTask = (where, agent, name) => (agent === 'astra' ? Promise.reject(new Error('disk full')) : real(where, agent, name));
  await board.run('newTask', undefined, 'again', 'Claude and Codex', 'go');
  assert.match(board.errors[0], /^Only the Claude task was created\. The Codex task could not be: disk full/);
  assert.equal(board.terminals.length, 3);
  assert.match(run(main, 'branch', '--list', 'claude/again-claude'), /again-claude/);
});

test('the start page makes a task from the first words, and both side by side', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { openIn: 'sideBar' } });
  const data = { text: 'Fix the login page, it is broken badly', agents: ['claude', 'astra'], options: { model: 'm', mode: 'plan' }, images: [] };
  await board.chats.handlers.onAction('newTask', undefined, data);
  await board.chats.handlers.onAction('newTask', undefined, { ...data, agents: ['claude'] });
  await board.chats.handlers.onAction('newTask', undefined, { ...data, agents: ['claude'] });
  const started = board.chats.calls.filter(([name]) => name === 'startChat');
  assert.deepEqual(started.map((c) => c[2]), [
    'claude/fix-the-login-page-it-claude', 'codex/fix-the-login-page-it-codex',
    'claude/fix-the-login-page-it', 'claude/fix-the-login-page-it-2',
  ]);
  assert.deepEqual(started[0][3], { text: data.text, options: { mode: 'plan' }, images: [] });
  assert.deepEqual(started[2][3].options, data.options);
  // Both at once: the panel shows the first of the two, and no tab is opened.
  const shown = () => board.chats.calls.filter(([name]) => name === 'showChat' || name === 'sideBySide');
  assert.deepEqual(shown(), [['showChat', 'claude', 'claude/fix-the-login-page-it-claude']]);
  assert.deepEqual(board.panels, []);
  board.settings.openIn = 'tab';
  await board.chats.handlers.onAction('newTask', undefined, { ...data, text: 'in tabs' });
  assert.deepEqual(shown().at(-1), ['sideBySide', ['claude claude/in-tabs-claude', 'astra codex/in-tabs-codex']]);

  write(main, 'dirty.txt', 'x');
  board.answers = [undefined];
  assert.equal(await board.chats.handlers.onAction('newTask', undefined, { ...data, text: 'other', agents: ['claude'] }), false);
  assert.deepEqual(board.errors, []);
  assert.equal(run(main, 'branch', '--list', 'claude/other'), '');
});

test('commands from the palette ask which task, and ignore what is not a row', async (t) => {
  const { board, folderOf } = await withTasks(t, ['x', 'y']);
  await board.run('openTerminal', undefined, 'y');
  assert.equal(board.terminals.at(-1).options.cwd, folderOf('y'));
  await board.run('finish', undefined, undefined);
  await board.run('removeTask', undefined, undefined);
  await board.run('compare', undefined, undefined);
  assert.equal(board.asked.at(-1).title, 'Compare which task?');
  await board.run('rename', { group: 'idle' });
  await board.run('openFolder', undefined);
  assert.deepEqual(board.errors, []);
  assert.deepEqual(manifest.contributes.menus.commandPalette.find((m) => m.command === 'agentBoard.rename').when, 'false');
});

test('Compare Tasks shows the files that differ, and Open Folder opens a new window', async (t) => {
  const { board, rowFor, folderOf } = await withTasks(t, ['x', 'y']);
  await board.run('compare', await rowFor('x'), 'y');
  assert.match(board.infos.at(-1), /no files that differ/);
  write(folderOf('y'), 'new.txt', 'y\n');
  await board.run('compare', await rowFor('x'), 'y');
  const view = shownChanges(board);
  assert.deepEqual([view.title, view.files.map((f) => `${f.status} ${f.path}`)], ['Compare: x and y', ['A new.txt']]);
  assert.equal(String(await view.after(view.files[0])), 'y\n');
  assert.deepEqual(board.diffs, []);
  await view.openInEditor();
  const [title, resources] = board.diffs.at(-1);
  assert.equal(title, 'Compare: x and y');
  assert.deepEqual(resources.map(([, a, b]) => [a?.path, b?.path]), [[undefined, path.join(folderOf('y'), 'new.txt')]]);
  await board.run('openFolder', await rowFor('x'));
  const [, uri, options] = board.executed.find(([id]) => id === 'vscode.openFolder');
  assert.deepEqual([uri.path, options], [folderOf('x'), { forceNewWindow: true }]);
  assert.deepEqual(board.errors, []);
});

test('Side by Side and Next Question go to the chats', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x', 'y']);
  await board.run('sideBySide', undefined, ['x', 'y']);
  assert.deepEqual(chats.calls.pop(), ['sideBySide', ['claude claude/x', 'claude claude/y']]);
  await board.run('nextQuestion');
  assert.match(board.infos.at(-1), /No agent is waiting/);
  for (const name of ['x', 'y']) chats.add((await rowFor(name)).task, 'claude', { status: 'needs you' });
  for (let i = 0; i < 3; i += 1) await board.run('nextQuestion');
  assert.deepEqual(chats.calls.map((c) => c[2]), ['claude/x', 'claude/y', 'claude/x']);
});

test('Add to Chat puts a selection or the chosen files in the message box', async (t) => {
  const { board, chats, folderOf } = await withTasks(t, ['x']);
  const file = path.join(folderOf('x'), 'a.txt');
  const uri = { scheme: 'file', fsPath: file };
  board.window.activeTextEditor = {
    document: { uri, getText: () => 'one\n```\n' },
    selection: { isEmpty: false, start: { line: 0 }, end: { line: 2, character: 0 } },
  };
  await board.run('addToChat', undefined);
  assert.equal(chats.calls.pop()[1], '@a.txt lines 1-2:\n````\none\n```\n````\n');
  await board.commands['agentBoard.addToChat'](uri, [uri, { scheme: 'file', fsPath: '/elsewhere/b' }]);
  assert.equal(chats.calls.pop()[1], '@a.txt @/elsewhere/b ');
  chats.insert = async () => false;
  await board.run('addToChat', uri);
  assert.match(board.infos.at(-1), /Open a chat first/);
});

test('the status bar and Plan Usage show every window of each plan', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main);
  assert.equal(board.status.visible, false);
  board.chats.known.claude = { windows: [{ label: '5 hours', usedPercent: 20 }, { label: '7 days', usedPercent: 61.4, resetsAt: 0 }], at: Date.now() };
  board.chats.handlers.onLimits();
  assert.equal(board.status.text, 'Claude 5h 20% 7d 61% · Codex —');
  assert.equal(board.status.visible, true);
  await board.run('usage', undefined, undefined);
  assert.deepEqual(board.chats.calls, [['refreshLimits']]);
  const { message, detail, buttons } = board.asked.at(-1);
  assert.deepEqual([message, buttons], ['Plan usage', []]);
  assert.match(detail, /^Claude · 5 hours: 20%, read at [^\n]+\nClaude · 7 days: 61%, read at [^\n]+\nCodex: not known$/);
});

test('one message when a chat nobody looks at is done, none for a visible one', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x']);
  const chat = chats.add((await rowFor('x')).task, 'claude');
  const turn = async (about) => {
    chats.change(chat, { status: 'working' });
    chats.change(chat, { status: 'idle', ...about });
    chats.change(chat, {});
    await settled();
  };
  await turn({ unread: false });
  assert.deepEqual(board.infos, []);
  board.press = 'Open';
  await turn({ unread: true });
  assert.deepEqual(board.infos, ['Claude finished in "x".']);
  assert.deepEqual(chats.calls, [['show', 'claude', 'claude/x']]);
  await turn({ unread: true, failed: true });
  assert.equal(board.infos.at(-1), 'Claude stopped with a problem in "x".');
  board.settings.notifyWhenDone = false;
  await turn({ unread: true });
  assert.equal(board.infos.length, 2);
});

test('the real chats fit the list', async (t) => {
  const { main } = makeRepo(t);
  const board = standIn.start(main, { settings: { openIn: 'terminal' } });
  await board.run('newTask', undefined, 'x', 'Claude', '');
  assert.equal((await board.items())[0].label, 'x');
  const chat = require('../lib/chat');
  for (const name of ['showStart', 'openSideBySide', 'insert', 'endTask', 'limits', 'refreshLimits', 'startChat', 'sameTeam']) {
    assert.equal(typeof chat[name], 'function', name);
  }
  assert.deepEqual(board.errors, []);
  await board.deactivate();
});

test('New Task in chat mode opens the start page; with data it makes the task at once, under its name', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { openIn: 'sideBar' } });
  await board.run('newTask');
  await board.chats.handlers.onAction('newTask');
  assert.deepEqual(board.chats.calls, [['showStart'], ['showStart']]);
  assert.equal(run(main, 'branch', '--list', 'claude/*'), '');
  assert.equal(await board.run('newTask', { name: 'My name', agents: ['astra'], text: 'do it' }), true);
  assert.equal(board.chats.calls.at(-1)[2], 'codex/my-name');
  await board.run('newTask', { name: 'My name', agents: ['astra'] });
  assert.match(board.errors[0], /already exists/);
  await assert.rejects(board.chats.handlers.onAction('newTask', undefined, { name: '!!!', agents: ['claude'] }), /at least one letter/);
});

test('with several agents each gets its own model, and one for another agent is ignored', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { openIn: 'sideBar' } });
  const make = (data) => board.chats.handlers.onAction('newTask', undefined, { text: 'go', ...data });
  const options = () => board.chats.calls.filter(([name]) => name === 'startChat').map((call) => [call[1], call[3].options]);
  await make({ name: 'a', agents: ['claude', 'astra'], options: { mode: 'plan', model: 'shared' }, models: { claude: 'x', astra: 'y', gemini: '--z' } });
  assert.deepEqual(options(), [['claude', { mode: 'plan', model: 'x' }], ['astra', { mode: 'plan', model: 'y' }]]);
  board.chats.calls.length = 0;
  await make({ name: 'b', agents: ['claude', 'astra'], models: { astra: 'y' } });
  assert.deepEqual(options(), [['claude', { mode: undefined }], ['astra', { mode: undefined, model: 'y' }]]);
  await assert.rejects(make({ name: 'c', agents: ['claude', 'astra'], models: { astra: '--yolo' } }), /Codex cannot use the model "--yolo"/);
  assert.equal(run(main, 'branch', '--list', '*/c-*'), '');
});

test('everything is checked before a folder is made', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { openIn: 'sideBar', codexPath: 'no-such-program' } });
  const make = (data) => board.chats.handlers.onAction('newTask', undefined, { text: 'go', ...data });
  await assert.rejects(make({ agents: ['claude', 'astra'] }), /no-such-program/);
  board.settings.codexPath = undefined;
  await assert.rejects(make({ agents: ['claude', 'astra'], options: { mode: 'edits' } }), /Codex cannot use the mode "edits"/);
  await assert.rejects(make({ agents: ['claude'], options: { effort: 'enormous' } }), /effort/);
  await assert.rejects(make({ agents: ['claude'], images: [{ name: 'x.png', mime: 'image/png', data: 'bm90IGFuIGltYWdl' }] }));
  assert.equal(run(main, 'branch', '--list', '*/*'), '');
});

test('pressing Enter twice makes one task', async (t) => {
  const { main } = makeRepo(t);
  const board = start(main, { settings: { openIn: 'sideBar' } });
  const data = { text: 'fix the bug', agents: ['claude'] };
  const make = () => board.chats.handlers.onAction('newTask', undefined, data);
  assert.deepEqual(await Promise.all([make(), make()]), [true, undefined]);
  assert.equal(run(main, 'worktree', 'list').split('\n').length, 2);
});

test('nothing can start in a folder while it is merged or removed', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['x']);
  work(folderOf('x'));
  const seen = [];
  for (const name of ['merge', 'removeTask']) {
    const real = gitLib[name];
    t.after(() => { gitLib[name] = real; });
    gitLib[name] = (...args) => {
      seen.push([name, folderLock.isReserved(folderOf('x'))]);
      return real(...args);
    };
  }
  await board.run('finish', await rowFor('x'), 'Merge', 'Remove Folder and Branch');
  assert.deepEqual(board.errors, []);
  assert.deepEqual(seen, [['merge', true], ['removeTask', true]]);
  assert.equal(folderLock.isReserved(folderOf('x')), false, 'given free afterwards');
});

test('a terminal starts no agent where another window works, and holds the lock itself', async (t) => {
  const { root, main } = makeRepo(t);
  const storage = path.join(root, 'storage');
  const locks = () => (fs.existsSync(path.join(storage, 'chats')) ? fs.readdirSync(path.join(storage, 'chats')) : []);
  let board = start(main, { storage });
  await board.run('newTask', undefined, 'x', 'Claude', '');
  assert.equal(locks().length, 1);
  const terminal = board.terminals.pop();
  terminal.exitStatus = { code: 0 };
  board.closed(terminal);
  assert.deepEqual(locks(), []);

  const [row] = await board.rows();
  const kept = { name: 'Claude: project-x', show() {} }; // As VS Code brings it back after a reload.
  const review = { name: 'Claude review: project-x', show() {} };
  board = start(main, { storage });
  board.terminals.push(kept, review);
  await board.rows();
  assert.equal(locks().length, 2, 'work and review are held apart');
  board.deactivate();
  assert.deepEqual(locks(), []);

  board = start(main, { storage });
  folderLock.take(path.join(storage, 'chats'), { folder: row.task.folder, isReview: false });
  const other = spawn('sleep', ['20']);
  t.after(() => other.kill());
  fs.writeFileSync(path.join(storage, 'chats', locks()[0]), String(other.pid));
  await board.run('openAgent', row, 'Continue last conversation');
  assert.match(board.errors[0], /Another VS Code window/);
  assert.equal(board.terminals.length, 0);
});

test('a rename redraws the chat titles', async (t) => {
  const { board, chats, rowFor } = await withTasks(t, ['x']);
  await board.run('rename', await rowFor('x'), 'Other');
  assert.deepEqual(chats.calls, [['redrawTitles']]);
  assert.equal(chats.handlers.titleOf((await rowFor('x')).task), 'Other');
});

test('removing a task closes only the plain terminals that are known to be idle', async (t) => {
  const { board, rowFor } = await withTasks(t, ['x']);
  for (let i = 0; i < 4; i += 1) await board.run('openTerminal', await rowFor('x'));
  const [fresh, typedIn, atPrompt, busy] = board.terminals;
  typedIn.state.isInteractedWith = true;
  Object.assign(atPrompt, { shellIntegration: {}, state: { isInteractedWith: true } });
  Object.assign(busy, { shellIntegration: {} });
  board.shellStarted(busy);
  await board.run('removeTask', await rowFor('x'), 'Remove Folder and Branch');
  assert.deepEqual(board.errors, []);
  assert.deepEqual([fresh, typedIn, atPrompt, busy].map((x) => Boolean(x.disposed)), [true, false, true, false]);
});

test('the keys are ones VS Code does not use', () => {
  // Checked against the defaults of the installed VS Code, on all three systems.
  assert.deepEqual(manifest.contributes.keybindings.map((k) => k.key), ['alt+shift+k', 'alt+shift+n', 'alt+shift+q', 'alt+shift+j', 'alt+shift+u']);
});

test('there is one view, and its page may run what is not about a task', async (t) => {
  assert.deepEqual(manifest.contributes.viewsContainers, { activitybar: [manifest.contributes.viewsContainers.activitybar[0]] });
  assert.deepEqual(Object.values(manifest.contributes.views).flat().map((view) => view.id), ['agentBoard.chat']);
  const { board, chats } = await withTasks(t, ['x']);
  await chats.handlers.runOnTask('connect');
  await chats.handlers.runOnTask('toggleGroups');
  assert.deepEqual(chats.calls, [['openConnect']]);
  assert.equal(board.settings.groupTasks, false);
  const before = chats.redraws;
  chats.handlers.onShown();
  await settled();
  assert.equal(chats.redraws, before + 1, 'a view that is shown gets the list anew');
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
  for (const command of manifest.contributes.commands) assert.match(command.icon, /^\$\(.+\)$/, command.command);
});

test('cleaning up removes only what was ticked and confirmed, and only what the removal allows', async (t) => {
  const { main, board, chats, rowFor, folderOf } = await withTasks(t, ['done', 'other', 'dirty', 'ahead', 'busy', 'kept']);
  write(folderOf('dirty'), 'x.txt', 'x\n');
  work(folderOf('ahead'));
  chats.add((await rowFor('busy')).task, 'claude', { status: 'working' });
  write(folderOf('done'), '.gitignore', '.env\n');
  commitAll(folderOf('done'), 'ignore');
  run(main, 'merge', '-q', 'claude/done');
  write(folderOf('done'), '.env', 'secret\n');
  const { task } = await rowFor('other');
  chats.add(task, 'claude', { later: 2 });
  chats.add(task, 'astra', { later: 1 }, true);

  await board.run('cleanUp', undefined, undefined);
  const list = board.asked.at(-1);
  assert.deepEqual([...list.labels].sort(), ['done', 'kept', 'other']);
  assert.ok(fs.existsSync(folderOf('done')), 'closed: nothing happens');

  await board.run('cleanUp', undefined, ['done', 'other'], undefined);
  const question = board.asked.at(-1);
  assert.deepEqual(question.danger, ['Remove Folders and Branches']);
  assert.equal(question.cancel, 'Keep Them');
  for (const part of [folderOf('done'), folderOf('other'), 'claude/done', 'claude/other', '.env']) assert.ok(question.detail.includes(part), part);
  assert.ok(!question.detail.includes(folderOf('kept')));
  assert.ok(question.detail.includes('claude/other\n3 messages set to send later are dropped too.\n'));
  assert.equal(question.detail.match(/send later/g).length, 1);
  assert.ok(fs.existsSync(folderOf('done')) && fs.existsSync(folderOf('other')));
  assert.equal(chats.calls.filter(([name]) => name === 'endTask').length, 0);

  // One changes while the question is open: it stays and is named, the other goes.
  const dialogs = require('../lib/dialogs');
  const ask = dialogs.confirm;
  dialogs.confirm = async (...args) => {
    const chosen = await ask(...args);
    write(folderOf('done'), 'late.txt', 'late\n');
    return chosen;
  };
  await board.run('cleanUp', undefined, ['done', 'other'], 'Remove Folders and Branches');
  dialogs.confirm = ask;
  assert.equal(fs.existsSync(folderOf('other')), false);
  assert.equal(run(main, 'branch', '--list', 'claude/other'), '');
  assert.ok(fs.existsSync(folderOf('done')) && fs.existsSync(path.join(folderOf('done'), '.env')));
  assert.equal(board.errors.length, 1);
  assert.match(board.errors[0], /^"done" was not removed\. .*not committed/);
  for (const name of ['dirty', 'ahead', 'busy', 'kept']) assert.ok(fs.existsSync(folderOf(name)), name);
  assert.equal(folderLock.isReserved(folderOf('done')), false);
});

test('removing a task forgets its "Reviewed" ticks, also when it is cleaned up', async (t) => {
  const memory = new Map();
  const { board, rowFor, folderOf } = await withTasks(t, ['x', 'y', 'kept'], { memory });
  const marks = Object.fromEntries(['x', 'y', 'kept'].map((name) => [folderOf(name), [['a.txt', 'seen']]]));
  memory.set('agentBoard.reviewed', marks);
  const left = () => Object.keys(memory.get('agentBoard.reviewed'));

  await board.run('removeTask', await rowFor('x'), 'Remove Folder and Branch');
  assert.deepEqual(left(), [folderOf('y'), folderOf('kept')]);
  await board.run('cleanUp', undefined, ['y'], 'Remove Folder and Branch');
  assert.deepEqual(left(), [folderOf('kept')]);
  assert.deepEqual(board.errors, []);
});

test('cleaning up says how many stay and why when nothing can be removed', async (t) => {
  const { board, chats, rowFor, folderOf } = await withTasks(t, ['dirty', 'ahead', 'busy']);
  write(folderOf('dirty'), 'x.txt', 'x\n');
  work(folderOf('ahead'));
  chats.add((await rowFor('busy')).task, 'claude', { status: 'working' });
  await board.run('cleanUp', undefined, undefined);
  assert.deepEqual(board.errors, []);
  const said = board.asked.at(-1);
  assert.equal(said.message, 'No task can be removed now.');
  assert.match(said.detail, /^3 tasks cannot be removed now: /);
  for (const part of ['1 with changes not committed', '1 not merged yet', '1 with an agent or command at work']) assert.ok(said.detail.includes(part), said.detail);
});

test('next and previous task open the neighbours in the list, and go round', async (t) => {
  const { board, chats } = await withTasks(t, ['a', 'b', 'c']);
  const names = (await board.items()).map((item) => item.label);
  const opened = async (command) => {
    chats.calls.length = 0;
    await board.run(command);
    assert.deepEqual(board.errors, []);
    const [, , branch] = chats.calls.find(([name]) => name === 'showChat' || name === 'show');
    chats.current = path.join(path.dirname(chats.current || (await board.rows())[0].task.folder), `project-${branch.slice('claude/'.length)}`);
    return branch.slice('claude/'.length);
  };
  const order = [];
  for (let i = 0; i < 4; i += 1) order.push(await opened('nextTask'));
  assert.deepEqual([...order.slice(0, 3)].sort(), [...names].sort());
  assert.equal(order[3], order[0]);
  assert.equal(await opened('previousTask'), order[2]);
  chats.current = undefined;
  assert.equal(await opened('previousTask'), order[2], 'from nowhere, the last one');
});
