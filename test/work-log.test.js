'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createWorkLog } = require('../lib/work-log');

const HOUR = 3_600_000;
const START = 500_000 * HOUR;

function memory(saved) {
  const map = new Map(saved === undefined ? [] : [['agentBoard.work', saved]]);
  return { map, get: (key) => structuredClone(map.get(key)), update: (key, value) => { map.set(key, structuredClone(value)); } };
}

test('steps are counted by minute and by hour, and old slots are dropped', () => {
  let time = START;
  const log = createWorkLog({ memory: memory(), now: () => time });
  log.note('claude');
  log.note('claude', 2);
  time += 60_000;
  log.note('astra');
  const minute = START / 60_000;
  assert.deepEqual(log.all(), {
    minutes: { claude: { [minute]: 3 }, astra: { [minute + 1]: 1 } },
    hours: { claude: { 500000: 3 }, astra: { 500000: 1 } },
  });
  time += 25 * HOUR;
  assert.deepEqual(log.all().minutes, {});
  assert.deepEqual(Object.keys(log.all().hours), ['claude', 'astra']);
  time += 7 * 24 * HOUR;
  assert.deepEqual(log.all(), { minutes: {}, hours: {} });
  log.dispose();
});

test('a saved value that makes no sense is ignored', () => {
  for (const saved of ['text', 7, null, [], { minutes: 5, hours: 'x' }, { minutes: { claude: 'no' }, hours: { claude: null } }]) {
    const log = createWorkLog({ memory: memory(saved), now: () => START });
    assert.deepEqual(log.all(), { minutes: {}, hours: {} });
  }
  const log = createWorkLog({
    memory: memory({ hours: { claude: { 500000: 2, soon: 1, 499999: 'many', 499998: -1 }, 'a name': { 500000: 1 } } }),
    now: () => START,
  });
  assert.deepEqual(log.all().hours, { claude: { 500000: 2 } });
});

test('what changed is taken once, with the whole number', () => {
  const log = createWorkLog({ memory: memory({ minutes: {}, hours: { claude: { 500000: 4 } } }), now: () => START });
  assert.deepEqual(log.takeChanged(), { minutes: {}, hours: {} });
  log.note('claude');
  assert.deepEqual(log.takeChanged(), { minutes: { claude: { [START / 60_000]: 1 } }, hours: { claude: { 500000: 5 } } });
  assert.deepEqual(log.takeChanged(), { minutes: {}, hours: {} });
  log.dispose();
});

test('it is saved at most every 10 seconds, and when it is disposed of', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved = memory();
  const log = createWorkLog({ memory: saved, now: () => START });
  log.note('claude');
  t.mock.timers.tick(9000);
  log.note('claude');
  assert.equal(saved.map.size, 0);
  t.mock.timers.tick(1000);
  assert.deepEqual(saved.map.get('agentBoard.work').hours, { claude: { 500000: 2 } });
  log.note('claude');
  log.dispose();
  assert.deepEqual(saved.map.get('agentBoard.work').hours, { claude: { 500000: 3 } });
  log.note('claude'); // Nothing counts any more.
  assert.deepEqual(createWorkLog({ memory: saved, now: () => START }).all().hours, { claude: { 500000: 3 } });
});
