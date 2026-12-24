'use strict';

// lib/prompts.js alone, with answers in place of the questions.

const assert = require('node:assert/strict');
const test = require('node:test');
const { createPrompts } = require('../lib/prompts');

/** `answers` are given, in order, to whatever it asks. */
function open(saved) {
  const at = { memory: new Map(saved === undefined ? [] : [['agentBoard.prompts', saved]]), answers: [], asked: [], changes: 0 };
  const answer = (question) => {
    assert.ok(at.answers.length, `unexpected question: ${question.title}`);
    at.asked.push(question);
    return at.answers.shift();
  };
  at.prompts = createPrompts({
    memory: { get: (key) => at.memory.get(key), update: (key, value) => { at.memory.set(key, value); } },
    confirm: async (title, detail, buttons = []) => answer({ title, detail, buttons }),
    pick: async (items, { title }) => {
      const label = answer({ title, items });
      return items.find((one) => one.label === label);
    },
    input: async (question) => answer(question),
    onChange: () => { at.changes += 1; },
  });
  at.names = () => at.prompts.list().map((one) => one.name);
  at.save = (text, ...answers) => {
    at.answers = answers;
    return at.prompts.receive({ name: 'save', text });
  };
  at.remove = (...answers) => {
    at.answers = answers;
    return at.prompts.receive({ name: 'remove' });
  };
  return at;
}

const many = (count) => Array.from({ length: count }, (_, i) => ({ name: `n${i}`, text: 't' }));

test('there are four to begin with, and they can be removed too', async () => {
  const at = open();
  assert.deepEqual(at.names(), ['Write tests', 'Explain this code', 'Find bugs', 'Tidy up']);
  for (const { text } of at.prompts.list()) assert.ok(text.includes('name here: .'), text);
  for (const name of at.names()) await at.remove(name);
  assert.deepEqual(at.names(), [], 'none left, and the first ones do not come back');
  await at.remove();
  assert.equal(at.asked.length, 4, 'with none left nothing is asked');
});

test('the text of the box is kept under a short name', async () => {
  const at = open([]);
  await at.save('  Check the spelling.\nAll of it.  ', '  Spelling ');
  assert.deepEqual(at.prompts.list(), [{ name: 'Spelling', text: 'Check the spelling.\nAll of it.' }]);
  assert.equal(at.changes, 1);
});

test('with an empty box it says what to do first, and a text that is too long is refused', async () => {
  const at = open([]);
  await at.save(' \n ', undefined);
  assert.equal(at.asked[0].title, 'Write the text first');
  await at.save('x'.repeat(4001), undefined);
  assert.match(at.asked[1].title, /too long/);
  for (const text of [undefined, 5, { length: 1 }, ['a']]) await at.save(text);
  assert.deepEqual([at.names(), at.changes], [[], 0]);
});

test('a name is one line of at most 40 characters', async () => {
  const at = open([]);
  await at.save('text', undefined);
  const { validate } = at.asked[0];
  assert.equal(validate('  '), 'Type a name.');
  for (const name of ['x'.repeat(41), 'a\nb', 'a\u2028b']) assert.ok(validate(name), JSON.stringify(name));
  assert.equal(validate(` ${'x'.repeat(40)} `), undefined);
  for (const name of [undefined, '', ' ', 'a\nb', 'x'.repeat(41)]) await at.save('text', name);
  assert.deepEqual(at.names(), []);
});

test('a name that is there already is replaced only if the user agrees', async () => {
  const at = open([{ name: 'Mine', text: 'old' }, { name: 'Other', text: 'o' }]);
  await at.save('new', 'mine', undefined);
  assert.equal(at.asked[1].title, 'Replace the button "Mine"?');
  assert.equal(at.prompts.list()[0].text, 'old');
  await at.save('new', 'mine', 'Replace');
  assert.deepEqual(at.prompts.list(), [{ name: 'mine', text: 'new' }, { name: 'Other', text: 'o' }]);
});

test('there are at most 30, and one of them can still be replaced', async () => {
  const at = open(many(30));
  await at.save('more', 'one more', undefined);
  assert.match(at.asked[1].title, /no room/);
  assert.equal(at.names().length, 30);
  await at.save('more', 'n3', 'Replace');
  assert.equal(at.prompts.list()[3].text, 'more');
});

test('what is stored is checked, and hostile names are only names', async () => {
  const hostile = [
    null, 5, 'x', { name: 'no text' }, { name: '', text: 't' }, { name: 'two\nlines', text: 't' },
    { name: 'x'.repeat(41), text: 't' }, { name: 'long', text: 'x'.repeat(4001) }, { name: ['a'], text: 't' },
    { name: '__proto__', text: '<img src=x onerror=alert(1)>', extra: 1 },
    { name: 'constructor', text: 't' }, { name: '<b>\u202E', text: 'a\u202Eb' }, { name: 'CONSTRUCTOR', text: 'twice' },
  ];
  const at = open(hostile);
  assert.deepEqual(at.prompts.list(), [
    { name: '__proto__', text: '<img src=x onerror=alert(1)>' }, { name: 'constructor', text: 't' }, { name: '<b>\u202E', text: 'a\u202Eb' },
  ]);
  await at.remove('__proto__');
  assert.deepEqual(at.names(), ['constructor', '<b>\u202E']);
  assert.equal(open(many(99)).names().length, 30);
  assert.equal(open({ length: 3 }).names().length, 4, 'not a list: as if nothing was stored');
  await at.prompts.receive({ name: '__proto__' });
  await at.prompts.receive({ name: 'clear', text: 'x' });
});
