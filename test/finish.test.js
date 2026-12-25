'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const lib = require('../lib/git');
const { run, makeRepo, write, commitAll } = require('./helpers');

/** A repo with one task that has one commit, ready to be merged. */
async function makeFinished(t, files = { 'a.txt': 'one\n', '.gitignore': '.env\nnode_modules/\n' }) {
  const { main: folder, root } = makeRepo(t, files);
  const { main } = await lib.listTasks(folder);
  const task = await lib.createTask(main, 'claude', 'fix total');
  write(task.folder, 'new.txt', 'work\n');
  commitAll(task.folder, 'work');
  return { root, main, task };
}

const stateOf = ({ path: folder }) =>
  [run(folder, 'rev-parse', 'HEAD'), run(folder, 'status', '--porcelain'), run(folder, 'branch', '-v'), run(folder, 'worktree', 'list')];

const codeOf = async (check) => (await check).code;

/** Both checks must refuse for `code`, and trying anyway must change nothing. */
async function refusesBoth(main, task, code) {
  const before = stateOf(main);
  assert.equal(await codeOf(lib.mergeCheck(main, task)), code);
  assert.equal(await codeOf(lib.removalCheck(main, task)), code);
  const commit = run(task.folder, 'rev-parse', 'HEAD');
  await assert.rejects(lib.merge(main, task, commit));
  await assert.rejects(lib.removeTask(main, task, { commit, ignored: [] }));
  assert.deepEqual(stateOf(main), before);
  assert.equal(fs.existsSync(task.folder), true);
}

test('merges a finished task with a merge commit, then removes it', async (t) => {
  const { main, task } = await makeFinished(t);
  assert.equal(await codeOf(lib.removalCheck(main, task)), 'unmerged');
  const check = await lib.mergeCheck(main, task);
  assert.deepEqual(check, { ok: true, base: 'main', commit: run(task.folder, 'rev-parse', 'HEAD'), commits: 1, files: 1 });
  await lib.merge(main, task, check.commit);
  assert.equal(fs.readFileSync(path.join(main.path, 'new.txt'), 'utf8'), 'work\n');
  assert.equal(run(main.path, 'log', '-1', '--format=%s|%p').split(' ').length, 4, 'a merge commit has two parents');
  assert.match(run(main.path, 'log', '-1', '--format=%s'), /^Merge branch 'claude\/fix-total'$/);
  assert.equal(await codeOf(lib.mergeCheck(main, task)), 'nothing');

  await lib.checkpoint(task.folder);
  const removal = await lib.removalCheck(main, task);
  assert.deepEqual(removal, { ok: true, base: 'main', commit: check.commit, ignored: [] });
  await lib.removeTask(main, task, removal);
  assert.equal(fs.existsSync(task.folder), false);
  assert.equal(run(main.path, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(run(main.path, 'for-each-ref', 'refs/agent-board/'), '');
  assert.deepEqual((await lib.listTasks(main.path)).tasks, []);
});

test('uncommitted work in the task stops both, also new files that the user hides', async (t) => {
  const { main, task } = await makeFinished(t);
  run(main.path, 'config', 'status.showUntrackedFiles', 'no');
  write(task.folder, 'forgotten.txt', 'x\n');
  await refusesBoth(main, task, 'uncommitted');
});

test('uncommitted work in the main folder stops a merge', async (t) => {
  const { main, task } = await makeFinished(t);
  write(main.path, 'a.txt', 'mine\n');
  assert.equal(await codeOf(lib.mergeCheck(main, task)), 'mainDirty');
  await assert.rejects(lib.merge(main, task, run(task.folder, 'rev-parse', 'HEAD')), /not committed/);
  assert.equal(fs.readFileSync(path.join(main.path, 'a.txt'), 'utf8'), 'mine\n');
});

test('the main folder on another branch, and a task that switched branch, stop both', async (t) => {
  const { main, task } = await makeFinished(t);
  run(main.path, 'switch', '-q', '-c', 'other');
  await refusesBoth(main, task, 'mainElsewhere');
  await refusesBoth({ ...main, branch: 'other' }, task, 'mainElsewhere');
  run(main.path, 'switch', '-q', 'main');
  run(task.folder, 'switch', '-q', '-c', 'elsewhere');
  await refusesBoth(main, task, 'changed');
});

test('the main folder is never a task', async (t) => {
  const { main } = await makeFinished(t);
  const same = { folder: main.path, branch: 'main', base: 'main' };
  assert.equal(await codeOf(lib.mergeCheck(main, same)), 'main');
  assert.equal(await codeOf(lib.removalCheck(main, same)), 'main');
});

test('a conflict is found before anything is touched, and names the files', async (t) => {
  const { main, task } = await makeFinished(t);
  write(task.folder, 'a.txt', 'task\n');
  commitAll(task.folder, 'task');
  write(main.path, 'a.txt', 'main\n');
  commitAll(main.path, 'main');
  const before = stateOf(main);
  const check = await lib.mergeCheck(main, task);
  assert.equal(check.code, 'conflict');
  assert.match(check.reason, /in a\.txt\./);
  await assert.rejects(lib.merge(main, task, run(task.folder, 'rev-parse', 'HEAD')), /same lines/);
  assert.deepEqual(stateOf(main), before);
});

test('a merge or rebase that is not finished stops both', async (t) => {
  const { main, task } = await makeFinished(t);
  const mark = path.resolve(task.folder, run(task.folder, 'rev-parse', '--git-path', 'MERGE_HEAD'));
  fs.writeFileSync(mark, `${run(main.path, 'rev-parse', 'HEAD')}\n`);
  await refusesBoth(main, task, 'busy');
  fs.rmSync(mark);
  fs.mkdirSync(path.join(main.path, '.git', 'rebase-merge'));
  await refusesBoth(main, task, 'busy');
});

test('merges only the commit the user saw', async (t) => {
  const { main, task } = await makeFinished(t);
  const { commit } = await lib.mergeCheck(main, task);
  write(task.folder, 'more.txt', 'x\n');
  commitAll(task.folder, 'one more');
  const before = stateOf(main);
  await assert.rejects(lib.merge(main, task, commit), /new commit in the meantime/);
  assert.deepEqual(stateOf(main), before);
});

test('merge settings of the user do not change what a merge does', async (t) => {
  const { main, task } = await makeFinished(t);
  run(main.path, 'config', 'branch.main.mergeOptions', '--squash');
  run(main.path, 'config', 'merge.ff', 'only');
  const { commit } = await lib.mergeCheck(main, task);
  await lib.merge(main, task, commit);
  assert.equal(run(main.path, 'rev-parse', 'HEAD^2'), commit);
});

test("when the project's own check refuses a merge, the main folder is as before", async (t) => {
  const { main, task } = await makeFinished(t);
  write(main.path, '.git/hooks/pre-merge-commit', '#!/bin/sh\necho "tests fail" >&2\nexit 1\n');
  fs.chmodSync(path.join(main.path, '.git/hooks/pre-merge-commit'), 0o755);
  const before = stateOf(main);
  const { commit } = await lib.mergeCheck(main, task);
  await assert.rejects(lib.merge(main, task, commit), /is as it was before.*tests fail/s);
  assert.deepEqual(stateOf(main), before);
  assert.equal(fs.existsSync(path.join(main.path, 'new.txt')), false);
});

test('a merge never overwrites a file that the main folder ignores', async (t) => {
  const { main, task } = await makeFinished(t);
  write(task.folder, '.env', 'AGENT=1\n');
  run(task.folder, 'add', '-f', '.env');
  commitAll(task.folder, 'adds an ignored file');
  write(main.path, '.env', 'SECRET=only here\n');
  const before = stateOf(main);
  const check = await lib.mergeCheck(main, task);
  assert.equal(check.code, 'overwrites');
  assert.match(check.reason, /"\.env"/);
  await assert.rejects(lib.merge(main, task, run(task.folder, 'rev-parse', 'HEAD')), /overwrite/);
  assert.equal(fs.readFileSync(path.join(main.path, '.env'), 'utf8'), 'SECRET=only here\n');
  assert.deepEqual(stateOf(main), before);
  fs.rmSync(path.join(main.path, '.env'));
  assert.equal((await lib.mergeCheck(main, task)).ok, true);
});

test('a task with a file that Git does not look at is not removed', async (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const { main, task } = await makeFinished(t);
    await lib.merge(main, task, (await lib.mergeCheck(main, task)).commit);
    run(task.folder, 'update-index', flag, 'a.txt');
    write(task.folder, 'a.txt', 'only here\n');
    const check = await lib.removalCheck(main, task);
    assert.equal(check.code, 'unwatched');
    assert.match(check.reason, /"a\.txt"/);
    await assert.rejects(lib.removeTask(main, task, { commit: run(task.folder, 'rev-parse', 'HEAD'), ignored: [] }), /not to look/);
    assert.equal(fs.readFileSync(path.join(task.folder, 'a.txt'), 'utf8'), 'only here\n');
  }
});

test('names the ignored files that go with a task, and stops if they are others by then', async (t) => {
  const { main, task } = await makeFinished(t);
  await lib.merge(main, task, (await lib.mergeCheck(main, task)).commit);
  write(task.folder, 'node_modules/x/index.js', 'x\n');
  write(task.folder, 'node_modules/y/index.js', 'y\n');
  const shown = await lib.removalCheck(main, task);
  assert.deepEqual(shown.ignored, ['node_modules/']);
  write(task.folder, '.env', 'SECRET\n');
  await assert.rejects(lib.removeTask(main, task, shown), /changed in the meantime/);
  assert.equal(fs.existsSync(path.join(task.folder, '.env')), true);
  const again = await lib.removalCheck(main, task);
  assert.deepEqual(again.ignored, ['.env', 'node_modules/']);
  await lib.removeTask(main, task, again);
  assert.equal(fs.existsSync(task.folder), false);
});

test('a locked task and one with a submodule stay, branch included', async (t) => {
  const { main, task, root } = await makeFinished(t);
  await lib.merge(main, task, (await lib.mergeCheck(main, task)).commit);
  run(main.path, 'worktree', 'lock', task.folder);
  await assert.rejects(lib.removeTask(main, task, await lib.removalCheck(main, task)), /lock/);
  run(main.path, 'worktree', 'unlock', task.folder);
  assert.equal(fs.existsSync(path.join(task.folder, 'new.txt')), true);

  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  run(other, 'init', '-q');
  run(other, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'x');
  run(task.folder, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other, 'sub');
  commitAll(task.folder, 'submodule');
  await lib.merge(main, task, (await lib.mergeCheck(main, task)).commit);
  await assert.rejects(lib.removeTask(main, task, await lib.removalCheck(main, task)), /submodule/);
  assert.equal(fs.existsSync(path.join(task.folder, 'new.txt')), true);
  assert.match(run(main.path, 'branch'), /claude\/fix-total/);
});

test('says how far a task is from the branch it started from', async (t) => {
  const { main, task } = await makeFinished(t);
  assert.deepEqual(await lib.health(task), { uncommitted: 0, ahead: 1, behind: 0 });
  write(main.path, 'a.txt', 'two\n');
  commitAll(main.path, 'main moves on');
  write(task.folder, 'x.txt', 'x\n');
  write(task.folder, 'new/y.txt', 'y\n');
  write(task.folder, 'new/z.txt', 'z\n');
  assert.deepEqual(await lib.health(task), { uncommitted: 3, ahead: 1, behind: 1 });
  assert.deepEqual(await lib.health({ ...task, base: undefined }), { uncommitted: 3, ahead: null, behind: null });
  assert.deepEqual(await lib.health({ ...task, base: 'gone' }), { uncommitted: 3, ahead: null, behind: null });
});

test('git() refuses everything that pushes, forces or could reach the real index', async (t) => {
  const { main, task } = await makeFinished(t);
  const commit = run(main.path, 'rev-parse', 'HEAD');
  const before = stateOf(main);
  for (const args of [
    ['push'], ['push', '--force'], ['reset', '--hard'], ['clean', '-fd'], ['checkout', '.'], ['rebase', 'main'], ['stash'],
    ['worktree', 'remove', '--force', '--', task.folder], ['worktree', 'remove', '--', task.folder, '--force'],
    ['branch', '-D', '--', task.branch], ['branch', '-d', '--', task.branch, 'main'], ['branch', '-d', '--force', '--', task.branch],
    ['merge', task.branch], ['merge', '--no-ff', '--commit', '--no-squash', '--no-autostash', '-m', 'x', task.branch],
    ['merge', '--no-ff', '--commit', '--no-squash', '--no-autostash', '-m', 'x', commit, '--no-verify'],
    ['add', '--update'], ['write-tree'], ['read-tree', '-m', '-u', commit, commit],
    ['read-tree', '--reset', '-u', commit, commit], ['update-ref', 'refs/heads/main', commit],
    ['update-ref', '-d', 'refs/heads/main'], ['update-ref', 'refs/agent-board/../heads/main', commit],
  ]) {
    await assert.rejects(lib.git(main.path, args), /does not run/, args.join(' '));
  }
  assert.deepEqual(stateOf(main), before);
});

test('a task from another branch is finished only when the main folder is on it, and says why not', async (t) => {
  const { main: folder } = makeRepo(t);
  run(folder, 'branch', 'other');
  const { main } = await lib.listTasks(folder);
  const task = await lib.createTask(main, 'claude', 'fix', 'other');
  assert.equal(task.base, 'other');
  write(task.folder, 'new.txt', 'work\n');
  commitAll(task.folder, 'work');
  const check = await lib.mergeCheck(main, task);
  assert.deepEqual([check.code, /Switch it to "other" first/.test(check.reason)], ['mainElsewhere', true]);
  await refusesBoth(main, task, 'mainElsewhere');
  run(folder, 'branch', '-D', 'other');
  await refusesBoth(main, task, 'baseGone');
});
