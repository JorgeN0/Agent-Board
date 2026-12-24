'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parse, parseStreaming, parseInline, visible } = require('../media/markdown');
const transcript = require('../media/transcript');
const { createPage } = require('./preview/dom');

const text = (value) => ({ type: 'text', text: value });
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('inline marks', () => {
  assert.deepEqual(parseInline('a **b** *c* `d*e`'), [
    text('a '), { type: 'strong', children: [text('b')] }, text(' '),
    { type: 'em', children: [text('c')] }, text(' '), { type: 'code', text: 'd*e' },
  ]);
  assert.deepEqual(parseInline('***x***'), [{ type: 'strong', children: [{ type: 'em', children: [text('x')] }] }]);
  assert.deepEqual(parseInline('snake_case_name, 2 * 3 * 4, \\*no\\*'), [text('snake_case_name, 2 * 3 * 4, *no*')]);
  assert.deepEqual(parseInline('a\nb'), [text('a'), { type: 'br' }, text('b')]);
});

test('only web addresses are links, and raw HTML is text', () => {
  assert.deepEqual(parseInline('[d](https://x.test/a_(b))'), [{ type: 'link', href: 'https://x.test/a_(b)', children: [text('d')] }]);
  assert.deepEqual(parseInline('see https://x.test/y.'), [
    text('see '), { type: 'link', href: 'https://x.test/y', children: [text('https://x.test/y')] }, text('.'),
  ]);
  for (const source of ['[a](javascript:alert(1))', '[a](command:x)', '[a](file:///etc/passwd)', '<img src=x onerror=y>']) {
    assert.deepEqual(parseInline(source), [text(source)]);
  }
});

test('blocks', () => {
  const tree = parse('# T #\n\n> q\n\n---\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n\n- [x] one\n  - two\n- [ ] three\n\n3. c');
  assert.deepEqual(tree.map((b) => b.type), ['heading', 'quote', 'hr', 'table', 'list', 'list']);
  assert.deepEqual(tree[0].children, [text('T')]);
  assert.deepEqual(tree[3].align, ['left', 'right']);
  assert.deepEqual(tree[4].items.map((i) => i.task), [true, false]);
  assert.equal(tree[4].items[0].children[1].type, 'list');
  assert.equal(tree[5].start, 3);
});

test('fenced code, finished or still streaming', () => {
  assert.deepEqual(parse('```js\n**a**\n```'), [{ type: 'code', lang: 'js', text: '**a**', open: false }]);
  assert.deepEqual(parse('```\n<b>\n\n- x'), [{ type: 'code', lang: '', text: '<b>\n\n- x', open: true }]);
});

test('200 kB of odd input is quick', () => {
  const pieces = ['*', '**a ', '_a ', '`', '`` ` ', '[', '](', '[a](', '> ', '- ', '  ', '|', '# ', ' ', '~', '\\', '\n', 'http://a)', '*a **'];
  const cases = pieces.map((p) => p.repeat(Math.ceil(2e5 / p.length)));
  cases.push(`a${' '.repeat(2e5)}b`, `# ${' '.repeat(2e5)}x`, `- a\n${'\n'.repeat(2e5)}b`, `|a|\n|-|\n${'|b|\n'.repeat(5e4)}`);
  cases.push(Array.from({ length: 600 }, (_, i) => `${' '.repeat(i)}- x`).join('\n'));
  for (const source of cases) {
    const start = performance.now();
    parse(source);
    const took = performance.now() - start;
    assert.ok(took < 700, `${JSON.stringify(source.slice(0, 12))} took ${Math.round(took)} ms`);
  }
});

const run = (...events) => {
  const state = transcript.create();
  for (const event of events) transcript.apply(state, event);
  return state;
};

test('events with the same type and id are one entry', () => {
  const state = run(
    { type: 'text', id: '1', delta: 'He' },
    { type: 'tool', id: '1', kind: 'command', title: 'x', status: 'running' },
    { type: 'text', id: '1', delta: 'llo' },
    { type: 'output', id: '1', delta: 'a' },
    { type: 'output', id: '1', delta: 'b'.repeat(30000) },
    { type: 'output', id: 'unknown', delta: 'c' },
    { type: 'tool', id: '1', status: 'done' },
  );
  assert.equal(state.entries.length, 2);
  assert.equal(state.entries[0].text, 'Hello');
  assert.equal(state.entries[1].status, 'done');
  assert.equal(state.entries[1].title, 'x');
  assert.equal(state.entries[1].output.length, 20000);
  transcript.apply(state, { type: 'text', id: '1', text: 'Whole' });
  assert.equal(state.entries[0].text, 'Whole');
});

test('thinking, plan, questions and the end', () => {
  const state = run(
    { type: 'busy', busy: true },
    { type: 'thinking', id: 'a', delta: 'hm' },
    { type: 'plan', steps: [] },
    { type: 'plan', steps: [{ text: 's', status: 'done' }] },
    { type: 'ask', id: 'q', title: 't', choices: [] },
    { type: 'turn', status: 'done' },
  );
  assert.deepEqual(state.entries.map((e) => e.type), ['thinking', 'plan', 'ask']);
  assert.equal(state.entries[0].done, true);
  assert.equal(state.entries[1].steps.length, 1);
  assert.equal(transcript.openAsks(state).length, 1);
  transcript.apply(state, { type: 'asked', id: 'q', choice: 'deny' });
  assert.equal(transcript.openAsks(state).length, 0);
  transcript.apply(state, { type: 'end', error: 'gone' });
  assert.deepEqual([state.ended, state.busy, state.endError], [true, false, 'gone']);
});

test('each turn keeps its own plan, also after a replay', () => {
  const plan = (step) => ({ type: 'plan', steps: [{ text: step, status: 'active' }] });
  const first = run({ type: 'user', text: '1' }, plan('a'), { type: 'turn', status: 'done' }, { type: 'user', text: '2' }, plan('b'));
  const again = run(...transcript.toEvents(first));
  transcript.apply(again, plan('c'));
  assert.deepEqual(again.entries.filter((e) => e.type === 'plan').map((e) => e.steps[0].text), ['a', 'c']);
});

test('thinking that was under way still ends after a replay', () => {
  const live = run({ type: 'busy', busy: true }, { type: 'thinking', id: 't', delta: 'hm' });
  const again = run(...transcript.toEvents(live));
  transcript.apply(again, { type: 'text', id: 'a', delta: 'x' });
  assert.equal(again.entries[0].done, true);
});

test('a question nobody answered is not called denied', () => {
  const state = run({ type: 'ask', id: 'q', title: 't', choices: [] }, { type: 'ask', id: 'r', title: 'u', choices: [] });
  assert.deepEqual(transcript.openAsks(state).map((a) => a.id), ['q', 'r']);
  transcript.settle(state);
  assert.deepEqual(state.entries.map((e) => e.choice), ['none', 'none']);
  assert.deepEqual(transcript.openAsks(run(...transcript.toEvents(state))), []);
});

test('characters that cannot be seen are written out', () => {
  assert.equal(visible('a\u202Eb\u200Bc\u001B\r\n\td'), 'a\\u202Eb\\u200Bc\\u001B\n\td');
});

test('a huge table is shown as text, quickly', () => {
  const wide = `${'|a'.repeat(12000)}|\n${'|-'.repeat(12000)}|\n${'|b|\n'.repeat(12000)}`;
  const long = `|a|b|\n|-|-|\n${'|*c*|`d`|\n'.repeat(9000)}`;
  for (const source of [wide, long]) {
    const start = performance.now();
    assert.equal(parse(source)[0].type, 'code');
    assert.ok(performance.now() - start < 100);
  }
});

test('parsing only the unfinished end of a streaming text gives the same blocks', () => {
  const source = '# T\r\n\r\ntext\n\n- a\n\n- b\n\n  more\n\n1. c\n\n2. d\n\n```js\nx\n\ny\n```\n\n> q\n\n- ```\n  in\n\n  list\n  ```\n\n  ~~~\n\nz\n~~~\n\n|a|\n|-|\n|1|\n\nend\n';
  for (const step of [1, 3, 7]) {
    let finished = [];
    let from = 0;
    for (let to = step; to < source.length + step; to += step) {
      const text = source.slice(0, to);
      const { blocks, done, length } = parseStreaming(text.slice(from));
      assert.deepEqual([...finished, ...blocks], parse(text), JSON.stringify(text));
      finished = [...finished, ...blocks.slice(0, done)];
      from += length;
    }
    assert.ok(from > source.length / 2);
  }
});

test('the page never builds HTML from text, and the preview has the real body', () => {
  const scripts = JSON.parse(read('media/scripts.json'));
  const preview = read('test/preview/index.html');
  for (const file of scripts) {
    assert.doesNotMatch(read(`media/${file}`), /innerHTML|outerHTML|insertAdjacentHTML|\beval\(/);
    assert.ok(preview.includes(`../../media/${file}`), file);
  }
  assert.doesNotMatch(read('media/chat-body.html'), /<script|\sstyle=|\son\w+=/);
  assert.ok(preview.includes(read('media/chat-body.html')));
});

test('no fixed width in the style sheet can stick out of a narrow panel', () => {
  const css = read('media/chat.css');
  for (const [all, size] of css.matchAll(/(?<![-\w(])(?:min-)?width:\s*(\d+)px/g)) assert.ok(Number(size) <= 64, all);
  assert.doesNotMatch(css, /(?<![-\w])(?:min-)?width:\s*\d{3,}(?:em|ch|rem)/);
});

test('new events: kept for the page, and only options and the queue are replayed', () => {
  const state = run(
    { type: 'user', id: 'u', text: 'a' },
    { type: 'user', id: 'u', text: 'a', checkpoint: 'c' },
    { type: 'options', mode: 'plan' },
    { type: 'about', models: [], modes: [], commands: [] },
    { type: 'limits', windows: [] },
    { type: 'queue', items: [{ id: '1', text: 'next' }] },
  );
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].checkpoint, 'c');
  const again = run(...transcript.toEvents(state));
  assert.deepEqual(again.options, { model: null, effort: null, mode: 'plan' });
  assert.equal(again.queue.length, 1);
  assert.equal(again.about, null);
});

// ---------------------------------------------------------------- The page, in a stand-in browser

const about = {
  models: [{ id: 'default', label: 'Default', efforts: ['low', 'high'], defaultEffort: 'high' }, { id: 'small', label: 'Small', images: false }],
  modes: [{ id: 'ask' }, { id: 'plan' }, { id: 'edits' }, { id: 'auto' }],
  commands: [...Array.from({ length: 200 }, (_, i) => ({ name: `cmd${i}`, detail: 'd' })), { name: '$skill' }],
};
const task = { name: 'fix', branch: 'claude/fix', agent: 'claude', agentLabel: 'Claude', isReview: false };

function open(more = {}) {
  const page = createPage();
  page.host({ type: 'init', place: 'sideBar', key: 'k', task, events: [], about, ...more });
  return page;
}
const image = (name = 'a.png', type = 'image/png', size = 10) => ({ name, type, size });
const paste = (page, files, node = page.$('#input')) => node.dispatch('paste', { clipboardData: { files } });

test('the start page makes a new task, with both agents and no model', () => {
  const page = createPage();
  const codex = { modes: [{ id: 'ask' }, { id: 'plan' }, { id: 'auto' }], models: [{ id: 'm', label: 'M' }] };
  page.host({ type: 'init', place: 'sideBar', key: '', events: [], about: { claude: about, astra: codex } });
  assert.equal(page.$('#start').hidden, false);
  assert.equal(page.$('#start-go').disabled, true);
  assert.equal(page.$('#start-model').hidden, false);
  page.$('#who-both').click();
  assert.equal(page.$('#start-model').hidden, true);
  page.$('#start-mode').click();
  assert.deepEqual(page.$$('#start-menu .itemlabel').map((n) => n.textContent), ['Ask', 'Plan', 'Auto']);
  page.$$('#start-menu .menuitem')[1].click();
  page.type('Fix the form', page.$('#start-input'));
  paste(page, [image()], page.$('#start-input'));
  page.key('Enter');
  assert.deepEqual(page.last(), {
    type: 'newTask', key: '', text: 'Fix the form', agent: 'both',
    options: { model: null, effort: null, mode: 'plan' },
    images: [{ name: 'a.png', mime: 'image/png', data: 'QUJD' }],
  });
  page.host({ type: 'notSent', key: '', text: 'Fix the form' });
  assert.equal(page.$('#input').value, '');
  page.key('Enter', {}, page.$('#start-input'));
  // The text stays until a chat takes the page's place.
  assert.equal(page.$('#start-input').value, 'Fix the form');
  page.host({ type: 'init', place: 'sideBar', key: 'k', task, events: [] });
  page.host({ type: 'init', place: 'sideBar', key: '', events: [] });
  assert.equal(page.$('#start-input').value, '');
});

test('the mode and model menus work by keyboard, and Shift+Tab changes the mode', () => {
  const page = open();
  page.event({ type: 'busy', busy: true });
  const mode = page.$('#mode');
  mode.click();
  assert.equal(page.document.activeElement.textContent.startsWith('Ask'), true);
  page.key('ArrowUp');
  page.key('Enter');
  assert.deepEqual(page.last(), { type: 'setOptions', key: 'k', options: { model: null, effort: null, mode: 'auto' } });
  assert.equal(mode.dataset.mode, 'auto');
  assert.equal(page.document.activeElement, mode);
  assert.equal(page.$('.menu'), null);

  mode.click();
  const before = page.sent.length;
  assert.equal(page.key('Escape').defaultPrevented, true);
  assert.equal(page.$('.menu'), null);
  assert.equal(page.sent.length, before, 'Escape in a menu does not stop the agent');

  assert.equal(page.key('Tab', { shiftKey: true }, page.$('#input')).defaultPrevented, true);
  assert.equal(page.last().options.mode, 'ask');

  page.$('#model').click();
  const effort = page.$$('.menuitem').find((n) => n.textContent === 'Low');
  effort.focus();
  page.key('Enter');
  assert.equal(page.last().options.effort, 'low');
  assert.equal(page.$('#model').textContent, 'Default · Low');
  page.event({ type: 'options', model: 'small', effort: null, mode: 'plan' });
  assert.deepEqual([page.$('#model').textContent, mode.textContent], ['Small', 'Plan']);
});

test('the / list has Agent Board first, at most 50, and picks with Tab or Enter', () => {
  const page = open();
  page.type('/');
  const labels = () => page.$$('#suggestions .itemlabel').map((n) => n.textContent);
  assert.equal(labels().length, 50);
  assert.deepEqual(labels().slice(0, 7), ['/new', '/model', '/plan', '/compact', '/history', '/export', '/review']);
  page.type('/pla');
  page.key('Enter');
  assert.equal(page.last().options.mode, 'plan');
  assert.equal(page.$('#input').value, '');
  page.type('/cmd19');
  page.key('ArrowDown');
  page.key('Tab');
  assert.equal(page.$('#input').value, '/cmd190 ');
  assert.equal(page.$('#suggestions'), null);
  page.type('/skil');
  page.key('Enter');
  assert.equal(page.$('#input').value, '$skill ');
});

test('@ asks for files, and an old answer is ignored', () => {
  const page = open();
  page.type('look at @lo');
  page.tick();
  const first = page.last();
  assert.deepEqual([first.type, first.query], ['complete', 'lo']);
  page.type('look at @log');
  page.tick();
  const second = page.last();
  assert.notEqual(second.seq, first.seq);
  const items = [{ label: 'login.js', insert: '@src/login.js' }];
  page.host({ type: 'completions', key: 'k', seq: first.seq, items });
  assert.equal(page.$('#suggestions'), null);
  page.host({ type: 'completions', key: 'k', seq: second.seq, items });
  page.key('Enter');
  assert.equal(page.$('#input').value, 'look at @src/login.js ');
});

test('images: at most 5, at most 5 MB, only pictures, and they go with the message', () => {
  const page = open();
  const refused = page.$('#refused');
  paste(page, [image('doc.pdf', 'application/pdf')]);
  assert.match(refused.textContent, /Only PNG, JPEG, GIF and WebP/);
  paste(page, [image('big.png', 'image/png', 6 * 1024 * 1024)]);
  assert.match(refused.textContent, /at most 5 MB/);
  paste(page, Array.from({ length: 6 }, (_, i) => image(`${i}.png`)));
  assert.match(refused.textContent, /At most 5 images/);
  assert.equal(page.$$('#thumbs img').length, 5);
  page.$('#thumbs button').click();
  assert.equal(page.$$('#thumbs img').length, 4);
  page.$('#composer').dispatch('drop', { dataTransfer: { files: [image('d.webp', 'image/webp')], types: ['Files'] } });
  page.type('see these');
  page.key('Enter');
  assert.equal(page.last().images.length, 5);
  assert.equal(page.$$('#thumbs img').length, 0);
  page.host({ type: 'notSent', key: 'k', text: 'see these' });
  assert.equal(page.$$('#thumbs img').length, 5);
  page.event({ type: 'options', model: 'small' });
  paste(page, [image()]);
  assert.match(refused.textContent, /cannot look at images/);
});

test('waiting messages can be edited, removed and sent now', () => {
  const page = open({ events: [{ type: 'queue', items: [{ id: 'q1', text: 'next', images: [] }] }] });
  for (const [label, name] of [['Edit waiting message 1', 'edit'], ['Remove waiting message 1', 'remove']]) {
    page.$(`[aria-label="${label}"]`).click();
    assert.deepEqual(page.last(), { type: 'queue', key: 'k', name, id: 'q1' });
  }
  page.$('.sendnow').click();
  assert.equal(page.last().name, 'sendNow');
  page.event({ type: 'queue', items: [] });
  assert.equal(page.$('#queue').hidden, true);
});

test('undo is offered only for a message with a checkpoint, and an answer can be passed on', async () => {
  const page = open({ events: [
    { type: 'user', id: 'u1', text: 'no checkpoint' },
    { type: 'user', id: 'u2', text: 'with', checkpoint: 'abc', images: [{ name: 'x', src: 'javascript:1' }] },
    { type: 'text', id: 'a', text: '**Done**' },
  ] });
  assert.equal(page.$$('.undo').length, 1);
  assert.equal(page.$$('img').length, 0);
  page.$('.undo').click();
  assert.deepEqual(page.last(), { type: 'undo', key: 'k', id: 'u2' });
  page.$('.since').click();
  assert.deepEqual(page.last(), { type: 'changesSince', key: 'k', id: 'u2' });
  assert.equal(page.$('.toother').getAttribute('aria-label'), 'Send to Astra');
  page.$('.toother').click();
  assert.deepEqual(page.last(), { type: 'toOther', key: 'k', text: '**Done**' });
  page.$('.copyanswer').click();
  await null;
  assert.equal(page.window.copied, '**Done**');
});

test('a plan card: approve, or keep planning with a reason', () => {
  const card = { type: 'ask', id: 'p', kind: 'plan', title: 'Plan', markdown: '- **one**', choices: [{ id: 'planAsk' }, { id: 'planEdits' }, { id: 'deny', label: 'Keep planning' }] };
  const page = open({ events: [card] });
  assert.deepEqual(page.$$('#pinned .choices button').map((b) => b.textContent),
    ['Approve, ask before edits', 'Approve, accept edits', 'Keep planning']);
  assert.equal(page.$('#pinned strong').textContent, 'Plan');
  assert.ok(page.$('#pinned .planbody li'));
  // Keys meant for the message box answer nothing.
  page.type('hello');
  const before = page.sent.length;
  page.key('Enter', { shiftKey: true });
  assert.equal(page.sent.length, before);
  page.key('Enter');
  assert.equal(page.last().type, 'send');
  page.$('.feedback').value = 'smaller steps';
  page.$$('#pinned .choices button')[2].click();
  assert.deepEqual(page.last(), { type: 'answer', key: 'k', id: 'p', choice: 'deny', text: 'smaller steps' });
  page.event({ type: 'asked', id: 'p', choice: 'deny' });
  assert.equal(page.$('#log .outcome').textContent, 'Kept planning');
});

test('a question card sends nothing until every question has an answer', () => {
  const card = {
    type: 'ask', id: 'q', kind: 'question', title: 'Questions',
    questions: [
      { id: 'a', text: 'Which?', options: [{ label: 'x' }, { label: 'y' }] },
      { id: 'b', text: 'Also?', multi: true, options: [{ label: 'u' }, { label: 'v' }] },
    ],
    choices: [{ id: 'submit' }, { id: 'deny', label: 'Skip' }],
  };
  const page = open({ events: [card] });
  const [submit, skip] = page.$$('#pinned .choices button');
  assert.equal(skip.textContent, 'Skip');
  const [x, y, u, v] = page.$$('#pinned .option input');
  assert.deepEqual([x.type, u.type], ['radio', 'checkbox']);
  y.click();
  const before = page.sent.length;
  submit.click();
  assert.equal(submit.getAttribute('aria-disabled'), 'true');
  assert.equal(page.sent.length, before);
  u.click();
  v.click();
  page.type('mine', page.$('#pinned .own'));
  assert.equal(y.checked, false);
  assert.equal(submit.getAttribute('aria-disabled'), 'false');
  submit.click();
  assert.deepEqual(page.last(), { type: 'answer', key: 'k', id: 'q', choice: 'submit', answers: { a: ['mine'], b: ['u', 'v'] } });
});

test('the header menu, both limits, and find', () => {
  const windows = [{ label: '5 hours', usedPercent: 61, resetsAt: Date.now() + 1000 }, { label: '7 days', usedPercent: 24 }];
  const page = open({ limits: { claude: { windows }, astra: null }, events: [{ type: 'user', id: '1', text: 'one two one' }] });
  assert.equal(page.$$('#limits .limit').length, 2);
  assert.match(page.$('.limit').title, /^Claude: 5 hours 61%, 7 days 24%, resets /);
  page.$('#more').click();
  page.$$('.menuitem').find((n) => n.textContent === 'Past conversations').click();
  assert.deepEqual(page.last(), { type: 'action', key: 'k', name: 'history' });
  page.key('f', { ctrlKey: true }, page.$('#input'));
  page.type('one', page.$('#find-input'));
  assert.equal(page.$('#find-count').textContent, '2 of 2');
  page.key('Enter');
  assert.equal(page.$('#find-count').textContent, '1 of 2');
  page.key('Escape');
  assert.equal(page.$('#find').hidden, true);
});

test('a new event redraws only what it changed', () => {
  const page = open({ events: Array.from({ length: 2000 }, (_, i) => ({ type: 'text', id: String(i), text: 'x' })) });
  const first = page.$('#log .answer').firstChild;
  page.event({ type: 'text', id: 'new', text: 'y' });
  assert.equal(page.$('#log .answer').firstChild, first);
  assert.equal(page.$('#log').children.length, 2001);
});

test('news of an agent changes only that agent, also on the start page', () => {
  const page = open();
  const limits = (agent, usedPercent) => ({ type: 'limits', agent, windows: [{ label: '5 hours', usedPercent }] });
  const titles = () => page.$$('#limits .limit').map((n) => n.title);
  assert.equal(titles()[0], 'Claude: use not known yet. It is filled in once Claude has worked');
  page.event(limits('astra', 40));
  assert.equal(titles()[1], 'Astra: 5 hours 40%');
  page.event({ type: 'about', agent: 'astra', models: [{ id: 'm', label: 'Other' }], modes: [{ id: 'plan' }], commands: [] });
  assert.equal(page.$('#model').textContent, 'Default');
  assert.equal(page.$('#mode').textContent, 'Ask');

  page.host({ type: 'init', place: 'sideBar', key: '', events: [] });
  page.$('#who-astra').click();
  page.event({ type: 'about', agent: 'astra', models: [{ id: 'n', label: 'New' }], modes: [{ id: 'plan' }], commands: [] });
  page.$('#start-model').click();
  assert.ok(page.$$('#start-menu .itemlabel').some((n) => n.textContent === 'New'));
  page.event(limits('claude', 7));
  assert.match(page.$('#start-limits .limit').title, /^Claude: 5 hours 7%/);
});

test('inserted images join those in the box, within the limits', () => {
  const page = open();
  paste(page, [image('mine.png')]);
  const given = (name, data = 'QUJD') => ({ name, mime: 'image/png', data });
  page.host({ type: 'insert', key: 'k', text: 'again', images: [given('1'), given('big', 'A'.repeat(7 * 1024 * 1024))] });
  assert.equal(page.$$('#thumbs img').length, 2);
  assert.match(page.$('#refused').textContent, /at most 5 MB/);
  page.host({ type: 'insert', key: 'k', text: '', images: ['2', '3', '4', '5'].map((name) => given(name)) });
  assert.equal(page.$$('#thumbs img').length, 5);
  assert.match(page.$('#refused').textContent, /At most 5 images/);
  page.key('Enter', {}, page.$('#input'));
  assert.deepEqual(page.last().images[1], given('1'));
});

test('a card shows the whole diff, a row in the conversation offers the rest', () => {
  const files = [{ path: 'a', diff: Array.from({ length: 700 }, (_, i) => `+${i}`).join('\n') }];
  const page = open({ events: [
    { type: 'tool', id: 't', kind: 'edit', title: 'Edit a', status: 'done', files },
    { type: 'ask', id: 'q', kind: 'edit', title: 'Edit', files, choices: [{ id: 'allow', label: 'Allow' }] },
  ] });
  assert.equal(page.$$('#pinned .line').length, 700);
  assert.equal(page.$$('#log .tool .line').length, 600);
  page.$('.showall').click();
  assert.equal(page.$$('#log .tool .line').length, 700);
  assert.equal(page.$('.showall'), null);
});

test('one press makes one task, and a failure gives the start page back', () => {
  const page = createPage();
  page.host({ type: 'init', place: 'sideBar', key: '', events: [], about: { claude: about, astra: { modes: [{ id: 'ask' }] } } });
  const [input, go] = [page.$('#start-input'), page.$('#start-go')];
  page.$('#start-mode').click();
  page.$$('#start-menu .menuitem')[2].click();
  page.$('#who-astra').click();
  assert.equal(page.$('#start-mode').textContent, 'Ask');
  assert.match(page.$('#start-note').textContent, /Accept edits is not offered/);
  page.type('Fix it', input);
  page.$('#start-name').value = ' cart ';
  page.key('Enter');
  page.key('Enter', {}, input);
  go.click();
  const made = page.sent.filter((m) => m.type === 'newTask');
  assert.equal(made.length, 1);
  assert.deepEqual([made[0].name, made[0].options.mode], ['cart', null]);
  assert.deepEqual([go.disabled, input.disabled, go.textContent], [true, true, 'Starting…']);
  page.host({ type: 'init', place: 'sideBar', key: '', events: [] });
  assert.equal(go.disabled, true);
  page.host({ type: 'notSent', key: '', text: 'Fix it' });
  assert.deepEqual([go.disabled, input.disabled, input.value], [false, false, 'Fix it']);
});

test('the menu can begin a new task, and @ opens the list of files', () => {
  const page = open();
  page.$('#more').click();
  page.$$('.menuitem').find((n) => n.textContent === 'New task').click();
  assert.deepEqual(page.last(), { type: 'action', key: 'k', name: 'newTask' });
  page.type('see');
  page.$('#file').click();
  page.tick();
  assert.equal(page.$('#input').value, 'see @');
  assert.deepEqual([page.last().type, page.last().query], ['complete', '']);
});

test('nothing chosen is shown as Default, and the model in use gives the efforts', () => {
  const page = open();
  const offers = { type: 'about', agent: 'claude', models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'max'] }], commands: [{ name: 'compact' }] };
  page.event(offers);
  page.event({ type: 'options', model: null, effort: null, mode: 'ask', modelInUse: 'opus', effortInUse: 'max' });
  assert.equal(page.$('#model').textContent, 'Default');
  assert.equal(page.$('#model').title, 'Model: Default (in use: Opus, effort Maximum)');
  page.$('#model').click();
  page.$$('.menuitem').find((n) => n.textContent === 'Low').click();
  assert.deepEqual(page.last().options, { model: null, effort: 'low', mode: 'ask' });
  page.type('/compact');
  assert.equal(page.$$('#suggestions .menuitem').length, 1);
});

test('answered cards can be read again', () => {
  const page = open({ events: [
    { type: 'ask', id: 'p', kind: 'plan', title: 'Plan', markdown: 'do **it**', choices: [] },
    { type: 'asked', id: 'p', choice: 'planAsk' },
    { type: 'ask', id: 'q', kind: 'question', title: 'Q', questions: [{ id: 'a', text: 'Which?' }], choices: [] },
    { type: 'asked', id: 'q', choice: 'submit', answers: { a: ['x', 'y'] } },
    { type: 'ask', id: 'c', kind: 'command', title: 'Run', choices: [] },
    { type: 'asked', id: 'c', choice: 'deny', text: 'too risky' },
  ] });
  const toggle = page.$('#log .resolved .toggle');
  assert.equal(page.$('#log .planbody').hidden, true);
  toggle.click();
  assert.equal(page.$('#log .planbody').textContent, 'do it');
  assert.equal(page.$('#log .answers').textContent, 'Which?x, y');
  assert.equal(page.$('#log .reason').textContent, 'Reason: too risky');
});

test('only the latest undo can be taken back, and the button stays', () => {
  const note = (undo) => ({ type: 'notice', level: 'info', undo, text: 'The files were changed back.' });
  const page = open({ events: [note('one'), note('two')] });
  assert.equal(page.$$('.undoundo').length, 1);
  page.event(note('three'));
  assert.equal(page.$$('.undoundo').length, 1);
  assert.equal(page.$('.undoundo').textContent, 'Get the files back');
  page.$('.undoundo').click();
  assert.deepEqual(page.last(), { type: 'undo', key: 'k', id: 'three' });
  assert.ok(page.$('.undoundo'));
});

test('the buttons of a message take no room of their own', () => {
  assert.match(read('media/chat.css'), /\.msgactions \{ position: absolute;/);
});
