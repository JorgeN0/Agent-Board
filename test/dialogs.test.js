'use strict';

// lib/dialogs.js alone: what it sends to the page, and which answers it takes.

const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');
const { setImmediate: settle } = require('node:timers/promises');

const popups = [];
let pressedPopup; // The button the user clicks on a VS Code message.
const vscode = {
  window: {
    showInformationMessage: async (text, button) => {
      popups.push([text, button]);
      return pressedPopup;
    },
  },
};
const realLoad = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : realLoad(request, ...rest));

/** A fresh module, and a page that records what it gets. */
function open() {
  delete require.cache[require.resolve('../lib/dialogs')];
  const dialogs = require('../lib/dialogs');
  popups.length = 0;
  pressedPopup = undefined;
  const page = { there: true, visible: true, posted: [], revealed: 0 };
  dialogs.connect({
    post: (message) => (page.there ? Boolean(page.posted.push(message)) : false),
    reveal: () => { page.revealed += 1; },
    isVisible: () => page.visible,
  });
  const last = () => page.posted.at(-1);
  const answer = (value, id = last().id) => dialogs.answer({ type: 'dialog', id, value });
  return { dialogs, page, last, answer };
}

/** Whether the promise has resolved by now. */
async function watch(promise) {
  const state = { done: false };
  promise.then((value) => Object.assign(state, { done: true, value }));
  await settle();
  return async () => {
    await settle();
    return state;
  };
}

/** None of `values` does anything: no resolve and nothing sent. */
async function ignores({ page, answer }, state, values) {
  const sent = page.posted.length;
  for (const value of values) answer(value);
  assert.equal((await state()).done, false, 'an answer was taken');
  assert.equal(page.posted.length, sent);
}

const NOT_AN_ID = ['2', '-1', '00', '', 0, 1, true, undefined, {}, ['0'], '__proto__', 'constructor', 'toString', 'length'];

test('a button is chosen by its id, and nothing else counts', async () => {
  const at = open();
  const state = await watch(at.dialogs.confirm('Remove?', 'All of it.', [{ label: 'Remove', danger: true }, 'Archive'], 'Keep'));
  const message = at.last();
  assert.deepEqual(message, {
    type: 'dialog', id: message.id, kind: 'confirm', title: 'Remove?', detail: 'All of it.', cancel: 'Keep',
    buttons: [{ id: '0', label: 'Remove', danger: true }, { id: '1', label: 'Archive' }],
  });
  assert.equal(at.page.revealed, 1);
  await ignores(at, state, ['Remove', 'Keep', ...NOT_AN_ID]);
  at.answer('0', 'not-the-id');
  assert.equal((await state()).done, false);
  at.answer('1');
  assert.deepEqual(await state(), { done: true, value: 'Archive' });
});

test('null is Cancel, and without buttons the question only says something', async () => {
  const at = open();
  const state = await watch(at.dialogs.confirm('Plan usage', 'lines'));
  assert.deepEqual([at.last().buttons, at.last().cancel], [[], 'Close']);
  at.answer(null);
  assert.deepEqual(await state(), { done: true, value: undefined });
});

test('one item is picked by its id, and an array is not an item', async () => {
  const at = open();
  const items = [{ label: 'a', description: 'first', more: 1 }, { label: 'b' }];
  const state = await watch(at.dialogs.pick(items, { title: 'Which?' }));
  assert.deepEqual(at.last().items, [{ id: '0', label: 'a', detail: 'first' }, { id: '1', label: 'b', detail: undefined }]);
  await ignores(at, state, ['a', ['1'], ...NOT_AN_ID.filter((value) => value !== '1')]);
  at.answer('1');
  assert.equal((await state()).value, items[1]);
});

test('several are picked as a list, no more than allowed, and none twice', async () => {
  const at = open();
  const items = ['a', 'b', 'c'].map((label) => ({ label }));
  const state = await watch(at.dialogs.pick(items, { title: 'Which?', many: true, most: 2 }));
  await ignores(at, state, ['0', 0, {}, ['a'], ['3'], [0], ['0', 'x'], ['__proto__'], ['constructor'], ['0', '1', '2']]);
  at.answer(['1', '1', '0']);
  assert.deepEqual((await state()).value, [items[1], items[0]], 'an id that is repeated counts once');
});

test('one question at a time, and the next follows', async () => {
  const at = open();
  const first = at.dialogs.confirm('One?', '', ['Yes']);
  const second = at.dialogs.confirm('Two?', '', ['Yes']);
  assert.deepEqual(at.page.posted.map((m) => m.title), ['One?']);
  const [one] = at.page.posted;
  at.answer('0');
  assert.equal(await first, 'Yes');
  assert.deepEqual(at.page.posted.map((m) => m.title), ['One?', 'Two?']);
  const state = await watch(second);
  at.answer('0', one.id); // A late second click on the first question.
  assert.equal((await state()).done, false);
  at.answer(null);
  assert.equal((await state()).done, true);
  assert.equal(at.dialogs.showOpen(), false);
});

test('a text that is refused comes back with the reason, under the same id', async () => {
  const at = open();
  const validate = (text) => (text === 'good' ? undefined : 'Not like that.');
  const state = await watch(at.dialogs.input({ title: 'Name', prompt: 'A name.', value: 'was', validate }));
  const { id } = at.last();
  await ignores(at, state, [1, ['good'], { toString: 'good' }, undefined]);
  at.answer('bad');
  assert.deepEqual([at.last().id, at.last().error, at.last().value], [id, 'Not like that.', 'bad']);
  assert.equal((await state()).done, false);
  at.answer('good');
  assert.deepEqual(await state(), { done: true, value: 'good' });
});

test('a very long text is cut', async () => {
  const at = open();
  const typed = at.dialogs.input({ title: 'Name' });
  at.answer('x'.repeat(20_000));
  assert.equal((await typed).length, 10_000);
});

test('a page that is there again gets the open question, and what it missed once', async () => {
  const at = open();
  at.page.there = false;
  at.dialogs.confirm('One?', '', ['Yes']);
  at.dialogs.confirm('Two?', '', ['Yes']);
  at.dialogs.tell('warning', 'careful');
  assert.deepEqual(at.page.posted, []);
  at.page.there = true;
  at.dialogs.redraw();
  assert.deepEqual(at.page.posted.map((m) => m.title || m.text), ['One?', 'careful']);
  at.dialogs.redraw();
  assert.deepEqual(at.page.posted.map((m) => m.title || m.text), ['One?', 'careful', 'One?']);
});

test('the button of a short message runs once', () => {
  const at = open();
  let runs = 0;
  at.dialogs.tell('info', 'done', { label: 'Open', run: () => { runs += 1; } });
  const { id, button } = at.last();
  assert.equal(button, 'Open');
  for (const other of ['guess', '__proto__', 'constructor', undefined]) at.dialogs.pressed({ id: other });
  assert.equal(runs, 0);
  at.dialogs.pressed({ id });
  at.dialogs.pressed({ id });
  assert.equal(runs, 1);
});

test('news uses a VS Code message only while the panel is not visible', async () => {
  const at = open();
  let runs = 0;
  const button = { label: 'Open', run: () => { runs += 1; } };
  await at.dialogs.news('seen', button);
  assert.deepEqual([popups, at.last().type, at.last().text], [[], 'toast', 'seen']);
  at.page.visible = false;
  await at.dialogs.news('unseen', button);
  assert.deepEqual([popups, at.page.posted.length, runs], [[['unseen', 'Open']], 1, 0]);
  pressedPopup = 'Open';
  await at.dialogs.news('again', button);
  assert.equal(runs, 1);
});

test('news about a chat goes once the user sees that chat', async () => {
  const at = open();
  const button = { label: 'Open', run: () => assert.fail('it is gone') };
  await at.dialogs.news('one', button, 'chat 1');
  const { id } = at.last();
  await at.dialogs.news('two', { ...button, run: () => 'two' }, 'chat 2');
  const two = at.last().id;
  at.dialogs.tell('info', 'about nothing', button);
  at.dialogs.seen('chat 1');
  assert.deepEqual(at.last(), { type: 'toastGone', id });
  assert.equal(at.page.posted.filter((m) => m.type === 'toastGone').length, 1);
  assert.equal(at.dialogs.pressed({ id }), undefined);
  assert.equal(at.dialogs.pressed({ id: two }), 'two');
});

test('closing VS Code answers every question with Cancel', async () => {
  const at = open();
  const asked = [at.dialogs.confirm('One?', '', ['Yes']), at.dialogs.input({ title: 'Two' }), at.dialogs.pick([], { title: 'Three' })];
  at.dialogs.cancelAll();
  assert.deepEqual(await Promise.all(asked), [undefined, undefined, undefined]);
  assert.equal(at.dialogs.showOpen(), false);
});

test('a box for several lines says so to the page, and refuses with what is wrong', async () => {
  const { dialogs, last, answer } = open();
  const asked = dialogs.input({ title: 't', lines: true, validate: (text) => (text.includes(';') ? 'no ;' : undefined) });
  assert.equal(last().lines, true);
  answer('a; b');
  assert.equal(last().error, 'no ;');
  answer('a\nb');
  assert.equal(await asked, 'a\nb');
});
