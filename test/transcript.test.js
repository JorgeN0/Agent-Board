'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const transcript = require('../media/transcript');

const run = (...events) => {
  const state = transcript.create();
  for (const event of events) transcript.apply(state, event);
  return state;
};
const helpers = { type: 'helpers', helpers: [{ id: '1', name: 'Look', kind: 'agent', status: 'running', background: true }] };
const goal = { type: 'goal', goal: { text: 'pass', status: 'active' } };

test('helpers and the goal are state and no entry, and are drawn again', () => {
  const state = run(helpers, goal);
  assert.equal(state.entries.length, 0);
  const again = run(...transcript.toEvents(state));
  assert.deepEqual([again.helpers, again.goal], [helpers.helpers, goal.goal]);
});

test('a program that ends takes its helpers along, and nothing works on the goal', () => {
  const state = run(helpers, goal, { type: 'end' });
  assert.deepEqual([state.helpers, state.goal.status], [[], 'paused']);
  assert.equal(run(helpers, goal, { type: 'agent', agent: 'astra' }).goal, null);
});

test('a suggestion is never drawn again, and goes with what comes next', () => {
  const suggestion = { type: 'suggestion', text: 'Go on' };
  assert.equal(run(suggestion).suggestion, 'Go on');
  assert.ok(transcript.toEvents(run(suggestion)).every((event) => event.type !== 'suggestion'));
  for (const next of [{ type: 'user', id: 'u', text: 'a' }, { type: 'busy', busy: true }, { type: 'agent' }, { type: 'end' }]) {
    assert.equal(run(suggestion, next).suggestion, '', next.type);
  }
  assert.equal(run(suggestion, { type: 'busy', busy: false }).suggestion, 'Go on');
});
