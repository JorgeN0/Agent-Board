'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const lib = require('../lib/git');
const { run, makeRepo, write, commitAll } = require('./helpers');
const { agentFor } = require('../lib/agents');

const mainOf = async (folder) => (await lib.listTasks(folder)).main;

test('a new repo has a main folder and no tasks', async (t) => {
  const { main } = makeRepo(t);
  const project = await lib.listTasks(main);
  assert.equal(project.main.path, main);
  assert.equal(project.main.branch, 'main');
  assert.deepEqual(project.tasks, []);
});

test('creates a task beside the main folder and remembers its agent and base', async (t) => {
  const { root, main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'astra', 'Coordinator limits!');
  assert.deepEqual(task, {
    folder: path.join(root, 'project-coordinator-limits'),
    branch: 'codex/coordinator-limits',
    agent: 'astra',
    base: 'main',
  });
  assert.equal(run(task.folder, 'branch', '--show-current'), 'codex/coordinator-limits');
  assert.equal(run(main, 'config', '--local', 'branch.codex/coordinator-limits.agentBoardAgent'), 'astra');
  assert.equal(run(main, 'config', '--local', 'branch.codex/coordinator-limits.agentBoardBase'), 'main');
  // The same task is seen from the main folder and from inside the task folder.
  assert.deepEqual((await lib.listTasks(main)).tasks, [task]);
  assert.deepEqual((await lib.listTasks(task.folder)).tasks, [task]);
});

test('a new task starts from the main folder\'s current branch and is not set up to push', async (t) => {
  const { main } = makeRepo(t);
  run(main, 'config', 'branch.autoSetupMerge', 'always');
  run(main, 'switch', '-q', '-c', 'develop');
  write(main, 'dev.txt', 'x');
  commitAll(main, 'dev');
  const task = await lib.createTask(await mainOf(main), 'claude', 'x');
  assert.equal(task.base, 'develop');
  assert.ok(fs.existsSync(path.join(task.folder, 'dev.txt')));
  assert.throws(() => run(main, 'config', 'branch.claude/x.merge'));
});

test('Git forgets the stored agent when the branch is deleted by hand', async (t) => {
  const { main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'claude', 'gone');
  run(main, 'worktree', 'remove', task.folder);
  run(main, 'branch', '-q', '-D', task.branch);
  assert.throws(() => run(main, 'config', '--local', `branch.${task.branch}.agentBoardAgent`));
});

test('a name that is already taken is refused and nothing is changed', async (t) => {
  const { root, main } = makeRepo(t);
  const project = await mainOf(main);
  await lib.createTask(project, 'claude', 'fix login');
  await assert.rejects(lib.createTask(project, 'claude', 'Fix Login'), /branch "claude\/fix-login" already exists/);
  // The other agent would get its own branch, but the same folder.
  await assert.rejects(lib.createTask(project, 'astra', 'fix login'), /folder .* already exists/);
  fs.mkdirSync(path.join(root, 'project-other'));
  await assert.rejects(lib.createTask(project, 'claude', 'other'), /folder .* already exists/);
  assert.equal((await lib.listTasks(main)).tasks.length, 1);
  assert.equal(run(main, 'branch', '--list', 'codex/*', 'claude/other'), '');
});

test('explains why a task cannot be created', async (t) => {
  const { root, main } = makeRepo(t);
  await assert.rejects(lib.createTask(await mainOf(main), 'claude', '!!!'), /at least one letter/);
  run(main, 'switch', '-q', '--detach');
  await assert.rejects(lib.createTask(await mainOf(main), 'claude', 'x'), /not on a branch/);
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  run(empty, 'init', '-q', '-b', 'main');
  await assert.rejects(lib.createTask(await mainOf(empty), 'claude', 'x'), /no commits yet/);
});

test('lists worktrees made by hand; skips detached and missing ones', async (t) => {
  const { root, main } = makeRepo(t);
  run(main, 'worktree', 'add', '-q', '-b', 'my-branch', path.join(root, 'by hand'));
  run(main, 'worktree', 'add', '-q', '--detach', path.join(root, 'detached'));
  run(main, 'worktree', 'add', '-q', '-b', 'missing', path.join(root, 'missing'));
  fs.rmSync(path.join(root, 'missing'), { recursive: true });
  assert.deepEqual((await lib.listTasks(main)).tasks, [{ folder: path.join(root, 'by hand'), branch: 'my-branch' }]);
});

test('reads bare, locked and unusual worktree entries', () => {
  const output = 'worktree /r.git\0bare\0\0worktree /a b\0HEAD 1\0branch refs/heads/x/y\0locked why not\0\0';
  assert.deepEqual(lib.parseWorktrees(output).map(({ path: p, branch, bare }) => ({ p, branch, bare })), [
    { p: '/r.git', branch: null, bare: true },
    { p: '/a b', branch: 'x/y', bare: false },
  ]);
});

test('counts committed, uncommitted, staged, untracked and deleted files', async (t) => {
  const { main } = makeRepo(t, {
    'commit me.txt': '1\n', 'edit me.txt': '1\n', 'stage me.txt': '1\n', 'delete me.txt': '1\n',
    'delete and commit.txt': '1\n', 'same.txt': '1\n', '.gitignore': 'ignored/\n',
  });
  const task = await lib.createTask(await mainOf(main), 'claude', 'changes');
  assert.deepEqual((await lib.listChanges(task, await mainOf(main))).files, []);

  write(task.folder, 'commit me.txt', '2\n');
  write(task.folder, 'new and committed.txt', '1\n');
  fs.rmSync(path.join(task.folder, 'delete and commit.txt'));
  commitAll(task.folder, 'work');
  write(task.folder, 'edit me.txt', '2\n');
  write(task.folder, 'stage me.txt', '2\n');
  run(task.folder, 'add', 'stage me.txt');
  fs.rmSync(path.join(task.folder, 'delete me.txt'));
  write(task.folder, 'folder with space/untracked é\n"x".txt', '1\n');
  write(task.folder, 'ignored/no.txt', '1\n');

  // Work on the base branch after the task started must not be counted.
  write(main, 'same.txt', 'changed on main\n');
  commitAll(main, 'main moves on');

  const { commit, files } = await lib.listChanges(task, await mainOf(main));
  assert.deepEqual(Object.fromEntries(files.map((f) => [f.path, f.status])), {
    'commit me.txt': 'M',
    'delete and commit.txt': 'D',
    'delete me.txt': 'D',
    'edit me.txt': 'M',
    'folder with space/untracked é\n"x".txt': 'A',
    'new and committed.txt': 'A',
    'stage me.txt': 'M',
  });
  for (const file of ['commit me.txt', 'delete me.txt']) {
    assert.equal(String(await lib.readOriginal(task.folder, { commit, file })), '1\n');
    assert.equal(await lib.originalSize(task.folder, { commit, file }), 2);
  }
  await assert.rejects(lib.readOriginal(task.folder, { commit: '--output=x', file: 'a' }), /Not a commit id/);
});

test('a renamed file counts as one deleted and one added', async (t) => {
  const { main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'claude', 'rename');
  run(task.folder, 'config', 'diff.renames', 'true');
  run(task.folder, 'mv', 'a.txt', 'b.txt');
  const { files } = await lib.listChanges(task, await mainOf(main));
  assert.deepEqual(files, [{ path: 'a.txt', status: 'D' }, { path: 'b.txt', status: 'A' }]);
});

test('a file removed from Git but kept on disk is counted once', async (t) => {
  const { main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'claude', 'untrack');
  run(task.folder, 'rm', '-q', '--cached', 'a.txt');
  const { files } = await lib.listChanges(task, await mainOf(main));
  assert.deepEqual(files, [{ path: 'a.txt', status: 'M' }]);
});

test('says so when the base branch is gone', async (t) => {
  const { main } = makeRepo(t);
  run(main, 'switch', '-q', '-c', 'temp');
  const task = await lib.createTask(await mainOf(main), 'claude', 'x');
  run(main, 'switch', '-q', 'main');
  run(main, 'branch', '-q', '-D', 'temp');
  await assert.rejects(lib.listChanges(task, await mainOf(main)), /"temp"\) no longer exists/);
});

test('notices uncommitted work in the main folder', async (t) => {
  const { main } = makeRepo(t);
  assert.equal(await lib.hasUncommitted(main), false);
  write(main, 'new.txt', 'x');
  assert.equal(await lib.hasUncommitted(main), true);
  run(main, 'config', 'status.showUntrackedFiles', 'no');
  assert.equal(await lib.hasUncommitted(main), true);
});

test('reading a task never writes to its index, so it cannot block an agent\'s commit', async (t) => {
  const { main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'claude', 'busy');
  // Same content, new date: Git would normally lock and rewrite the index when it notices this.
  fs.utimesSync(path.join(task.folder, 'a.txt'), new Date(2001, 1, 1), new Date(2001, 1, 1));
  const index = path.join(run(task.folder, 'rev-parse', '--absolute-git-dir'), 'index');
  const before = fs.readFileSync(index);
  assert.deepEqual((await lib.listChanges(task, await mainOf(main))).files, []);
  assert.equal(await lib.hasUncommitted(task.folder), false);
  assert.ok(before.equals(fs.readFileSync(index)));
});

test('notices an edit made in the same instant as the index was written', async (t) => {
  const { main } = makeRepo(t);
  const task = await lib.createTask(await mainOf(main), 'claude', 'instant');
  const file = path.join(task.folder, 'a.txt');
  const index = path.join(run(task.folder, 'rev-parse', '--absolute-git-dir'), 'index');
  const instant = new Date(2020, 1, 1);
  run(main, 'config', 'core.trustctime', 'false'); // A test cannot set a file's ctime.
  fs.utimesSync(file, instant, instant);
  run(task.folder, 'update-index', '--refresh');
  fs.utimesSync(index, instant, instant);
  fs.writeFileSync(file, 'two\n'); // Same size as "one\n".
  fs.utimesSync(file, instant, instant);
  assert.deepEqual((await lib.listChanges(task, await mainOf(main))).files, [{ path: 'a.txt', status: 'M' }]);
});

test('a new Codex task gets a codex branch, and an old astra branch is still Codex\'s', async (t) => {
  const { root, main } = makeRepo(t);
  run(main, 'worktree', 'add', '-q', '-b', 'astra/old', path.join(root, 'project-old'));
  await lib.createTask(await mainOf(main), 'astra', 'new');
  const { tasks } = await lib.listTasks(main);
  assert.deepEqual(tasks.map((task) => [task.branch, agentFor(task)]).sort(), [['astra/old', 'astra'], ['codex/new', 'astra']]);
});

test('refuses places that only look free, before creating anything', async (t) => {
  const { root, main } = makeRepo(t);
  const project = await mainOf(main);
  fs.symlinkSync('/nowhere/at/all', path.join(root, 'project-link'));
  await assert.rejects(lib.createTask(project, 'claude', 'link'), /already exists/);
  run(main, 'worktree', 'add', '-q', '-b', 'old', path.join(root, 'project-old'));
  fs.rmSync(path.join(root, 'project-old'), { recursive: true });
  await assert.rejects(lib.createTask(project, 'claude', 'old'), /still remembers a deleted task/);
  run(main, 'branch', 'codex');
  await assert.rejects(lib.createTask(project, 'astra', 'x'), /A branch called "codex" exists/);
  assert.equal(run(main, 'branch', '--list', 'claude/*', 'codex/*'), '');
});

test('refuses a submodule and a project whose Git data is elsewhere', async (t) => {
  const { root, main } = makeRepo(t);
  const parent = path.join(root, 'parent');
  run(root, 'init', '-q', '-b', 'main', parent);
  run(parent, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', main, 'sub');
  run(root, 'clone', '-q', '--separate-git-dir', path.join(root, 'data.git'), main, path.join(root, 'split'));
  for (const folder of [path.join(parent, 'sub'), path.join(root, 'split')]) {
    await assert.rejects(lib.createTask(await mainOf(folder), 'claude', 'x'), /is a submodule, or keeps its Git data/);
    assert.equal(run(folder, 'branch', '--list', 'claude/*'), '');
  }
});

test('explains names that are too long and folders that cannot be written to', async (t) => {
  const { root, main } = makeRepo(t);
  const long = path.join(root, 'p'.repeat(230));
  fs.renameSync(main, long);
  await assert.rejects(lib.createTask(await mainOf(long), 'claude', 'a'.repeat(50)), /name that is too long/);
  if (process.getuid() === 0) return; // Nothing is read-only for root.
  fs.chmodSync(root, 0o555);
  try {
    await assert.rejects(lib.createTask(await mainOf(long), 'claude', 'x'), /not allowed to create folders/);
  } finally {
    fs.chmodSync(root, 0o755);
  }
  assert.equal(run(long, 'branch', '--list', 'claude/*'), '');
});

test('two windows using the same name at once: one task, and no talk of leftovers', async (t) => {
  const { main } = makeRepo(t);
  const project = await mainOf(main);
  const results = await Promise.allSettled([1, 2, 3].map(() => lib.createTask(project, 'claude', 'same')));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const { reason } of results.filter((r) => r.status === 'rejected')) {
    assert.doesNotMatch(reason.message, /partly created/);
  }
  assert.equal((await lib.listTasks(main)).tasks.length, 1);
});

test('counts submodules and unreadable names, and marks them as having no diff', async (t) => {
  const { root, main } = makeRepo(t);
  const other = path.join(root, 'other');
  run(root, 'clone', '-q', main, other);
  run(main, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other, 'sub');
  commitAll(main, 'submodule');
  const task = await lib.createTask(await mainOf(main), 'claude', 'x');
  run(task.folder, 'update-index', '--cacheinfo', `160000,${'1'.repeat(40)},sub`);
  if (process.platform === 'linux') {
    fs.writeFileSync(Buffer.concat([Buffer.from(`${task.folder}/bad-`), Buffer.from([0xff])]), 'x');
  }
  write(task.folder, 'good.txt', 'x');
  const { files } = await lib.listChanges(task, await mainOf(main));
  assert.deepEqual(files.filter((f) => !f.noDiff), [{ path: 'good.txt', status: 'A' }]);
  assert.equal(files.filter((f) => f.noDiff).length, process.platform === 'linux' ? 2 : 1);
});

test('says what is left behind when creating a task fails half-way', async (t) => {
  const { main } = makeRepo(t);
  const hook = path.join(main, '.git/hooks/post-checkout');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho hook says no >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(lib.createTask(await mainOf(main), 'claude', 'x'), (error) => {
    assert.match(error.message, /^hook says no/);
    assert.match(error.message, /partly created.*the branch "claude\/x" and the folder ".*project-x"/);
    return true;
  });
  assert.equal((await lib.listTasks(main)).tasks.length, 1); // Still usable from the list.
});

test('refuses every Git command that could push, merge, delete or undo work', async (t) => {
  const { main } = makeRepo(t);
  for (const args of [
    ['push'], ['merge', 'x'], ['pull'], ['rebase'], ['reset', '--hard'], ['clean', '-fd'], ['checkout', '.'],
    ['branch', '-D', 'x'], ['worktree', 'remove', 'x'], ['worktree', 'prune'], ['stash'], ['commit'],
    ['-c', 'alias.show=!true', 'show'], ['credential', 'fill'], ['config', '--global', 'x.y', 'z'],
    ['config', '--local', '--unset', 'x.y'], ['config', '--local', 'core.hooksPath', 'x'],
    ['diff', '--raw', '--output=a.txt', 'HEAD'], ['show', '--no-ext-diff', '--outp=a.txt', 'HEAD'],
    ['worktree', 'add', '-f', '-B', 'main', '../x'], ['worktree', 'add', '--no-track', '-b', 'x', '-f', '--', '../x'],
  ]) {
    await assert.rejects(lib.git(main, args), /does not run/, args.join(' '));
  }
});

test('outside a repository the error says so', async (t) => {
  const { root } = makeRepo(t);
  await assert.rejects(lib.listTasks(root), (error) => error.notARepo === true);
});

test('makes safe names', () => {
  assert.equal(lib.slugify('  Fix the Café login!  '), 'fix-the-cafe-login');
  assert.equal(lib.slugify('../../etc'), 'etc');
  assert.equal(lib.slugify('--force'), 'force');
  assert.equal(lib.slugify('日本語'), '');
  assert.ok(!lib.slugify(`${'a'.repeat(49)} b`).endsWith('-'));
});

test('lists the branches a task can start from, newest first and without those of tasks', async (t) => {
  const { main } = makeRepo(t);
  run(main, 'checkout', '-q', '-b', 'newer');
  write(main, 'n.txt', 'n\n');
  run(main, 'add', '-A');
  run(main, 'commit', '-qm', 'newer', '--date=2030-01-01T00:00:00');
  run(main, 'checkout', '-q', 'main');
  await lib.createTask(await mainOf(main), 'claude', 'x');
  const names = await lib.listBranches(main);
  assert.deepEqual([...names].sort(), ['main', 'newer']);
  await assert.rejects(lib.createTask(await mainOf(main), 'claude', 'y', 'nope'), /not there any more/);
  await assert.rejects(lib.git(main, ['for-each-ref', 'refs/']), /does not run/);
});
