'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { lineDiff } = require('../lib/line-diff');

const text = (lines) => lines.map((line) => `${line}\n`).join('');

test('shows what was added, removed and changed, with line numbers', () => {
  assert.equal(lineDiff('a\nb\n', 'a\nb\n'), '');
  assert.equal(lineDiff('', 'a\n'), '@@ -0,0 +1 @@\n+a');
  assert.equal(lineDiff('a\n', ''), '@@ -1 +0,0 @@\n-a');
  assert.equal(lineDiff('a\nb\nc\n', 'a\nB\nc\n'), '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c');
  const far = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const changed = far.with(1, 'two').with(27, 'late');
  assert.equal(lineDiff(text(far), text(changed)).match(/^@@.*@@$/gm).join(' '), '@@ -1,5 +1,5 @@ @@ -25,6 +25,6 @@');
});

test('git can apply it, whatever the change', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-diff-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  let seed = 7;
  const random = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 100; round += 1) {
    const before = Array.from({ length: random(80) }, () => `w${random(9)}`);
    // Every other round has few changes, far from each other.
    const after = before.flatMap((line) => [[], [`n${random(5)}`], [line, `x${random(5)}`]][random(round % 2 ? 40 : 7)] || [line]);
    if (random(4) === 0) after.unshift('first');
    const diff = lineDiff(text(before), text(after));
    if (text(before) === text(after)) { assert.equal(diff, ''); continue; }
    fs.writeFileSync(path.join(folder, 'f'), text(before));
    const name = (list, sign) => (list.length ? `${sign}/f` : '/dev/null');
    const head = before.length && after.length ? '--- a/f\n+++ b/f\n'
      : `diff --git a/f b/f\n${before.length ? 'deleted' : 'new'} file mode 100644\n--- ${name(before, 'a')}\n+++ ${name(after, 'b')}\n`;
    if (!before.length) fs.rmSync(path.join(folder, 'f'));
    execFileSync('git', ['apply', '-'], { cwd: folder, input: `${head}${diff}\n`, stdio: ['pipe', 'pipe', 'pipe'] });
    const got = fs.existsSync(path.join(folder, 'f')) ? fs.readFileSync(path.join(folder, 'f'), 'utf8') : '';
    assert.equal(got, text(after), `round ${round}:\n${diff}`);
  }
});

test('a file that changed completely is still quick', () => {
  const many = (word) => text(Array.from({ length: 20_000 }, (_, i) => `${word} ${i}`));
  const started = Date.now();
  const diff = lineDiff(many('old'), many('new'));
  assert.ok(Date.now() - started < 3000);
  assert.equal(diff.split('\n').length, 40_001);
});
