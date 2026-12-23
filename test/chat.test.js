'use strict';

// The chat panels with the real host code and real child processes, but a stand-in for VS Code and
// fake agents (test/fakes).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { makeRepo } = require('./helpers');
const { start, Panel } = require('./stand-in');
const transcript = require('../media/transcript');

const fakes = { claudePath: path.join(__dirname, 'fakes', 'claude.js'), codexPath: path.join(__dirname, 'fakes', 'codex.js') };

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(10)) {
    const result = await check();
    if (result) return result;
  }
  throw new Error(`Waited too long for: ${what}`);
}

function open(t, settings) {
  const { root, main } = makeRepo(t);
  const out = path.join(root, 'started');
  fs.mkdirSync(out);
  process.env.AGENT_BOARD_TEST_OUT = out;
  process.env.ANTHROPIC_API_KEY = 'must-not-arrive';
  const options = { settings: { ...fakes, ...settings }, storage: path.join(root, 'storage') };
  const board = start(main, options);
  const boards = [board];
  t.after(() => Promise.all(boards.map((b) => b.deactivate())));
  return {
    root, main, board,
    folder: path.join(root, 'project-fix'),
    /** What a window reload does: every program ends and the extension starts again. */
    async reload() {
      await boards.at(-1).deactivate();
      boards.push(start(main, options));
      return boards.at(-1);
    },
    started: () => fs.readdirSync(out).filter((f) => f.endsWith('.json'))
      .map((f) => ({ at: fs.statSync(path.join(out, f)).mtimeMs, ...JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')) }))
      .sort((a, b) => a.at - b.at),
  };
}

const newTask = async (board, agent, text) => {
  await board.run('newTask', undefined, 'fix', agent, text);
  assert.deepEqual(board.errors, []);
  return board.panels.at(-1);
};
const describe = async (board) => (await board.items())[0].description;
const isIdle = (board) => until(async () => (await describe(board)).endsWith('tab open'), 'the end of the turn');
const turnEnds = (panel, n = 1) => until(() => panel.events('turn').length >= n, 'the end of the turn');
const asked = (panel) => until(() => panel.events('ask')[0], 'a question');

/** What the page shows after everything it was sent. */
function shown(panel) {
  const state = transcript.create();
  const init = panel.posted.findLastIndex((m) => m.type === 'init');
  for (const event of panel.posted[init].events) transcript.apply(state, event);
  for (const { event } of panel.posted.slice(init + 1)) if (event) transcript.apply(state, event);
  return state;
}

for (const [agent, label] of [['claude', 'Claude'], ['astra', 'Astra']]) {
  test(`${label}: New Task opens a chat and the task arrives once, without the API key`, async (t) => {
    const { board, folder, started } = open(t);
    const panel = await newTask(board, label, 'Say hello');
    assert.equal(panel.title, `${label}: project-fix`);
    panel.tell({ type: 'ready' });
    await turnEnds(panel);
    const init = panel.posted.find((m) => m.type === 'init');
    assert.equal(init.task.agentLabel, label);
    assert.equal(init.chat.task.folder, folder);
    const state = shown(panel);
    assert.deepEqual(state.entries.filter((e) => e.type === 'user').length, 1);
    assert.ok(state.entries[0].text.startsWith('Task: fix\n\nSay hello'));
    assert.ok(state.entries.some((e) => e.type === 'text' && e.text));
    assert.equal(started().length, 1);
    assert.equal(started()[0].cwd, folder);
    assert.equal(board.terminals.length, 0);
    if (agent === 'claude') assert.equal(started()[0].key, null);
    await isIdle(board);
  });

  test(`${label}: a question shows in the list, and the answer reaches the agent`, async (t) => {
    const { board } = open(t);
    const panel = await newTask(board, label, 'run it');
    panel.tell({ type: 'ready' });
    const ask = await asked(panel);
    assert.match(await describe(board), /needs you$/);
    assert.match(panel.iconPath.path, /chat-attention/);
    await panel.tell({ type: 'answer', id: ask.id, choice: 'everything' });
    await panel.tell({ type: 'answer', id: 'other', choice: 'allow' });
    assert.equal(panel.events('asked').length, 0);
    await panel.tell({ type: 'answer', id: ask.id, choice: 'allow' });
    await turnEnds(panel);
    assert.deepEqual(panel.events('asked').map((e) => e.choice), ['allow']);
    assert.equal(shown(panel).entries.find((e) => e.type === 'tool').output, 'hello\n');
    assert.doesNotMatch(panel.iconPath.path, /attention/);
  });

  test(`${label}: closing and continuing keeps the conversation, and starts nothing until a message`, async (t) => {
    const { board, started } = open(t);
    const first = await newTask(board, label, 'Say hello');
    first.tell({ type: 'ready' });
    await turnEnds(first);
    await isIdle(board);
    const { id } = shown(first).session;
    first.dispose();
    assert.doesNotMatch(await describe(board), /tab open/);

    const [row] = await board.rows();
    await board.run('openAgent', row, 'Continue last conversation');
    assert.deepEqual(board.errors, []);
    const second = board.panels[1];
    second.tell({ type: 'ready' });
    assert.ok(shown(second).entries[0].text.startsWith('Task: fix'));
    await sleep(100);
    assert.equal(started().length, 1);
    second.tell({ type: 'send', text: 'And again' });
    await turnEnds(second);
    assert.equal(started().length, 2);
    assert.equal(shown(second).session.id, id);
    if (agent === 'claude') assert.deepEqual(started()[1].args.slice(-2), ['--resume', id]);
  });
}

test('one agent per folder: an open chat is shown again, also after its program ended', async (t) => {
  const { board, started } = open(t);
  const panel = await newTask(board, 'Claude', 'crash now');
  panel.tell({ type: 'ready' });
  await until(() => panel.events('end').length, 'the crash');
  assert.match(panel.events('end')[0].error, /crashed/);
  const [row] = await board.rows();
  await board.run('openAgent', row);
  assert.equal(panel.shown, 1);
  assert.equal(board.panels.length, 1);
  // The next message starts it again, in the same tab.
  panel.tell({ type: 'send', text: 'hello' });
  await turnEnds(panel, 2);
  assert.equal(started().length, 2);
  assert.equal(shown(panel).ended, false);
});

test('a chat is not opened in a folder where a terminal has the agent', async (t) => {
  const { board, folder } = open(t);
  const panel = await newTask(board, 'Claude', 'Say hello');
  panel.tell({ type: 'ready' });
  await turnEnds(panel);
  await isIdle(board);
  await panel.tell({ type: 'action', name: 'openInTerminal' });
  assert.deepEqual(board.errors, []);
  assert.equal(panel.closed, true);
  const [terminal] = board.terminals;
  assert.equal(terminal.options.cwd, folder);
  assert.deepEqual(terminal.options.shellArgs, ['--resume', shown(panel).session.id]);
  assert.equal(terminal.options.env.ANTHROPIC_API_KEY, null);
  const [row] = await board.rows();
  await board.run('openAgent', row);
  assert.equal(terminal.shown, 2);
  assert.equal(board.panels.length, 1);
});

test('moving to a terminal asks first while the agent works, and waits until its program is gone', async (t) => {
  const { board } = open(t);
  const panel = await newTask(board, 'Claude', 'slow please');
  panel.tell({ type: 'ready' });
  await until(() => panel.events('text').length, 'the first word');
  board.answers = [undefined];
  await panel.tell({ type: 'action', name: 'openInTerminal' });
  assert.equal(panel.closed, false);
  board.answers = ['Stop and Move'];
  const moving = panel.tell({ type: 'action', name: 'openInTerminal' });
  await sleep(0); // The question has been answered; the program is still ending.
  panel.tell({ type: 'send', text: 'too late' });
  await moving;
  assert.equal(panel.closed, true);
  assert.equal(board.terminals.length, 1);
  assert.deepEqual(panel.events('user').filter((e) => e.text === 'too late'), []);
  assert.doesNotMatch(board.infos.join(), /tab was closed/);
});

test('Hand Over opens a read-only chat with the other agent, once', async (t) => {
  const { board, folder } = open(t);
  const work = await newTask(board, 'Claude', 'Say hello');
  work.tell({ type: 'ready' });
  await turnEnds(work);
  fs.writeFileSync(path.join(folder, 'new.txt'), 'x\n');
  await work.tell({ type: 'action', name: 'handOver' });
  assert.deepEqual(board.errors, []);
  assert.equal(board.panels.length, 2);
  const review = board.panels[1];
  assert.match(review.title, /^Astra/);
  review.tell({ type: 'ready' });
  await until(() => review.events('session').length, 'the reviewer');
  assert.equal(review.posted.find((m) => m.type === 'init').task.isReview, true);
  await work.tell({ type: 'action', name: 'handOver' });
  assert.equal(board.panels.length, 2);
  assert.equal(review.shown, 1);
});

test('after a window reload the chat comes back, says it was stopped, and continues', async (t) => {
  const { board, reload, started } = open(t);
  const before = await newTask(board, 'Claude', 'slow please');
  before.tell({ type: 'ready' });
  await until(() => before.events('text').length, 'the first word');
  const { chat } = before.posted.find((m) => m.type === 'init');

  const after = await reload();
  const panel = new Panel('agentBoard.chat', before.title, 1);
  await after.serializer.deserializeWebviewPanel(panel, { chat, draft: 'x' });
  panel.tell({ type: 'ready' });
  const state = shown(panel);
  assert.equal(state.busy, false);
  assert.match(state.entries.at(-1).text, /stopped because the window was reloaded/);
  assert.equal(started().length, 1);
  assert.match(await describe(after), /tab open$/);
  panel.tell({ type: 'send', text: 'go on' });
  await turnEnds(panel);
  assert.equal(started()[1].args.at(-1), state.session.id);

  // A second copy of the tab, or one that makes no sense, is closed.
  for (const odd of [{ chat }, undefined, {}, { chat: { task: { folder: '/x' }, agent: 'constructor' } }]) {
    const copy = new Panel('agentBoard.chat', before.title, 1);
    await after.serializer.deserializeWebviewPanel(copy, odd);
    assert.equal(copy.closed, true);
  }
  assert.equal(panel.closed, false);
});

test('a hidden chat tells the user about a question', async (t) => {
  const { board } = open(t);
  const panel = await newTask(board, 'Claude', 'run it');
  panel.tell({ type: 'ready' });
  panel.visible = false;
  panel.viewChanged();
  await until(() => board.infos.some((m) => m === 'Claude needs your answer: Run echo hello'), 'the message');
  assert.equal(panel.events('ask').length, 0);
  // VS Code makes a new page when the tab is shown again.
  panel.visible = true;
  panel.tell({ type: 'ready' });
  assert.equal(transcript.openAsks(shown(panel)).length, 1);
});

test('the page cannot make the host do anything else', async (t) => {
  const { board, started } = open(t);
  const panel = await newTask(board, 'Claude', 'Say hello');
  panel.tell({ type: 'ready' });
  await turnEnds(panel);
  await isIdle(board);
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'command:workbench.action.quit', 'vscode://x/y', '']) {
    await panel.tell({ type: 'openLink', url });
  }
  assert.deepEqual(board.opened, []);
  await panel.tell({ type: 'openLink', url: 'https://example.com/a' });
  assert.deepEqual(board.opened, ['https://example.com/a']);
  for (const odd of [undefined, null, 'x', {}, { type: 'constructor' }, { type: '__proto__' }, { type: 'send' },
    { type: 'send', text: 5 }, { type: 'send', text: '  ' }, { type: 'action', name: 'newTask' }, { type: 'action' }]) {
    await panel.tell(odd);
  }
  assert.equal(panel.events('user').length, 0);
  assert.equal(started().length, 1);
  assert.deepEqual(board.errors, []);
  const { html, options } = panel.webview;
  assert.match(html, /default-src 'none'; style-src self-source; script-src 'nonce-[\w+/=]+'"/);
  assert.doesNotMatch(html, /unsafe|<script(?! nonce=)|style="|\son\w+=/);
  assert.equal(options.localResourceRoots.length, 1);
  assert.match(options.localResourceRoots[0].path, /media$/);
});

test('a missing program is reported before a chat opens', async (t) => {
  const { board } = open(t, { claudePath: '/not/there' });
  await board.run('newTask', undefined, 'fix', 'Claude', 'x');
  assert.equal(board.errors.length, 1);
  assert.equal(board.panels.length, 0);
});
