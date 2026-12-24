'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createView, messageFor, diffFor, readOnDisk } = require('../lib/changes-view');

/** A folder on disk, `before` as what was there, and a view of `files`. */
function open(t, files, before = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-view-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'task');
  fs.mkdirSync(folder);
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), content);
  };
  const asked = [];
  const view = createView('Changes', files, {
    before: async ({ path: name }) => {
      asked.push(`before ${name}`);
      return Buffer.from(before[name] ?? '');
    },
    after: ({ path: name }) => {
      asked.push(`after ${name}`);
      return readOnDisk(folder, name);
    },
    openInEditor: () => 'opened',
  });
  return { root, folder, view, write, asked };
}

const file = (name, status = 'M') => ({ path: name, status });

test('the message lists the files, and keeps what reads them to itself', (t) => {
  const { view } = open(t, [file('a', 'A'), { ...file('sub'), note: 'A submodule.' }]);
  assert.deepEqual(messageFor(view), {
    type: 'changes', id: view.id, title: 'Changes', detail: '2 files',
    files: [{ path: 'a', status: 'A' }, { path: 'sub', status: 'M', note: 'A submodule.' }],
  });
});

test('an added, a changed and a deleted file, each read on the sides it has', async (t) => {
  const { view, write, asked } = open(t, [file('new', 'A'), file('kept'), file('gone', 'D')], { kept: 'one\n', gone: 'bye\n' });
  write('new', 'hi\n');
  write('kept', 'two\n');
  assert.match((await diffFor(view, 'new')).diff, /^\+hi$/m);
  assert.match((await diffFor(view, 'kept')).diff, /^-one\n\+two$/m);
  assert.match((await diffFor(view, 'gone')).diff, /^-bye$/m);
  assert.deepEqual(asked.sort(), ['after kept', 'after new', 'before gone', 'before kept']);
});

test('a file that is not text or too large has a note and no diff', async (t) => {
  const names = ['zero', 'latin', 'large', 'was-large', 'same', 'empty'];
  const { view, write } = open(t, [...names.slice(0, 5).map((name) => file(name)), file('empty', 'A')],
    { 'was-large': 'x'.repeat(1_000_001), same: 'a\n' });
  write('zero', Buffer.from([97, 0, 98]));
  write('latin', Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  write('large', 'x'.repeat(1_000_001));
  write('was-large', 'small\n');
  write('same', 'a\n');
  write('empty', '');
  const notes = {};
  for (const name of names) {
    const { diff, note } = await diffFor(view, name);
    assert.equal(diff, undefined, name);
    notes[name] = note;
  }
  assert.match(notes.zero, /not text/);
  assert.match(notes.latin, /not text/);
  assert.match(notes.large, /too large/);
  assert.match(notes['was-large'], /too large/);
  assert.match(notes.same, /No line of the text changed/);
  assert.match(notes.empty, /empty/);
});

test('a symbolic link is shown as its target and never followed', async (t) => {
  const { root, folder, view } = open(t, [file('link', 'A'), file('was-file')], { 'was-file': 'text\n' });
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'TOPSECRET\n');
  fs.symlinkSync(outside, path.join(folder, 'link'));
  fs.symlinkSync(outside, path.join(folder, 'was-file'));
  for (const name of ['link', 'was-file']) {
    const { diff } = await diffFor(view, name);
    assert.ok(diff.includes(`+${outside}`), diff);
    assert.doesNotMatch(diff, /TOPSECRET/);
  }
});

test('a file under a folder that became a link is not read from outside', async (t) => {
  const { root, folder, view } = open(t, [file('dir/secret')], { 'dir/secret': 'mine\n' });
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.writeFileSync(path.join(root, 'elsewhere', 'secret'), 'TOPSECRET\n');
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(folder, 'dir'));
  await assert.rejects(diffFor(view, 'dir/secret'), (error) => {
    assert.equal(error.message, 'It is outside the task folder.');
    assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /TOPSECRET/);
    return true;
  });
});

test('a file in a normal subfolder is read, also when the task folder is reached through a link', async (t) => {
  const { root, folder, write } = open(t, []);
  write('dir/deep/kept', 'two\n');
  const link = path.join(root, 'link');
  fs.symlinkSync(folder, link);
  for (const from of [folder, link]) {
    assert.equal(String(await readOnDisk(from, 'dir/deep/kept')), 'two\n', from);
  }
});

test('a fifo or a folder in place of the file is refused without reading it', { timeout: 5000 }, async (t) => {
  const { folder, view } = open(t, [file('pipe'), file('dir'), file('missing')]);
  execFileSync('mkfifo', [path.join(folder, 'pipe')]);
  fs.mkdirSync(path.join(folder, 'dir'));
  await assert.rejects(diffFor(view, 'pipe'), /not a file/);
  await assert.rejects(diffFor(view, 'dir'), /not a file/);
  await assert.rejects(diffFor(view, 'missing'), /ENOENT/);
});

test('only a file of the view is read, and not one that has a note', async (t) => {
  const { view, write, asked } = open(t, [file('a'), { ...file('sub'), note: 'A submodule.' }]);
  write('other', 'x\n');
  for (const name of ['other', 'sub', '../outside', '/etc/hostname', './a', '__proto__', 'constructor', undefined]) {
    assert.equal(await diffFor(view, name), undefined, String(name));
  }
  assert.deepEqual(asked, []);
});

test('at most 1000 files are listed or read', async (t) => {
  const { view, write } = open(t, Array.from({ length: 1001 }, (_, i) => file(`f${i}`, 'A')));
  write('f999', 'x\n');
  write('f1000', 'x\n');
  assert.equal(messageFor(view).files.length, 1000);
  assert.match(view.detail, /first 1000 of 1001 files.*\.gitignore/);
  assert.ok((await diffFor(view, 'f999')).diff);
  assert.equal(await diffFor(view, 'f1000'), undefined);
});

test('a diff is cut after 5000 lines, and says so', async (t) => {
  const { view, write } = open(t, [file('long', 'A'), file('fits', 'A')]);
  write('long', 'line\n'.repeat(6000));
  write('fits', 'line\n'.repeat(4000));
  const { diff, note } = await diffFor(view, 'long');
  assert.equal(diff.split('\n').length, 5000);
  assert.match(note, /^The first 5000 of 600\d lines\.$/);
  assert.equal((await diffFor(view, 'fits')).note, undefined);
});
