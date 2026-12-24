'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const folderLock = require('../lib/folder-lock');

function place(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, storage: path.join(root, 'storage'), about: { folder: path.join(root, 'task'), isReview: false } };
}

/** Another window: a real process that takes the lock and stays. */
async function holder(t, storage, about) {
  const code = `require(${JSON.stringify(require.resolve('../lib/folder-lock'))})
    .take(${JSON.stringify(storage)}, ${JSON.stringify(about)}); console.log('taken'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await once(child.stdout, 'data');
  return child;
}

const lockFile = (storage) => path.join(storage, fs.readdirSync(storage)[0]);

test('a folder is taken while another window lives, and free once it is dead', async (t) => {
  const { storage, about } = place(t);
  const child = await holder(t, storage, about);
  assert.equal(folderLock.isTaken(storage, about), true);
  assert.equal(folderLock.isTaken(storage, { ...about, isReview: true }), false);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  assert.equal(folderLock.isTaken(storage, about), false);
});

test('an old file left by a crash does not count, even if its process number is in use', async (t) => {
  const { storage, about } = place(t);
  await holder(t, storage, about);
  const old = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(lockFile(storage), old, old);
  assert.equal(folderLock.isTaken(storage, about), false);
  fs.writeFileSync(lockFile(storage), '');
  assert.equal(folderLock.isTaken(storage, about), false, 'nor does an empty one');
});

test('this window is not in its own way, and gives back only what is its own', async (t) => {
  const { storage, about } = place(t);
  let release = folderLock.take(storage, about);
  assert.equal(folderLock.isTaken(storage, about), false);
  release();
  assert.deepEqual(fs.readdirSync(storage), []);

  release = folderLock.take(storage, about);
  await holder(t, storage, about);
  release();
  assert.equal(folderLock.isTaken(storage, about), true);
});

test('a disk that cannot be written to is no reason to refuse work', (t) => {
  const { root, storage, about } = place(t);
  fs.mkdirSync(storage, { mode: 0o500 });
  fs.writeFileSync(path.join(root, 'file'), '');
  for (const unwritable of [storage, path.join(root, 'file', 'storage')]) {
    const release = folderLock.take(unwritable, about);
    assert.equal(folderLock.isTaken(unwritable, about), false);
    release();
  }
});

test('the folder stays taken until the last holder in this window has given it back', (t) => {
  const { storage, about } = place(t);
  const first = folderLock.take(storage, about);
  const second = folderLock.take(storage, about);
  first();
  first(); // Twice counts once.
  assert.equal(fs.readdirSync(storage).length, 1);
  second();
  assert.deepEqual(fs.readdirSync(storage), []);
});

test('a reserved folder is held against other windows and marked in this one', async (t) => {
  const { storage, about } = place(t);
  const release = folderLock.reserve(storage, about.folder);
  assert.equal(folderLock.isReserved(about.folder), true);
  assert.equal(fs.readdirSync(storage).length, 2);
  const again = folderLock.reserve(storage, about.folder);
  release();
  release();
  assert.equal(folderLock.isReserved(about.folder), true);
  again();
  assert.equal(folderLock.isReserved(about.folder), false);
  assert.deepEqual(fs.readdirSync(storage), []);
});
