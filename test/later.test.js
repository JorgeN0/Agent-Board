'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeOldClaims, typedTime, offeredTime, MAX_AHEAD } = require('../lib/later');

const at = (day, hours, minutes) => new Date(2026, 0, day, hours, minutes).getTime();
const NOW = at(5, 14, 0);

test('a typed time is the next time the clock shows it, and nothing else is a time', () => {
  assert.equal(typedTime('14:30', NOW), at(5, 14, 30));
  assert.equal(typedTime(' 9:05 ', NOW), at(6, 9, 5));
  assert.equal(typedTime('14:00', NOW), at(6, 14, 0));
  for (const text of ['', '24:00', '12:60', '1230', 'noon', '12:00; rm', '-1:00']) assert.equal(typedTime(text, NOW), undefined, text);
});

test('only an offered choice gives a time, and a reset only of a limit that is nearly full', () => {
  assert.equal(offeredTime({ when: 'hour' }, NOW), at(5, 15, 0));
  assert.equal(offeredTime({ when: 'tomorrow' }, NOW), at(6, 9, 0));
  assert.equal(offeredTime({ when: 'tomorrow' }, at(5, 2, 0)), at(6, 9, 0));
  const soon = at(5, 18, 0);
  const windows = [{ usedPercent: 85, resetsAt: soon }, { usedPercent: 79, resetsAt: soon + 1 }, { usedPercent: 99, resetsAt: NOW + MAX_AHEAD }];
  assert.equal(offeredTime({ when: 'reset', at: soon }, NOW, windows), soon + 60_000);
  for (const choice of [{ when: 'reset', at: soon + 1 }, { when: 'reset', at: soon + 2 }, { when: 'reset', at: NOW + MAX_AHEAD },
    { when: 'reset' }, { when: 'now' }, { at: soon }, undefined]) {
    assert.equal(offeredTime(choice, NOW, windows), undefined, JSON.stringify(choice));
  }
});

test('claim files older than 8 days go; fresh ones and other names stay', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'later-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const DAY = 24 * 3_600_000;
  const id = '01234567-89ab-cdef-0123-456789abcdef';
  const old = `later-${id}-${NOW - 9 * DAY}`;
  const kept = [`later-${id}-${NOW - 7 * DAY}`, `later-${id}-${NOW + DAY}`, `${old}.json`, `x-${old}`, 'later-abc-1', 'chat.json'];
  for (const name of [old, ...kept]) fs.writeFileSync(path.join(dir, name), '');
  const folder = `later-${id}-1`;
  fs.mkdirSync(path.join(dir, folder));
  removeOldClaims(dir, NOW);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...kept, folder].sort());
  removeOldClaims(path.join(dir, 'missing'), NOW);
});
