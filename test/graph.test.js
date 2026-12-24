'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RANGES, binned, timeOf, ceiling, curve, apart } = require('../media/graph');

const MINUTE = 60_000;
const [hour, day, week] = RANGES;
const now = 29_000_000 * MINUTE + 20_000;
const minute = Math.floor(now / MINUTE);

test('every step of the shown time is counted once, and nothing older or later', () => {
  const steps = { [minute]: 3, [minute - 1]: 2, [minute - 2]: 1, [minute - 59]: 4, [minute - 60]: 50, [minute + 1]: 70 };
  const slots = binned(steps, hour, now);
  assert.equal(slots.length, 30);
  assert.deepEqual([slots.at(-1), slots.at(-2), slots[0]], [5, 1, 4]);
  assert.equal(slots.reduce((sum, one) => sum + one, 0), 10);

  const long = Object.fromEntries(Array.from({ length: 3000 }, (_, back) => [minute - back, 1]));
  assert.deepEqual(new Set(binned(long, day, now)), new Set([60]), 'an hour in each slot of a day');
  assert.equal(week.slot * week.count, 7 * 24, 'a week of hours');
});

test('an agent without steps, or with nonsense from the host, is a quiet line', () => {
  for (const steps of [undefined, {}, { x: 4 }, { [minute]: -3 }, { [minute]: 'many' }]) {
    assert.deepEqual(new Set(binned(steps, hour, now)), new Set([0]));
  }
});

test('the time of a slot fits what is counted in it, and never lies in the future', () => {
  for (const range of RANGES) {
    const at = Math.floor(now / range.unit);
    for (const i of [0, 7, range.count - 1]) {
      const [from, to] = timeOf(i, range, now);
      const inside = Math.floor(from / range.unit);
      assert.equal(binned({ [inside]: 1 }, range, now)[i], 1, `${range.id}, slot ${i}`);
      assert.equal(binned({ [inside + range.slot - 1]: 1 }, range, now)[i], 1);
      assert.ok(from < to && to <= now && inside <= at);
    }
  }
});

test('the top of the graph is a round number that no line reaches over', () => {
  for (let most = 0; most < 5000; most += 1) assert.ok(ceiling(most) >= most && Number.isInteger(ceiling(most)), String(most));
  assert.deepEqual([0, 1, 4, 5, 7, 11, 16, 99, 101, 1400].map(ceiling), [4, 4, 4, 5, 8, 15, 20, 100, 150, 1500]);
});

test('the line never goes above or below the points it connects', () => {
  let seed = 7;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  for (let round = 0; round < 200; round += 1) {
    const ys = Array.from({ length: 30 }, () => (random() < 0.4 ? 85 : Math.round(random() * 85)));
    const pieces = curve(ys, 9).split('C').slice(1).map((piece) => piece.split(' ').map(Number));
    assert.equal(pieces.length, 29);
    pieces.forEach(([x1, y1, x2, y2, x, y], i) => {
      const [low, high] = [Math.min(ys[i], ys[i + 1]) - 0.02, Math.max(ys[i], ys[i + 1]) + 0.02];
      assert.ok([y1, y2, y].every((one) => one >= low && one <= high), `${ys[i]} to ${ys[i + 1]}: ${y1} ${y2}`);
      assert.ok(x1 < x2 && x2 < x);
    });
  }
});

test('labels at the ends keep apart and stay inside', () => {
  for (const ys of [[80, 80, 80, 80], [0, 0, 1, 2], [70, 10, 72, 40], [30], []]) {
    const places = apart(ys, 17, 75);
    const sorted = [...places].sort((a, b) => a - b);
    assert.ok(sorted.every((y, i) => y >= 0 && y <= 75 && (i === 0 || y - sorted[i - 1] >= 17)), String(places));
  }
  assert.deepEqual(apart([70, 10, 40], 17, 75), [70, 10, 40], 'labels with room stay where their line ends');
});
