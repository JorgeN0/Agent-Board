'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const lib = require('../lib/git');
const { run, makeRepo, write, commitAll } = require('./helpers');

/** Every file with its content, link target and whether it can be run. Names are raw bytes. */
function contentOf(folder, below = Buffer.from(folder), found = {}) {
  for (const entry of fs.readdirSync(below, { withFileTypes: true, encoding: 'buffer' })) {
    const file = Buffer.concat([below, Buffer.from('/'), entry.name]);
    if (entry.name.equals(Buffer.from('.git'))) continue;
    const name = file.toString('latin1').slice(folder.length + 1);
    if (entry.isDirectory()) contentOf(folder, file, found);
    else if (entry.isSymbolicLink()) found[name] = `-> ${fs.readlinkSync(file)}`;
    else found[name] = `${fs.statSync(file).mode & 0o100 ? 'x ' : ''}${fs.readFileSync(file, 'latin1')}`;
  }
  return found;
}

/** What an agent would notice: its index, where it is, and all branches. */
const gitStateOf = (folder) => [
  fs.readFileSync(path.resolve(folder, run(folder, 'rev-parse', '--git-path', 'index')), 'latin1'),
  run(folder, 'rev-parse', 'HEAD'), run(folder, 'branch', '-avv'), run(folder, 'stash', 'list'),
];

const read = (folder, name) => fs.readFileSync(path.join(folder, name), 'utf8');

async function makeTask(t, files, name = 'try') {
  const { main, root } = makeRepo(t, files);
  const task = await lib.createTask((await lib.listTasks(main)).main, 'claude', name);
  return { main, root, task, folder: task.folder };
}

test('undo brings back edited and deleted files and takes away new ones', async (t) => {
  const { folder } = await makeTask(t, { 'a.txt': 'one\n', 'b.txt': 'two\n', 'deep/c.txt': 'three\n' });
  write(folder, 'a.txt', 'edited before\n');
  write(folder, 'mine.txt', 'new before\n');
  const before = contentOf(folder);
  const { id } = await lib.checkpoint(folder);

  write(folder, 'a.txt', 'edited after\n');
  write(folder, 'mine.txt', 'changed\n');
  write(folder, 'new/deep/x.txt', 'x\n');
  fs.rmSync(path.join(folder, 'deep'), { recursive: true });
  const after = contentOf(folder);

  const { saved, files } = await lib.restore(folder, id);
  assert.deepEqual(contentOf(folder), before);
  assert.deepEqual(files.sort(), ['a.txt', 'deep/c.txt', 'mine.txt', 'new/deep/x.txt']);
  assert.equal(fs.existsSync(path.join(folder, 'new')), false);

  await lib.restore(folder, saved);
  assert.deepEqual(contentOf(folder), after, 'the undo can be undone');
});

test('neither a checkpoint nor an undo touches the index, HEAD, branches or stashes', async (t) => {
  const { folder } = await makeTask(t);
  write(folder, 'a.txt', 'staged\n');
  write(folder, 'staged.txt', 'staged\n');
  run(folder, 'add', '-A');
  write(folder, 'a.txt', 'and edited\n');
  const before = gitStateOf(folder);
  const { id } = await lib.checkpoint(folder);
  assert.deepEqual(gitStateOf(folder), before);
  write(folder, 'a.txt', 'later\n');
  await lib.restore(folder, id);
  assert.deepEqual(gitStateOf(folder), before);
  assert.equal(read(folder, 'a.txt'), 'and edited\n');
});

test('commits the agent made after the checkpoint stay', async (t) => {
  const { folder } = await makeTask(t);
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'two\n');
  commitAll(folder, 'work');
  const head = run(folder, 'rev-parse', 'HEAD');
  await lib.restore(folder, id);
  assert.equal(read(folder, 'a.txt'), 'one\n');
  assert.equal(run(folder, 'rev-parse', 'HEAD'), head);
});

test('files that Git ignores are neither saved nor changed', async (t) => {
  const { folder } = await makeTask(t, { '.gitignore': '.env\nbuild/\n', 'a.txt': 'one\n' });
  write(folder, '.env', 'SECRET=1\n');
  const { id } = await lib.checkpoint(folder);
  assert.equal(run(folder, 'ls-tree', '-r', '--name-only', id), '.gitignore\na.txt');
  write(folder, '.env', 'SECRET=2\n');
  write(folder, 'build/out.js', 'built\n');
  write(folder, 'a.txt', 'two\n');
  await lib.restore(folder, id);
  assert.equal(read(folder, '.env'), 'SECRET=2\n');
  assert.equal(read(folder, 'build/out.js'), 'built\n');
});

test('an ignored file that is in the way stops the undo, and nothing changes', async (t) => {
  const { folder } = await makeTask(t);
  write(folder, 'notes.txt', 'mine\n');
  const { id } = await lib.checkpoint(folder);
  write(folder, '.gitignore', 'notes.txt\n');
  write(folder, 'notes.txt', 'newer, and ignored now\n');
  write(folder, 'a.txt', 'two\n');
  const before = contentOf(folder);
  await assert.rejects(lib.restore(folder, id), /Nothing was undone.*notes\.txt/s);
  assert.deepEqual(contentOf(folder), before);
});

test('an ignored file is also safe when a folder and a file trade places', async (t) => {
  const { folder } = await makeTask(t);
  write(folder, 'x', 'a file\n');
  write(folder, 'y/in.txt', 'in a folder\n');
  write(folder, 'z/keep.txt', 'keep\n');
  const { id } = await lib.checkpoint(folder);
  const reset = () => ['x', 'y', 'z', '.gitignore'].forEach((name) => fs.rmSync(path.join(folder, name), { recursive: true, force: true }));

  reset();
  write(folder, '.gitignore', 'secret.txt\n');
  write(folder, 'x/secret.txt', 'only here\n');
  await assert.rejects(lib.restore(folder, id), /Nothing was undone\. "x"/);
  assert.equal(read(folder, 'x/secret.txt'), 'only here\n');

  reset();
  write(folder, '.gitignore', '/y\n');
  write(folder, 'y', 'only here\n');
  await assert.rejects(lib.restore(folder, id), /Nothing was undone\. "y\/in\.txt"/);
  assert.equal(read(folder, 'y'), 'only here\n');

  reset();
  write(folder, '.gitignore', '/z/\n');
  write(folder, 'z/other.txt', 'ignored, but not in the way\n');
  await lib.restore(folder, id);
  assert.equal(read(folder, 'z/keep.txt'), 'keep\n');
  assert.equal(read(folder, 'z/other.txt'), 'ignored, but not in the way\n');

  // The same without ignored files is an ordinary change.
  reset();
  write(folder, 'x/now-a-folder.txt', 'x\n');
  write(folder, 'y', 'now a file\n');
  await lib.restore(folder, id);
  assert.equal(read(folder, 'x'), 'a file\n');
  assert.equal(read(folder, 'y/in.txt'), 'in a folder\n');
});

test('a file that was ignored at the checkpoint stays, whatever .gitignore says now', async (t) => {
  const { folder } = await makeTask(t, { '.gitignore': '.env\n', 'sub/.gitignore': 'local.*\n!local.keep\n', 'a.txt': 'one\n' });
  write(folder, '.env', 'SECRET\n');
  fs.chmodSync(path.join(folder, '.env'), 0o600);
  write(folder, 'sub/local.txt', 'mine\n');
  const { id } = await lib.checkpoint(folder);
  write(folder, '.gitignore', '\n');
  fs.rmSync(path.join(folder, 'sub/.gitignore'));
  write(folder, 'sub/local.keep', 'new, and never ignored\n');
  write(folder, 'new.txt', 'new\n');
  const { saved, files } = await lib.restore(folder, id);
  assert.equal(read(folder, '.env'), 'SECRET\n');
  assert.equal(fs.statSync(path.join(folder, '.env')).mode & 0o777, 0o600);
  assert.equal(read(folder, 'sub/local.txt'), 'mine\n');
  assert.deepEqual(files.sort(), ['.gitignore', 'new.txt', 'sub/.gitignore', 'sub/local.keep']);
  assert.equal(fs.existsSync(path.join(folder, 'new.txt')), false);
  assert.equal(run(folder, 'show', `${saved}:.env`), 'SECRET', 'the copy made first has everything');
});

test('a file that changes during the undo stops it, and nothing changes', async (t) => {
  const { folder, root } = await makeTask(t, { 'a.txt': 'one\n', 'z.txt': 'one\n' });
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'two\n');
  write(folder, 'z.txt', 'two\n');
  // Stands in for Git, and edits a file just before the files are changed back.
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(root, 'bin');
  write(bin, 'git', `#!/bin/sh\n[ "$1" = read-tree ] && echo "typed just now" > "${folder}/z.txt"\nexec "${real}" "$@"\n`);
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    await assert.rejects(lib.restore(folder, id), /Nothing was undone/);
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(read(folder, 'z.txt'), 'typed just now\n');
  assert.equal(read(folder, 'a.txt'), 'two\n');
});

test('odd names, links and programs come back exactly', async (t) => {
  const { folder } = await makeTask(t);
  for (const name of ['with space.txt', '-n', '*.txt', ':(top)x', 'new\nline', '"quoted"', 'ü.txt']) write(folder, name, name);
  fs.writeFileSync(Buffer.concat([Buffer.from(`${folder}/bad-`), Buffer.from([0xff, 0xfe])]), 'not utf-8');
  fs.symlinkSync('a.txt', path.join(folder, 'link'));
  write(folder, 'run.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(folder, 'run.sh'), 0o755);
  const before = contentOf(folder);
  const { id } = await lib.checkpoint(folder);
  for (const name of fs.readdirSync(folder, { encoding: 'buffer' })) {
    if (!name.equals(Buffer.from('.git'))) fs.rmSync(Buffer.concat([Buffer.from(`${folder}/`), name]));
  }
  await lib.restore(folder, id);
  assert.deepEqual(contentOf(folder), before);
});

test('works in the middle of a conflict and while the agent holds the index', async (t) => {
  const { folder, main } = await makeTask(t);
  write(folder, 'a.txt', 'task\n');
  commitAll(folder, 'task');
  write(main, 'a.txt', 'main\n');
  commitAll(main, 'main');
  assert.throws(() => run(folder, 'merge', 'main'));
  const lock = path.resolve(folder, run(folder, 'rev-parse', '--git-path', 'index.lock'));
  fs.writeFileSync(lock, '');
  const conflicted = read(folder, 'a.txt');
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'solved\n');
  await lib.restore(folder, id);
  assert.equal(read(folder, 'a.txt'), conflicted);
  assert.equal(fs.existsSync(lock), true);
  fs.rmSync(lock);
  assert.match(run(folder, 'status', '--porcelain'), /^UU a\.txt$/);
});

test('another repository inside the folder is left alone', async (t) => {
  const { folder } = await makeTask(t);
  const { id } = await lib.checkpoint(folder);
  const inner = path.join(folder, 'inner');
  fs.mkdirSync(inner);
  run(inner, 'init', '-q');
  write(inner, 'x.txt', 'x\n');
  write(folder, 'a.txt', 'two\n');
  await lib.restore(folder, id);
  assert.equal(read(inner, 'x.txt'), 'x\n');
  assert.equal(read(folder, 'a.txt'), 'one\n');
});

test("the project's hooks do not run", async (t) => {
  const { folder, main, root } = await makeTask(t);
  const mark = path.join(root, 'hook-ran');
  for (const hook of ['post-index-change', 'reference-transaction', 'post-checkout', 'pre-commit']) {
    write(main, `.git/hooks/${hook}`, `#!/bin/sh\necho ${hook} >> "${mark}"\n`);
    fs.chmodSync(path.join(main, '.git/hooks', hook), 0o755);
  }
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'two\n');
  await lib.restore(folder, id);
  assert.equal(fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : '', '');
});

test('a checkpoint is on no branch, survives a clean-up by Git, and only the last 50 stay', async (t) => {
  const { folder, main } = await makeTask(t);
  write(folder, 'new.txt', 'new\n');
  const { id } = await lib.checkpoint(folder);
  assert.equal(run(main, 'branch', '--contains', id), '');
  fs.rmSync(path.join(folder, 'new.txt'));
  run(main, 'gc', '-q', '--prune=now');
  await lib.restore(folder, id);
  assert.equal(read(folder, 'new.txt'), 'new\n');

  const refs = () => run(main, 'for-each-ref', '--format=%(refname)', 'refs/agent-board/').split('\n');
  const place = refs()[0].replace(/[^/]+$/, '');
  for (let i = 0; i < 55; i += 1) run(main, 'update-ref', `${place}${1000000000000 + i}-aaaaaaaa`, id);
  await lib.checkpoint(folder);
  assert.equal(refs().length, 50);
});

test('refuses an unknown checkpoint, also when it is a real commit', async (t) => {
  const { folder } = await makeTask(t);
  write(folder, 'a.txt', 'two\n');
  for (const id of ['f'.repeat(40), run(folder, 'rev-parse', 'HEAD'), '--help', '']) {
    await assert.rejects(lib.restore(folder, id), /is gone/);
  }
  assert.equal(read(folder, 'a.txt'), 'two\n');
});

test('more than 200 MB of new files: no checkpoint, and no undo without a copy', async (t) => {
  const { folder } = await makeTask(t);
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'two\n');
  fs.writeFileSync(path.join(folder, 'video.bin'), '');
  fs.truncateSync(path.join(folder, 'video.bin'), 201 * 1024 * 1024);
  assert.match((await lib.checkpoint(folder)).skipped, /over 200 MB/);
  await assert.rejects(lib.restore(folder, id), /Nothing was undone/);
  assert.equal(read(folder, 'a.txt'), 'two\n');
});

test('lists what changed since a checkpoint, in the form of a change list', async (t) => {
  const { folder } = await makeTask(t, { 'a.txt': 'one\n', 'b.txt': 'two\n' });
  write(folder, 'mine.txt', 'new, but before\n');
  const { id } = await lib.checkpoint(folder);
  write(folder, 'a.txt', 'two\n');
  write(folder, 'x.txt', 'x\n');
  fs.rmSync(path.join(folder, 'b.txt'));
  const changes = await lib.changesSince(folder, id);
  assert.deepEqual(changes, {
    commit: id,
    files: [{ path: 'a.txt', status: 'M' }, { path: 'b.txt', status: 'D' }, { path: 'x.txt', status: 'A' }],
  });
  assert.equal(String(await lib.readOriginal(folder, { commit: id, file: 'a.txt' })), 'one\n');
});

test('compares two tasks: only files that one of them changed', async (t) => {
  const { main } = makeRepo(t, { 'a.txt': 'one\n', 'same.txt': 'same\n', 'later.txt': 'old\n' });
  const mainFolder = (await lib.listTasks(main)).main;
  const a = await lib.createTask(mainFolder, 'claude', 'first');
  write(main, 'later.txt', 'new on main\n');
  commitAll(main, 'moves on');
  const b = await lib.createTask(mainFolder, 'astra', 'second');
  for (const task of [a, b]) write(task.folder, 'same.txt', 'both did this\n');
  write(a.folder, 'a.txt', 'by a\n');
  write(a.folder, 'only-a.txt', 'a\n');
  write(b.folder, 'only-b.txt', 'b\n');
  commitAll(b.folder, 'work');
  assert.deepEqual(await lib.compareFiles(mainFolder, a, b), [
    { path: 'a.txt', inA: true, inB: true },
    { path: 'only-a.txt', inA: true, inB: false },
    { path: 'only-b.txt', inA: false, inB: true },
  ]);
});

test('lists all files but the ignored ones', async (t) => {
  const { folder } = await makeTask(t, { '.gitignore': 'x\n', 'a.txt': 'one\n' });
  write(folder, 'x', 'ignored');
  write(folder, 'new.txt', 'new');
  assert.deepEqual((await lib.listFiles(folder)).sort(), ['.gitignore', 'a.txt', 'new.txt']);
});

const refs = (main) => run(main, 'for-each-ref', '--format=%(objectname)', 'refs/agent-board/').split('\n').filter(Boolean);

test('files that did not change get no second checkpoint, and undo still works from it', async (t) => {
  const { main, folder } = await makeTask(t);
  write(folder, 'a.txt', 'before\n');
  const { id } = await lib.checkpoint(folder);
  assert.equal((await lib.checkpoint(folder)).id, id);
  assert.deepEqual(refs(main), [id]);

  write(folder, 'a.txt', 'after\n');
  const later = (await lib.checkpoint(folder)).id;
  const { saved, files } = await lib.restore(folder, id);
  assert.equal(saved, later, 'the copy made before the undo is the one that was there already');
  assert.deepEqual(files, ['a.txt']);
  assert.equal(read(folder, 'a.txt'), 'before\n');
  assert.deepEqual(refs(main), [id, later]);
  await lib.restore(folder, saved);
  assert.equal(read(folder, 'a.txt'), 'after\n');
});

test('what differs between two checkpoints is counted by file, whatever their names and kinds', async (t) => {
  const { main, folder } = await makeTask(t, {
    'a.txt': 'one\ntwo\n', 'gone.txt': 'x\ny\n', 'run.sh': 'echo\n', 'pic.bin': 'a\0b', 'mine.txt': 'keep\n',
  });
  write(folder, 'untracked.log', 'there\n');
  const { id: from } = await lib.checkpoint(folder);
  const strange = ['with space.txt', 'say "hi".txt', 'two\nlines.txt', 'tab\there.txt'];
  for (const name of strange) write(folder, name, 'new\n');
  write(folder, 'a.txt', 'one\n2\nthree\n');
  write(folder, 'pic.bin', 'a\0c');
  write(folder, 'empty.txt', '');
  write(folder, 'big.txt', 'a line\n'.repeat(500_000));
  write(folder, '.gitignore', 'untracked.log\n');
  fs.rmSync(path.join(folder, 'gone.txt'));
  fs.chmodSync(path.join(folder, 'run.sh'), 0o755);
  fs.symlinkSync('a.txt', path.join(folder, 'link'));
  fs.writeFileSync(Buffer.concat([Buffer.from(`${folder}/caf`), Buffer.from([0xe9])]), 'x\n');
  run(folder, 'update-index', '--add', '--cacheinfo', `160000,${run(main, 'rev-parse', 'HEAD')},module`);
  fs.mkdirSync(path.join(folder, 'module'));
  const { id: to } = await lib.checkpoint(folder);

  const files = Object.fromEntries((await lib.filesBetween(folder, from, to)).map(({ path: name, ...file }) => [name, file]));
  assert.deepEqual(files['a.txt'], { status: 'M', added: 2, removed: 1 });
  assert.deepEqual(files['gone.txt'], { status: 'D', added: 0, removed: 2 });
  for (const name of strange) assert.deepEqual(files[name], { status: 'A', added: 1, removed: 0 }, name);
  assert.deepEqual(files['big.txt'], { status: 'A', added: 500_000, removed: 0 });
  assert.deepEqual(files.link, { status: 'A', added: 1, removed: 0 });
  assert.match(files['pic.bin'].note, /not text/);
  assert.equal(files['pic.bin'].added, undefined);
  assert.match(files['run.sh'].note, /permissions/);
  assert.match(files['empty.txt'].note, /empty/);
  assert.match(files['untracked.log'].note, /still in the folder/);
  assert.match(files.module.note, /another Git repository/);
  assert.match(files['caf\uFFFD'].note, /not UTF-8/);
  assert.equal(files['mine.txt'], undefined);
});
