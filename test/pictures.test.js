'use strict';

// Screenshots in the message boxes of the page: how they get in, and how they are seen.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPage } = require('./preview/dom');

const about = { models: [{ id: 'default', label: 'Default' }, { id: 'small', label: 'Small', images: false }], modes: [{ id: 'ask' }] };
const task = { name: 'fix', branch: 'claude/fix', agent: 'claude', agentLabel: 'Claude', isReview: false };
const MB = 1024 * 1024;

function open(more = {}) {
  const page = createPage();
  page.host({ type: 'init', place: 'sideBar', key: 'k', task, events: [], about, ...more });
  return page;
}
const image = (more) => ({ name: 'image.png', type: 'image/png', size: 10, ...more });
const paste = (page, files, words = '', node = page.$('#input')) => node.dispatch('paste', {
  clipboardData: { files, getData: (type) => (type === 'text/plain' ? words : '') },
});
const drop = (page, files, node) => node.dispatch('drop', { dataTransfer: { files, types: ['Files'] } });
const thumbs = (page, of = '') => page.$$(`#${of}thumbs img`).length;
const settle = () => new Promise(setImmediate);

test('a pasted picture gets in, and words that come with it are pasted too', () => {
  const page = open();
  assert.equal(paste(page, [image()]).defaultPrevented, true);
  // An office program: the words go into the box as usual.
  assert.equal(paste(page, [image()], 'Total 42').defaultPrevented, false);
  // A copied file: its address is not words to keep.
  assert.equal(paste(page, [image({ name: 'shot.png' })], '/home/me/shot.png').defaultPrevented, true);
  assert.equal(thumbs(page), 3);
  // Words alone are left to the box.
  assert.equal(paste(page, [], 'hello').defaultPrevented, false);
});

test('a file without a type is known by its name', () => {
  const page = open();
  paste(page, [image({ name: 'Shot.JPEG', type: '' }), image({ name: 'notes.txt', type: '' })]);
  assert.equal(thumbs(page), 1);
  assert.match(page.$('#thumbs img').src, /^data:image\/jpeg;base64,/);
  assert.match(page.$('#refused').textContent, /notes\.txt/);
});

test('a drop anywhere counts for the box that is on the page', () => {
  const page = open();
  drop(page, [image()], page.$('#log'));
  assert.equal(thumbs(page), 1);
  assert.equal(thumbs(page, 'start-'), 0);
  drop(page, [image()], page.$('#changes')); // It covers the box.
  assert.equal(thumbs(page), 1);
  page.host({ type: 'init', place: 'sideBar', key: '', events: [], about: {} });
  drop(page, [image()], page.$('#tasks'));
  paste(page, [image()], '', page.document.body);
  assert.equal(thumbs(page, 'start-'), 2);
  assert.equal(thumbs(page), 0);
});

test('a picture is shown large with a click, and Escape goes back without stopping the agent', () => {
  const page = open({ events: [{ type: 'busy', busy: true }] });
  paste(page, [image({ name: '<img onerror=x>\u202e.png' })]);
  const view = page.$('#thumbs button');
  assert.match(view.getAttribute('aria-label'), /^Show <img onerror=x>.*large$/);
  assert.ok(!view.getAttribute('aria-label').includes('\u202e'));
  view.focus();
  view.click();
  assert.equal(page.$('.viewer').getAttribute('role'), 'dialog');
  assert.equal(page.$('.viewer img').src, page.$('#thumbs img').src);
  assert.equal(page.document.activeElement.textContent, 'Back');
  const sent = page.sent.length;
  page.key('Escape');
  assert.equal(page.$('.viewer'), null);
  assert.equal(page.document.activeElement, view);
  assert.equal(page.sent.length, sent);
  // Another chat takes the picture along.
  view.click();
  page.host({ type: 'init', place: 'sideBar', key: 'other', task, events: [], about });
  assert.equal(page.$('.viewer'), null);
});

/** A browser that can read and redraw pictures. `made` is what a canvas gives for each type. */
function drawing(page, made) {
  const drawn = [];
  page.window.createImageBitmap = async (file) => {
    if (file.broken) throw new Error('no picture');
    return { width: file.width ?? 100, height: file.height ?? 100 };
  };
  const create = page.document.createElement;
  page.document.createElement = (tag) => {
    const node = create(tag);
    if (tag !== 'canvas') return node;
    node.getContext = () => ({ drawImage: () => drawn.push([node.width, node.height]), fillRect: () => drawn.push('white') });
    node.toBlob = (done, type) => done({ type, size: made[type] });
    return node;
  };
  return drawn;
}

test('a picture that is too large is made smaller, as PNG if that fits', async () => {
  const page = open();
  const drawn = drawing(page, { 'image/png': MB, 'image/jpeg': MB });
  page.type('look', page.$('#input'));
  paste(page, [image({ size: 9 * MB, width: 5152, height: 2000 })]);
  // Until it is there, nothing is sent.
  assert.equal(page.$('#send').disabled, true);
  assert.match(page.$('#thumbs').textContent, /Reading/);
  await settle();
  assert.deepEqual(drawn, [[2576, 1000]]);
  assert.match(page.$('#thumbs').textContent, /Made smaller to fit/);
  page.key('Enter');
  assert.match(page.last().images[0].name, /image\.png/);
  assert.equal(page.last().images[0].mime, 'image/png');
});

test('JPEG when PNG stays too large; small ones and GIFs are not redrawn; broken ones are refused', async () => {
  const page = open();
  const drawn = drawing(page, { 'image/png': 6 * MB, 'image/jpeg': MB });
  paste(page, [image({ width: 9000, height: 100 })]);
  await settle();
  assert.deepEqual(drawn, [[2576, 29], 'white']);
  assert.match(page.$('#thumbs img').src, /^data:image\/jpeg;/);
  paste(page, [image({ name: 'small.png' }), image({ name: 'move.gif', type: 'image/gif', width: 9000 })]);
  await settle();
  assert.equal(drawn.length, 2);
  assert.equal(thumbs(page), 3);
  paste(page, [image({ name: 'bad.png', broken: true }), image({ name: 'big.gif', type: 'image/gif', size: 6 * MB })]);
  assert.match(page.$('#refused').textContent, /big\.gif.*at most 5 MB/);
  await settle();
  assert.match(page.$('#refused').textContent, /"bad\.png" could not be read/);
  assert.equal(thumbs(page), 3);
});

test('only a picture over 3.75 MB is made smaller, also one under the 5 MB that may be sent', async () => {
  const page = open();
  const drawn = drawing(page, { 'image/png': MB });
  paste(page, [image({ name: 'fits.png', size: 3.75 * MB })]);
  await settle();
  assert.deepEqual(drawn, []);
  assert.doesNotMatch(page.$('#thumbs').textContent, /Made smaller/);
  paste(page, [image({ name: 'over.png', size: 3.75 * MB + 1 })]);
  await settle();
  assert.equal(drawn.length, 1);
  assert.match(page.$('#thumbs').textContent, /Made smaller to fit/);
});

test('a task cannot start while its picture is being read', async () => {
  const page = createPage();
  page.host({ type: 'init', place: 'sideBar', key: '', events: [], about: {} });
  drawing(page, {});
  page.type('look', page.$('#start-input'));
  paste(page, [image()], '', page.$('#start-input'));
  assert.equal(page.$('#start-go').disabled, true);
  await settle();
  assert.equal(page.$('#start-go').disabled, false);
});

test('pictures stay when the model cannot see them, and the page says so before sending', () => {
  const page = open({ options: { model: 'small' } });
  // Those of a waiting message come back into the box whatever the model is now.
  page.host({ type: 'insert', key: 'k', text: 'again', images: [{ name: 'a.png', mime: 'image/png', data: 'QUJD' }] });
  assert.equal(thumbs(page), 1);
  assert.equal(page.$('#hint').textContent, 'This model cannot look at images.');
  // A program that takes none at all says it without a list of models.
  const none = open();
  none.event({ type: 'about', models: [], modes: [], images: false });
  paste(none, [image()]);
  assert.match(none.$('#refused').textContent, /cannot look at images/);
});
