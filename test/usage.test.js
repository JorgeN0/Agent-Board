'use strict';

// Reading the use of a plan with a program's own command, from a small fake program.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readUsage } = require('../lib/usage');

/** A program that prints `output` and ends with `code`, or with `waits` stays. */
function program(t, output, { code = 0, waits = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agy');
  fs.writeFileSync(file, `#!${process.execPath}
process.stdout.write(${JSON.stringify(output)});
${waits ? 'setInterval(() => {}, 1000);' : `process.exitCode = ${code};`}
`, { mode: 0o755 });
  return { program: file, args: ['usage', '--json'], cwd: dir };
}

const FIVE = '2030-01-01T05:00:00Z';
const WEEK = '2030-01-07T00:00:00Z';
const ANSWER = JSON.stringify({ command: { data: { groups: [
  { name: 'Other Models', buckets: [{ id: 'other-5h', window: '5h', remaining_fraction: 1, reset_time: FIVE }] },
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: WEEK },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: FIVE },
  ] },
] } } });

test('the 5 hour window comes before the 7 day one, and another group\'s labels carry its name', async (t) => {
  assert.deepEqual(await readUsage(program(t, ANSWER)).done, [
    { label: '5 hours', usedPercent: 50, resetsAt: Date.parse(FIVE) },
    { label: '7 days', usedPercent: 75, resetsAt: Date.parse(WEEK) },
    { label: 'Other Models 5 hours', usedPercent: 0, resetsAt: Date.parse(FIVE) },
  ]);
});

test('an answer that is not JSON, or is empty, or comes from a program that fails, gives nothing', async (t) => {
  assert.equal(await readUsage(program(t, 'Sign in first.')).done, undefined);
  assert.equal(await readUsage(program(t, '')).done, undefined);
  assert.equal(await readUsage(program(t, ANSWER, { code: 1 })).done, undefined);
  assert.equal(await readUsage({ program: '/nowhere/agy', args: [], cwd: os.tmpdir() }).done, undefined);
});

test('an answer without any limits gives an empty list', async (t) => {
  for (const answer of ['{}', 'null', '{"command":{"data":{"groups":[null,{"buckets":"many"}]}}}']) {
    assert.deepEqual(await readUsage(program(t, answer)).done, [], answer);
  }
});

test('a cancelled read ends the program and gives nothing', async (t) => {
  const { done, cancel } = readUsage(program(t, ANSWER, { waits: true }));
  cancel();
  assert.equal(await done, undefined);
});
