'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { typedTime, offeredTime, MAX_AHEAD } = require('../lib/later');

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
