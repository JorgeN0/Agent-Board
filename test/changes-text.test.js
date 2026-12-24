'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readOnDisk } = require('../lib/changes-view');
const { changesText } = require('../lib/changes-text');

const file = (name, status = 'M') => ({ path: name, status });

/** Files whose contents are given as `[before, after]`, and a record of what was read. */
function given(files, contents) {
  const asked = [];
  const side = (at) => async ({ path: name }) => {
    asked.push(name);
    const content = contents(name)[at];
    if (content instanceof Error) throw content;
    return Buffer.from(content);
  };
  return { files, before: side(0), after: side(1), asked };
}

test('each file is a part of a patch, after the list with the numbers of lines', async () => {
  const all = { new: ['', 'hi\n'], kept: ['a\none\n', 'a\ntwo\nthree\n'], gone: ['bye\n', ''] };
  const changes = given([file('new', 'A'), file('kept'), file('gone', 'D')], (name) => all[name]);
  const text = await changesText(changes, 10_000);
  assert.ok(text.startsWith('Changed files:\nnew (new) +1 -0\nkept (changed) +2 -1\ngone (deleted) +0 -1\n\n'), text);
  assert.ok(text.includes('--- kept (changed)\n@@ -1,2 +1,3 @@\n a\n-one\n+two\n+three'), text);
  assert.ok(text.includes('--- new (new)\n@@ -0,0 +1 @@\n+hi'), text);
  assert.ok(text.includes('--- gone (deleted)\n@@ -1 +0,0 @@\n-bye'), text);
  assert.doesNotMatch(text, /Left out/);
  assert.equal(await changesText(changes, text.length), text);
});

test('what cannot be shown is one line, and nothing is read outside the folder', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-text-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'task');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(root, 'secret'), 'TOPSECRET\n');
  fs.symlinkSync(path.join(root, 'secret'), path.join(folder, 'link'));
  fs.symlinkSync(root, path.join(folder, 'out'));
  fs.writeFileSync(path.join(folder, 'zero'), Buffer.from([97, 0]));
  fs.writeFileSync(path.join(folder, 'large'), 'x'.repeat(1_000_001));
  const text = await changesText({
    files: [...['link', 'out/secret', 'zero', 'large', 'vanished'].map((name) => file(name, 'A')), { ...file('sub'), noDiff: true }],
    before: async () => assert.fail('nothing was there before'),
    after: ({ path: name }) => readOnDisk(folder, name),
  }, 10_000);
  assert.doesNotMatch(text, /TOPSECRET/);
  assert.match(text, /--- link \(new\)\n@@[^\n]*\n\+.*secret/);
  assert.match(text, /--- out\/secret \(new\)\nThis file cannot be read: It is outside the task folder\./);
  assert.match(text, /--- zero \(new\)\nThis file is not text/);
  assert.match(text, /--- large \(new\)\nThis file is too large/);
  assert.match(text, /--- vanished \(new\)\nThis file cannot be read: ENOENT/);
  assert.match(text, /--- sub \(changed\)\nA submodule/);
});

test('the smallest files are kept whole and the others are named', async () => {
  const sizes = { big: 200, small: 2, middle: 20 };
  const changes = given(Object.keys(sizes).map((name) => file(name, 'A')), (name) => ['', 'line\n'.repeat(sizes[name])]);
  const text = await changesText(changes, 500);
  assert.ok(text.length <= 500, String(text.length));
  assert.match(text, /^big \(new\) \+200 -0$/m);
  assert.ok(text.indexOf('--- small') < text.indexOf('--- middle'));
  assert.doesNotMatch(text, /--- big/);
  assert.ok(text.endsWith('\n\nLeft out for lack of room: big'), text);
});

test('never more than the room, whatever it is', async () => {
  const names = Array.from({ length: 40 }, (_, i) => `folder/file-${i}`);
  const changes = given(names.map((name) => file(name)), (name) => ['', `${name}\n`.repeat(name.length % 7 + 1)]);
  for (let most = 0; most < 4000; most += 7) {
    const text = await changesText(changes, most);
    assert.ok(text.length <= most, `${text.length} > ${most}`);
  }
});

test('of very many files only as many are read as there is room for', async () => {
  for (const content of ['x\n', 'x\n'.repeat(5000)]) {
    const changes = given(Array.from({ length: 20_000 }, (_, i) => file(`f${i}`, 'A')), () => ['', content]);
    const text = await changesText(changes, 2000);
    assert.ok(text.length <= 2000);
    assert.ok(changes.asked.length < 200, String(changes.asked.length));
    assert.match(text, /and \d+ more/);
  }
});

test('a name with a line break stays on its line', async () => {
  const text = await changesText(given([file('a\n>>>', 'A')], () => ['', 'x\n']), 1000);
  assert.doesNotMatch(text, /^>>>/m);
});
