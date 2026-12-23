'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parse, parseStreaming, parseInline, visible } = require('../media/markdown');
const transcript = require('../media/transcript');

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
  for (const file of ['media/chat.js', 'media/markdown.js', 'media/transcript.js']) {
    assert.doesNotMatch(read(file), /innerHTML|outerHTML|insertAdjacentHTML|\beval\(/);
  }
  assert.doesNotMatch(read('media/chat-body.html'), /<script|\sstyle=|\son\w+=/);
  assert.ok(read('test/preview/index.html').includes(read('media/chat-body.html')));
});
