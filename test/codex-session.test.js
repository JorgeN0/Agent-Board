'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startCodexSession } = require('../lib/codex-session');
const ollama = require('../lib/ollama');

const FAKE = path.join(__dirname, 'fakes', 'codex.js');

function start(t, { env = {}, ...options } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-codex-'));
  const out = path.join(folder, 'out');
  const log = path.join(folder, 'received.log');
  fs.mkdirSync(out);
  const events = [];
  let check = () => {};
  const session = startCodexSession({
    program: FAKE,
    args: ['app-server'],
    env: { AGENT_BOARD_TEST_OUT: out, FAKE_CODEX_LOG: log, ...env },
    cwd: folder,
    model: 'some-model',
    onEvent: (event) => {
      events.push(event);
      check();
    },
    ...options,
  });
  t.after(async () => {
    await session.dispose(true);
    // Nothing about the account may ever reach the page.
    assert.doesNotMatch(JSON.stringify(events), /example\.invalid|planType|apiKey|plus/);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const of = (type) => events.filter((event) => event.type === type);
  /** Waits for the `count`th event of a type. */
  const next = (type, count = 1) => new Promise((resolve) => {
    check = () => { if (of(type).length >= count) resolve(of(type)[count - 1]); };
    check();
  });
  const records = () => fs.readdirSync(out).map((name) => JSON.parse(fs.readFileSync(path.join(out, name), 'utf8')));
  const received = (method) => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
    .filter((message) => message.method === method).map((message) => message.params);
  return { session, events, of, next, records, received, folder };
}

const idle = async (chat, turns = 1) => {
  await chat.next('turn', turns);
  return chat.of('text').filter((event) => event.text).map((event) => event.text);
};

test('answers with reasoning, a plan, Markdown and usage, each text once', async (t) => {
  const chat = start(t);
  chat.session.send('hello');
  assert.deepEqual(await idle(chat), ['**Hello** from Codex.']);
  await chat.next('busy', 2);
  const [first, ...rest] = chat.of('text');
  const whole = chat.of('text').reduce((text, event) => event.text ?? text + event.delta, '');
  assert.equal(whole, '**Hello** from Codex.');
  assert.ok([first, ...rest].every((event) => event.id === first.id));
  assert.equal(chat.of('thinking').at(-1).text, 'Thinking');
  assert.deepEqual(chat.of('plan')[0].steps, [{ text: 'Look', status: 'done' }, { text: 'Answer', status: 'active' }]);
  assert.deepEqual(chat.of('usage')[0], { type: 'usage', used: 120, size: 1000 });
  const reported = { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: own.sandboxPolicy };
  assert.deepEqual(chat.of('session'), [{ type: 'session', id: 'thread-1', model: 'some-model', own: reported }]);
  assert.deepEqual(chat.of('turn'), [{ type: 'turn', status: 'done' }]);
  assert.deepEqual(chat.of('busy').map((event) => event.busy), [true, false]);
});

test('normal work sends no sandbox or approval policy', async (t) => {
  const chat = start(t);
  await chat.next('session');
  assert.deepEqual(chat.records()[0].thread, { cwd: chat.folder, model: 'some-model' });
  assert.deepEqual(chat.records()[0].args, ['app-server']);
});

test('a review is read-only, also when resumed', async (t) => {
  const chat = start(t, { isReview: true, resume: 'earlier' });
  assert.equal((await chat.next('session')).id, 'earlier');
  assert.deepEqual(chat.records()[0].thread, { threadId: 'earlier', excludeTurns: true, cwd: chat.folder, model: 'some-model', sandbox: 'read-only' });
});

test('an API key sends nothing and ends', async (t) => {
  const chat = start(t, { env: { CODEX_FAKE_API_KEY: '1' } });
  chat.session.send('hello');
  assert.match((await chat.next('end')).error, /not signed in with your ChatGPT plan/);
  assert.deepEqual(chat.records(), []);
  assert.deepEqual(chat.of('turn'), []);
  assert.equal(chat.of('busy').at(-1).busy, false);
});

for (const [resume, message] of [[undefined, /could not start a conversation: no such thread/], ['gone', /could not continue the earlier conversation: no such thread/]]) {
  test(`a failed thread/${resume ? 'resume' : 'start'} ends with a clear message`, async (t) => {
    const chat = start(t, { resume, env: { CODEX_FAKE_NO_THREAD: '1' } });
    chat.session.send('hello');
    assert.match((await chat.next('end')).error, message);
  });
}

test('a message sent while busy is handed to the running turn', async (t) => {
  const chat = start(t);
  chat.session.send('hold');
  chat.session.send('hello');
  assert.deepEqual(await idle(chat), ['steered: hello']);
  await chat.next('busy', 2);
  assert.equal(chat.received('turn/start').length, 1);
  assert.equal(chat.received('turn/steer')[0].expectedTurnId, 'turn-1');
  assert.deepEqual(chat.of('busy').map((event) => event.busy), [true, false]);
});

for (const [first, turns] of [['closing', 'the turn just ended'], ['run', 'the turn cannot take it']]) {
  test(`a message is not lost or sent twice when ${turns}`, async (t) => {
    const chat = start(t);
    chat.session.send(first);
    chat.session.send('one');
    chat.session.send('two');
    if (first === 'run') chat.session.answer((await chat.next('ask')).id, 'allow');
    await chat.next('turn', 3);
    await chat.next('busy', 2);
    const texts = chat.received('turn/start').map((params) => params.input[0].text);
    assert.deepEqual(texts, [first, 'one', 'two']);
    assert.deepEqual(chat.of('busy').map((event) => event.busy), [true, false]);
  });
}

for (const [choice, decision, status] of [['allow', 'accept', 'done'], ['allowSession', 'acceptForSession', 'done'], ['deny', 'decline', 'declined']]) {
  test(`command: ${choice}, answered once`, async (t) => {
    const chat = start(t);
    chat.session.send('run');
    const ask = await chat.next('ask');
    assert.equal(ask.title, 'Run echo hello');
    assert.match(ask.detail, /\/bin\/zsh -lc 'echo hello'/);
    assert.equal(ask.reason, 'To say hello');
    assert.deepEqual(ask.choices.map((one) => one.label), ['Allow', 'Allow for this conversation', 'Deny']);
    chat.session.answer(ask.id, 'nonsense');
    chat.session.answer(ask.id, choice);
    chat.session.answer(ask.id, 'deny');
    chat.session.answer('unheard of', 'allow');
    assert.deepEqual(await idle(chat), [`{"decision":"${decision}"}`]);
    assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: ask.id, choice }]);
    const tool = chat.of('tool').at(-1);
    assert.equal(tool.status, status);
    assert.equal(tool.output, choice === 'deny' ? undefined : 'hello\n');
    assert.equal(chat.of('output').length, choice === 'deny' ? 0 : 1);
  });

  test(`file change: ${choice}`, async (t) => {
    const chat = start(t);
    chat.session.send('edit');
    const ask = await chat.next('ask');
    assert.equal(ask.title, 'Add a.txt');
    assert.deepEqual(ask.files, [{ path: 'a.txt', diff: '@@ -0,0 +1,1 @@\n+new' }]);
    chat.session.answer(ask.id, choice);
    assert.deepEqual(await idle(chat), [`{"decision":"${decision}"}`]);
    assert.equal(chat.of('tool').at(-1).status, status);
    assert.equal(fs.existsSync(path.join(chat.folder, 'a.txt')), choice !== 'deny');
  });

  test(`permissions: ${choice}`, async (t) => {
    const chat = start(t);
    chat.session.send('permission');
    const ask = await chat.next('ask');
    assert.match(ask.detail, /Network access\nWrite: \/somewhere\n/);
    chat.session.answer(ask.id, choice);
    const permissions = { network: { enabled: true }, fileSystem: { read: null, write: ['/somewhere'] } };
    const expected = choice === 'deny' ? { permissions: {} } : { permissions, scope: choice === 'allow' ? 'turn' : 'session' };
    assert.deepEqual(JSON.parse((await idle(chat))[0]), expected);
  });
}

test('a withdrawn question is closed as unanswered', async (t) => {
  const chat = start(t);
  chat.session.send('withdraw');
  await chat.next('turn');
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: chat.of('ask')[0].id, choice: 'none' }]);
});

test('stop while asking denies, and the session stays usable', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  const ask = await chat.next('ask');
  chat.session.stop();
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: ask.id, choice: 'deny' }]);
  await chat.next('turn');
  chat.session.send('hello');
  assert.equal((await idle(chat, 2)).at(-1), '**Hello** from Codex.');
  assert.equal(chat.of('asked').length, 1);
});

for (const when of ['while streaming', 'before the turn has an id', 'while starting']) {
  test(`stop ${when}, then carry on`, async (t) => {
    const chat = start(t);
    if (when !== 'while starting') await chat.next('session');
    chat.session.send('slow');
    if (when === 'while streaming') await chat.next('text', 2);
    chat.session.stop();
    assert.equal((await chat.next('turn')).status, 'stopped');
    chat.session.send('hello');
    assert.equal((await idle(chat, 2)).at(-1), '**Hello** from Codex.');
  });
}

test('errors, the usage warning and a failed turn', async (t) => {
  const chat = start(t);
  chat.session.send('trouble');
  assert.deepEqual(await chat.next('turn'), { type: 'turn', status: 'failed', error: 'It broke' });
  assert.deepEqual(chat.of('notice').map((event) => event.level), ['info', 'error', 'warning']);
  assert.match(chat.of('notice')[2].text, /95% .*It resets /);
});

test('an unknown request gets an error reply', async (t) => {
  const chat = start(t);
  chat.session.send('unknown');
  assert.deepEqual(await idle(chat), ['{"code":-32601,"message":"Not supported"}']);
});

test('a crash ends the session with what the program said', async (t) => {
  const chat = start(t);
  chat.session.send('crash');
  assert.match((await chat.next('end')).error, /codex fell over/);
  const count = chat.events.length;
  chat.session.send('hello');
  chat.session.stop();
  assert.equal(chat.events.length, count);
});

test('a program that is not there ends the session', async (t) => {
  const chat = start(t, { program: '/no/such/codex' });
  assert.match((await chat.next('end')).error, /ENOENT/);
});

test('nothing is emitted after dispose', async (t) => {
  const chat = start(t);
  chat.session.send('slow');
  await chat.next('text');
  chat.session.dispose();
  const count = chat.events.length;
  chat.session.send('hello');
  chat.session.stop();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(chat.events.length, count);
});

test('a turn that ends before the answer closes the question as unanswered', async (t) => {
  const chat = start(t);
  chat.session.send('abandon');
  await chat.next('turn');
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: chat.of('ask')[0].id, choice: 'none' }]);
});

test('refuses by itself what does not say what it wants', async (t) => {
  const chat = start(t);
  chat.session.send('blind');
  assert.deepEqual(JSON.parse((await idle(chat))[0]), [{ decision: 'decline' }, { decision: 'decline' }]);
  assert.deepEqual(chat.of('ask'), []);
  assert.deepEqual(chat.of('notice').map((n) => n.level), ['warning', 'warning']);
  assert.match(chat.of('notice')[0].text, /refused because Codex did not say what it wanted/);
});

test('names input to a running terminal as such', async (t) => {
  const chat = start(t);
  chat.session.send('stdin');
  assert.equal((await chat.next('ask')).title, 'Terminal input: yes');
});

test('a move names both files, and one outside the folder is noted', async (t) => {
  const chat = start(t);
  chat.session.send('movefile');
  const ask = await chat.next('ask');
  const target = path.join(path.dirname(fs.realpathSync(chat.folder)), 'b.txt');
  assert.equal(ask.title, `Move a.txt to ${target}`);
  assert.deepEqual(ask.files.map((file) => file.path), ['a.txt', target]);
  assert.deepEqual(ask.notes, ['Outside the task folder']);
});

test("a helper's updated patch is known when it asks", async (t) => {
  const chat = start(t);
  chat.session.send('helperpatch');
  assert.equal((await chat.next('ask')).title, 'Helper 1: Add helped.txt');
  assert.deepEqual(chat.of('tool'), []);
});

test('warns once when credits are being used', async (t) => {
  const chat = start(t);
  chat.session.send('spend');
  await chat.next('turn');
  const texts = chat.of('notice').map((n) => n.text);
  assert.equal(texts.filter((text) => /credits/.test(text)).length, 1);
});

for (const resume of [undefined, 'earlier']) {
  test(`another model provider sends nothing (${resume || 'new'})`, async (t) => {
    const chat = start(t, { resume, env: { CODEX_FAKE_PROVIDER: 'other' } });
    chat.session.send('hello');
    assert.match((await chat.next('end')).error, /model provider/);
    assert.deepEqual(chat.of('session'), []);
    assert.deepEqual(chat.of('turn'), []);
  });
}

const turnSettings = (chat) => chat.received('turn/start').map(({ threadId, input, ...settings }) => settings);
/** Sends a message and waits for its turn to end. */
async function say(chat, text) {
  const turns = chat.of('turn').length;
  chat.session.send(text);
  await chat.next('turn', turns + 1);
}
const own = {
  approvalPolicy: 'on-request', approvalsReviewer: 'user',
  sandboxPolicy: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] },
};

test('tells what Codex offers and what is in use', async (t) => {
  const chat = start(t);
  assert.deepEqual(await chat.next('about'), {
    type: 'about',
    models: [{ id: 'fake-astra', label: 'Fake Astra', detail: 'The usual one', efforts: ['low', 'high'], defaultEffort: 'low', images: true }],
    commands: [{ name: '$tidy', detail: 'Tidy up', hint: '' }],
    modes: chat.of('about')[0].modes,
    can: ['goal', 'review', 'tools'],
  });
  assert.deepEqual(chat.of('about')[0].modes.map((m) => m.id), ['ask', 'plan', 'auto']);
  assert.deepEqual(chat.of('options'), [{ type: 'options', model: 'some-model', effort: 'low', mode: 'ask' }]);
});

test('a change holds for later turns, and going back sends the original values', async (t) => {
  const chat = start(t);
  await say(chat, 'hi');
  assert.equal(chat.session.setOptions({ mode: 'plan', effort: 'high', model: 'fake-astra' }), true);
  await say(chat, 'hi');
  assert.equal(chat.session.setOptions({ mode: 'auto' }), true);
  await say(chat, 'hi');
  chat.session.setOptions({ mode: 'ask' });
  await say(chat, 'hi');
  assert.deepEqual(turnSettings(chat), [
    {},
    { model: 'fake-astra', effort: 'high', approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } },
    { ...own, approvalsReviewer: 'auto_review', model: 'some-model', effort: 'low' },
    { ...own, model: 'some-model', effort: 'low' },
  ]);
  const texts = chat.received('turn/start').map((params) => params.input[0].text);
  assert.match(texts[1], /^Plan only: .*\n\nhi$/);
  assert.deepEqual([texts[0], texts[2], texts[3]], ['hi', 'hi', 'hi']);
  assert.deepEqual(chat.of('options').at(-1), { type: 'options', model: 'some-model', effort: 'low', mode: 'ask' });
});

test('without its own effort reported, going back needs a new start', async (t) => {
  const chat = start(t, { env: { CODEX_FAKE_CONFIG: '{"reasoningEffort":null}' }, options: { effort: 'high' } });
  await say(chat, 'hi');
  assert.equal(chat.session.setOptions({}), false);
});

test('never asks for no sandbox or no approvals, even to restore them', async (t) => {
  const config = { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } };
  const chat = start(t, { env: { CODEX_FAKE_CONFIG: JSON.stringify(config) } });
  assert.equal((await chat.next('options')).mode, 'other');
  for (const mode of ['auto', 'plan', 'ask']) {
    chat.session.setOptions({ mode });
    await say(chat, 'hi');
  }
  assert.doesNotMatch(JSON.stringify(chat.received('turn/start')), /"never"|dangerFullAccess|danger-full/);
  assert.deepEqual(chat.received('turn/start').at(-1).sandboxPolicy, { type: 'workspaceWrite' });
  for (const mode of ['edits', 'bypassPermissions', 'other']) assert.throws(() => chat.session.setOptions({ mode }), /cannot use the mode/);
});

test('shows settings Codex changes to something unsafe as other', async (t) => {
  const chat = start(t);
  await say(chat, 'dangerous');
  assert.equal(chat.of('options').at(-1).mode, 'other');
});

test('a review sends no approval or sandbox settings', async (t) => {
  const chat = start(t, { isReview: true, options: { mode: 'auto', effort: 'high' } });
  await say(chat, 'hi');
  chat.session.setOptions({ mode: 'plan' });
  await say(chat, 'hi');
  assert.deepEqual(turnSettings(chat), [{ effort: 'high' }, { effort: 'low' }]);
  assert.equal(chat.received('turn/start')[1].input[0].text, 'hi');
});

test('a fork opens a new thread from the old one', async (t) => {
  const chat = start(t, { resume: 'earlier', fork: true });
  assert.equal((await chat.next('session')).id, 'thread-fork');
  assert.equal(chat.records()[0].method, 'thread/fork');
  assert.equal(chat.records()[0].thread.threadId, 'earlier');
});

test('a fork with another provider sends nothing', async (t) => {
  const chat = start(t, { resume: 'earlier', fork: true, env: { CODEX_FAKE_PROVIDER: 'other' } });
  chat.session.send('hi');
  chat.session.refresh();
  await chat.next('end');
  for (const method of ['turn/start', 'model/list', 'account/rateLimits/read']) assert.deepEqual(chat.received(method), []);
});

test('sends images by their path, and refuses what may not be sent', async (t) => {
  const chat = start(t);
  const image = path.join(chat.folder, 'a.png');
  fs.writeFileSync(image, 'png');
  assert.throws(() => chat.session.send('hi', [{ path: image, mime: 'text/plain' }]), /not a PNG/);
  chat.session.send('hi', [{ path: image, mime: 'image/png' }]);
  await chat.next('turn');
  assert.deepEqual(chat.received('turn/start')[0].input, [{ type: 'text', text: 'hi' }, { type: 'localImage', path: image }]);
});

test('compacts between turns', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  chat.session.compact();
  chat.session.answer((await chat.next('ask')).id, 'allow');
  await chat.next('turn', 2);
  await chat.next('busy', 2);
  assert.deepEqual(chat.received('thread/compact/start'), [{ threadId: 'thread-1' }]);
  assert.equal(chat.of('usage').at(-1).used, 10);
});

const compactions = (chat) => chat.of('compact').map(({ type, ...event }) => event);

test('a compaction that was asked for is running and then done', async (t) => {
  const chat = start(t);
  chat.session.compact();
  await chat.next('turn');
  assert.deepEqual(compactions(chat), [{ status: 'running' }, { status: 'done' }]);
  assert.equal(chat.of('tool').length, 0);
});

test('a compaction Codex does by itself says so', async (t) => {
  const chat = start(t);
  chat.session.send('autocompact');
  await chat.next('turn');
  assert.deepEqual(compactions(chat), [{ status: 'running', auto: true }, { status: 'done', auto: true }]);
});

test('a compaction that fails or is stopped is not called done', async (t) => {
  const failed = start(t, { env: { CODEX_FAKE_COMPACT: 'fail' } });
  failed.session.compact();
  assert.equal((await failed.next('turn')).status, 'failed');
  assert.deepEqual(compactions(failed), [{ status: 'running' }]);

  const stopped = start(t, { env: { CODEX_FAKE_COMPACT: 'slow' } });
  stopped.session.compact();
  await stopped.next('compact');
  stopped.session.stop();
  assert.equal((await stopped.next('turn')).status, 'stopped');
  assert.deepEqual(compactions(stopped), [{ status: 'running' }]);
});

test('a turn without a compaction says nothing of one', async (t) => {
  const chat = start(t);
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(compactions(chat), []);
});

test('refresh gives the limits with labels from their length, merged with updates', async (t) => {
  const chat = start(t);
  chat.session.refresh();
  assert.deepEqual(await chat.next('limits'), { type: 'limits', windows: [
    { label: '5 hours', usedPercent: 12, resetsAt: 1798015304000 },
    { label: '7 days', usedPercent: 34 },
  ] });
  assert.deepEqual(chat.received('turn/start'), []);
  await say(chat, 'spend');
  // The update says nothing about the length or the end of the window, so these stay.
  assert.deepEqual(chat.of('limits').at(-1).windows, [
    { label: '5 hours', usedPercent: 100, resetsAt: 1798015304000 },
    { label: '7 days', usedPercent: 34 },
  ]);
});

test('only the limit of the plan itself counts, not one of a single model', async (t) => {
  const limit = (limitId, usedPercent) => ({ limitId, primary: { usedPercent, windowDurationMins: 300, resetsAt: null }, secondary: null });
  const answer = { rateLimits: limit('other', 90), rateLimitsByLimitId: { other: limit('other', 90), codex: limit('codex', 7) } };
  const chat = start(t, { env: { CODEX_FAKE_LIMITS: JSON.stringify(answer) } });
  chat.session.refresh();
  assert.deepEqual((await chat.next('limits')).windows, [{ label: '5 hours', usedPercent: 7 }]);
  await say(chat, 'spend elsewhere');
  assert.deepEqual(chat.of('limits').at(-1).windows, [{ label: '5 hours', usedPercent: 7 }]);
});

test('usage data of the wrong types is left out', async (t) => {
  const rateLimits = { primary: { usedPercent: 'many', windowDurationMins: 300 }, secondary: 7 };
  const chat = start(t, { env: { CODEX_FAKE_LIMITS: JSON.stringify({ rateLimits }) } });
  chat.session.refresh();
  assert.deepEqual(await chat.next('limits'), { type: 'limits', windows: [] });
});

test('answers a question of Codex', async (t) => {
  const chat = start(t);
  chat.session.send('question');
  const ask = await chat.next('ask');
  assert.deepEqual(ask.questions, [{ id: 'colour', header: 'Colour', text: 'Which colour?', options: [{ label: 'Red', detail: 'Warm' }], multi: false }]);
  chat.session.answer(ask.id, 'allow');
  chat.session.answer(ask.id, 'submit', { answers: { colour: ['Red'] } });
  assert.deepEqual(JSON.parse((await idle(chat))[0]), { answers: { colour: { answers: ['Red'] } } });
});

test('the reason for skipping is said to Codex', async (t) => {
  const chat = start(t);
  chat.session.send('question');
  chat.session.answer((await chat.next('ask')).id, 'deny', { text: 'Ask later' });
  await chat.next('turn', 1);
  await chat.next('busy', 2);
  const sent = [...chat.received('turn/steer'), ...chat.received('turn/start').slice(1)];
  assert.equal(sent.at(-1).input[0].text, 'Ask later');
});

test('a secret question is refused', async (t) => {
  const chat = start(t);
  chat.session.send('secret');
  assert.match((await idle(chat))[0], /never handles passwords/);
  assert.deepEqual(chat.of('ask'), []);
});

/** A conversation that was left in `mode`, then resumed by a new program. */
async function resumed(t, mode, more) {
  const first = start(t);
  first.session.setOptions({ mode });
  await say(first, 'hi');
  const { id, own: kept } = first.of('session')[0];
  await first.session.dispose(true);
  // The same fake records, so that what the thread kept is found again.
  const env = { AGENT_BOARD_TEST_OUT: path.join(first.folder, 'out') };
  return start(t, { env, resume: id, ...more(kept) });
}

for (const mode of ['auto', 'plan']) {
  test(`back to Ask after ${mode}: a resumed thread gets the user's own permissions again`, async (t) => {
    const chat = await resumed(t, mode, (kept) => ({ earlier: { own: kept } }));
    await say(chat, 'hi');
    assert.deepEqual(turnSettings(chat), [own]);
    assert.equal(chat.of('options').at(-1).mode, 'ask');
    assert.equal(chat.of('session')[0].own, undefined);
  });
}

test('without saved settings, Ask after another mode asks the user and may write in the folder', async (t) => {
  const chat = await resumed(t, 'plan', () => ({ earlier: {} }));
  await say(chat, 'hi');
  assert.deepEqual(turnSettings(chat), [{ approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite' } }]);
});

test('saved settings without approvals or sandbox are still never sent', async (t) => {
  const saved = { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } };
  const chat = await resumed(t, 'auto', () => ({ earlier: { own: saved } }));
  await say(chat, 'hi');
  assert.doesNotMatch(JSON.stringify(turnSettings(chat)), /"never"|dangerFullAccess/);
});

test('a resumed review stays read-only whatever was saved', async (t) => {
  const chat = start(t, { isReview: true, resume: 'earlier', earlier: { own: {} } });
  await say(chat, 'hi');
  assert.deepEqual(turnSettings(chat), [{}]);
  assert.equal(chat.records()[0].thread.sandbox, 'read-only');
});

// ---------------------------------------------------------------- A model on this computer

const HERE = ['qwen', 'gemma'].map((id) => ({ id, label: id, detail: 'On this computer', efforts: [], images: false }));

/** A chat with a model on this computer; `has` and `room` stand in for what Ollama answers. */
function startLocal(t, { has = async () => HERE, room = async () => {}, ...options } = {}) {
  t.mock.method(ollama, 'listModels', has);
  const made = t.mock.method(ollama, 'makeRoom', room);
  const chat = start(t, { isLocal: true, model: undefined, ...options });
  return { ...chat, made: () => made.mock.calls.map((call) => call.arguments[0]) };
}

/** Stands in for a copy that takes until `done` is called. */
function making() {
  const held = {};
  held.room = () => new Promise((resolve, reject) => Object.assign(held, { done: resolve, fail: reject }));
  return held;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = (chat) => chat.received('turn/start').map((params) => params.input[0].text);

test('a model on this computer: Codex is asked for Ollama, and nothing about an account or limits', async (t) => {
  const chat = startLocal(t);
  chat.session.send('hello');
  chat.session.refresh();
  await idle(chat);
  chat.session.send('spend');
  await chat.next('turn', 2);
  assert.deepEqual(chat.records()[0].thread, { cwd: chat.folder, model: 'agent-board/qwen', modelProvider: 'ollama', approvalPolicy: 'untrusted', approvalsReviewer: 'user' });
  assert.deepEqual((await chat.next('about')).models, HERE);
  assert.deepEqual(chat.received('account/read'), []);
  assert.deepEqual(chat.received('model/list'), []);
  assert.deepEqual(chat.received('account/rateLimits/read'), []);
  assert.deepEqual([...chat.of('limits'), ...chat.of('notice')], []);
});

test('a model on this computer: another one can be chosen, but only one that is there', async (t) => {
  const chat = startLocal(t, { options: { model: 'gemma' } });
  await chat.next('session');
  assert.equal(chat.records()[0].thread.model, 'agent-board/gemma');
  assert.throws(() => chat.session.setOptions({ model: 'gpt-oss:120b-cloud' }), /is not on this computer/);
});

for (const [name, options, message] of [
  ['Codex answers with another provider', { env: { CODEX_FAKE_PROVIDER: 'openai' } }, /did not say that it uses the models on this computer/],
  ['Ollama is not running', { has: async () => { throw new Error('Ollama is not running on this computer.'); } }, /Ollama is not running/],
  ['the chosen model is not there', { options: { model: 'gone' } }, /The model "gone" is not on this computer/],
]) {
  test(`a model on this computer: nothing is sent when ${name}`, async (t) => {
    const chat = startLocal(t, options);
    chat.session.send('hello');
    assert.match((await chat.next('end')).error, message);
    await chat.session.dispose();
    assert.deepEqual(chat.received('turn/start'), []);
    assert.deepEqual(chat.of('session'), []);
  });
}

test('a model on this computer: opening a chat makes nothing', async (t) => {
  const chat = startLocal(t);
  await chat.next('session');
  await chat.next('about');
  chat.session.setOptions({ model: 'gemma' });
  await sleep(50);
  assert.deepEqual(chat.made(), []);
});

test('a model on this computer: its copy is made once, before the first turn, and only Codex sees its name', async (t) => {
  const held = making();
  const chat = startLocal(t, { room: held.room });
  await chat.next('session');
  chat.session.send('hello');
  await sleep(50);
  assert.deepEqual([chat.made(), started(chat)], [['qwen'], []]);
  held.done();
  await chat.next('turn');
  chat.session.send('again');
  await chat.next('turn', 2);
  chat.session.setOptions({ model: 'gemma' });
  chat.session.send('third');
  await sleep(50);
  assert.equal(started(chat).length, 2);
  held.done();
  await chat.next('turn', 3);
  chat.session.setOptions({});
  chat.session.send('fourth');
  await chat.next('turn', 4);
  assert.deepEqual(chat.made(), ['qwen', 'gemma']);
  assert.deepEqual(chat.received('turn/start').map((params) => params.model), ['agent-board/qwen', 'agent-board/qwen', 'agent-board/gemma', 'agent-board/qwen']);
  assert.equal((await chat.next('session')).model, 'qwen');
  assert.deepEqual(chat.of('options').map((event) => event.model), ['qwen', 'gemma', 'qwen']);
  assert.doesNotMatch(JSON.stringify(chat.events), /agent-board\//);
});

test('a model on this computer: a copy that cannot be made fails the turn, and another model works', async (t) => {
  const room = async (id) => { if (id === 'qwen') throw new Error('Too small. Choose another one.'); };
  const chat = startLocal(t, { room });
  chat.session.send('hello');
  assert.deepEqual(await chat.next('turn'), { type: 'turn', status: 'failed', error: 'Too small. Choose another one.' });
  assert.equal(chat.of('busy').at(-1).busy, false);
  assert.deepEqual([started(chat), chat.of('end')], [[], []]);
  chat.session.setOptions({ model: 'gemma' });
  chat.session.send('again');
  assert.equal((await chat.next('turn', 2)).status, 'done');
  assert.deepEqual(started(chat), ['again']);
});

test('a model on this computer: messages sent while its copy is made arrive in order', async (t) => {
  const held = making();
  const chat = startLocal(t, { room: held.room });
  await chat.next('session');
  chat.session.send('one');
  chat.session.send('two');
  held.done();
  await chat.next('turn', 2);
  assert.deepEqual(started(chat), ['one', 'two']);
  assert.deepEqual(chat.made(), ['qwen']);
});

for (const how of ['done', 'fail']) {
  test(`a model on this computer: stop while the copy is made sends nothing (${how})`, async (t) => {
    const held = making();
    const chat = startLocal(t, { room: held.room });
    await chat.next('session');
    chat.session.send('hello');
    chat.session.stop();
    held[how](new Error('no'));
    await sleep(50);
    assert.deepEqual(chat.of('turn'), [{ type: 'turn', status: 'stopped' }]);
    assert.equal(chat.of('busy').at(-1).busy, false);
    assert.deepEqual(started(chat), []);
  });
}

test('a model on this computer: dispose while the copy is made sends nothing', async (t) => {
  const held = making();
  const chat = startLocal(t, { room: held.room });
  await chat.next('session');
  chat.session.send('hello');
  await chat.session.dispose();
  const count = chat.events.length;
  held.done();
  await sleep(50);
  assert.equal(chat.events.length, count);
  assert.deepEqual(started(chat), []);
});

test('a model on this computer: Codex\'s own reviewer cannot be chosen', async (t) => {
  assert.throws(() => startCodexSession({ program: FAKE, isLocal: true, options: { mode: 'auto' } }), /cannot use the mode/);
  const chat = startLocal(t);
  await chat.next('session');
  assert.throws(() => chat.session.setOptions({ mode: 'auto' }), /cannot use the mode/);
});

test('a model on this computer: a resumed conversation also asks about everything, and only the user answers', async (t) => {
  const chat = startLocal(t, { resume: 'earlier' });
  await chat.next('session');
  assert.deepEqual(chat.records()[0].thread, {
    threadId: 'earlier', excludeTurns: true, cwd: chat.folder, model: 'agent-board/qwen', modelProvider: 'ollama',
    approvalPolicy: 'untrusted', approvalsReviewer: 'user',
  });
});

test('a model on this computer: back to "ask" after a plan, it asks about everything again', async (t) => {
  const chat = startLocal(t);
  await chat.next('session');
  chat.session.setOptions({ mode: 'plan' });
  chat.session.send('one');
  await chat.next('turn');
  chat.session.setOptions({ mode: 'ask' });
  chat.session.send('two');
  await chat.next('turn', 2);
  const { approvalPolicy, approvalsReviewer } = chat.received('turn/start')[1];
  assert.deepEqual([approvalPolicy, approvalsReviewer], ['untrusted', 'user']);
});

for (const [name, env, error] of [
  ['a program that never answers is ended, with a message', { CODEX_FAKE_MUTE: '1' }, /did not answer in time, so nothing was sent/],
  ['a program that has answered is left to take its time', {}, undefined],
]) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const chat = start(t, { env });
    chat.session.send('slow');
    if (!error) await chat.next('session');
    t.mock.timers.tick(60_000);
    if (error) assert.match(chat.of('end')[0].error, error);
    else assert.deepEqual(chat.of('end'), []);
    t.mock.timers.reset();
  });
}

// Helpers

const HELPER = 'helper-1';
const lastHelpers = (chat) => chat.of('helpers').at(-1)?.helpers;
/** Waits until the list of helpers looks like this. */
async function helpersWhen(chat, fits) {
  for (let count = 1; ; count += 1) {
    const { helpers } = await chat.next('helpers', count);
    if (fits(helpers)) return helpers;
  }
}

for (const [word, choice, decision] of [['', 'allow', 'accept'], ['', 'deny', 'decline'], [' file', 'allow', 'accept'], [' file', 'deny', 'decline']]) {
  test(`helper${word || ' command'}: asks under its name, ${choice} reaches it, and its words stay its own`, async (t) => {
    const chat = start(t);
    chat.session.send(`delegate${word}`);
    const ask = await chat.next('ask');
    assert.equal(ask.title, word ? 'Helper "Robie": Add h.txt' : 'Helper "Robie": Run npm test');
    chat.session.answer(ask.id, choice);
    assert.deepEqual(await idle(chat), [`{"decision":"${decision}"}`]);
    assert.doesNotMatch(JSON.stringify(chat.events.filter((one) => one.type !== 'helpers')), /helper words|helper thoughts|helper step|helper-1/);
    assert.deepEqual(chat.of('tool').map((one) => one.title), ['Start a helper']);
    assert.deepEqual(chat.of('usage'), []);
    const [helper] = await helpersWhen(chat, ([one]) => one?.status === 'done');
    assert.equal(helper.name, 'Robie');
    assert.equal(helper.tokens, 700);
    assert.equal(helper.detail, 'Run npm test');
    assert.equal(helper.background, undefined);
  });
}

for (const [word, title] of [['access', 'Helper "Robie": Allow more access'], ['wonders', 'Helper "Robie" has a question']]) {
  test(`a helper that wants ${word} is named`, async (t) => {
    const chat = start(t);
    chat.session.send(`delegate ${word}`);
    const ask = await chat.next('ask');
    assert.equal(ask.title, title);
    chat.session.answer(ask.id, 'deny');
    await idle(chat);
  });
}

test('a helper that goes on after the answer is in the background, before the turn is over', async (t) => {
  const chat = start(t);
  chat.session.send('linger');
  await chat.next('turn');
  const at = (type, more = () => true) => chat.events.findIndex((one) => one.type === type && more(one));
  const behind = at('helpers', (one) => one.helpers[0]?.background);
  assert.ok(behind >= 0 && behind < at('turn'));
  assert.ok(behind < at('busy', (one) => !one.busy) || at('busy', (one) => !one.busy) < 0);
  assert.equal(lastHelpers(chat)[0].status, 'running');
});

test('a helper can ask after the turn, and the answer reaches it', async (t) => {
  const chat = start(t);
  chat.session.send('linger asks');
  const ask = await chat.next('ask');
  await chat.next('turn');
  assert.equal(ask.title, 'Helper "Robie": Run ls');
  assert.deepEqual(chat.of('asked'), []);
  chat.session.answer(ask.id, 'allow');
  const [helper] = await helpersWhen(chat, ([one]) => one?.status === 'done');
  assert.equal(helper.detail, 'Run echo {"decision":"accept"}');
  assert.equal(helper.background, undefined);
});

test('a file change of a helper is still known after the turn', async (t) => {
  const chat = start(t);
  chat.session.send('linger edits');
  const ask = await chat.next('ask');
  await chat.next('turn');
  assert.equal(ask.title, 'Helper "Robie": Add late.txt');
  chat.session.answer(ask.id, 'deny');
  await helpersWhen(chat, ([one]) => one?.status === 'done');
  assert.deepEqual(chat.of('notice'), []);
});

test('a reason for refusing a helper says which one it was about', async (t) => {
  const chat = start(t);
  chat.session.send('delegate');
  const ask = await chat.next('ask');
  chat.session.answer(ask.id, 'deny', { text: 'not now' });
  await chat.next('turn');
  // The turn can end before the fake has written down what came right after the answer.
  const sent = () => [...chat.received('turn/steer'), ...chat.received('turn/start').slice(1)][0];
  for (let i = 0; i < 200 && !sent(); i += 1) await new Promise((done) => setTimeout(done, 10));
  assert.equal(sent().input[0].text, 'About what Helper "Robie" asked: not now');
});

test('a finished helper leaves the list with the next turn', async (t) => {
  const chat = start(t);
  chat.session.send('linger brief');
  await helpersWhen(chat, ([one]) => one?.status === 'done');
  chat.session.send('hello');
  assert.deepEqual(await helpersWhen(chat, (all) => !all.length), []);
});

test('Stop interrupts a helper after the turn, and the program goes on', async (t) => {
  const chat = start(t);
  chat.session.send('linger asks');
  const ask = await chat.next('ask');
  await chat.next('turn');
  chat.session.stop();
  await helpersWhen(chat, ([one]) => one?.status === 'stopped');
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: ask.id, choice: 'deny' }]);
  assert.deepEqual(chat.received('turn/interrupt'), [{ threadId: HELPER, turnId: 'helper-turn' }]);
  chat.session.send('hello');
  await chat.next('turn', 2);
  assert.deepEqual(chat.of('end'), []);
});

test('a helper that does not stop ends the program', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = start(t);
  chat.session.send('linger stubborn');
  await chat.next('turn');
  chat.session.stop();
  assert.deepEqual(chat.of('end'), []);
  t.mock.timers.tick(5000);
  await chat.next('end');
  assert.match(chat.of('notice').at(-1).text, /did not stop, so Codex was ended/);
  assert.deepEqual(lastHelpers(chat), []);
});

test('a program that dies takes its helpers off the list', async (t) => {
  const chat = start(t);
  chat.session.send('delegate crash');
  assert.match((await chat.next('end')).error, /codex fell over/);
  assert.deepEqual(lastHelpers(chat), []);
});

test('helpers known only from what Codex says about them', async (t) => {
  const chat = start(t);
  chat.session.send('hearsay');
  await chat.next('turn');
  const [helper] = await helpersWhen(chat, ([one]) => one?.status === 'failed');
  assert.equal(helper.name, 'scout');
  assert.deepEqual(chat.of('tool'), []);
});

// Fast, goals, reviews, tools, pictures

test('the fast speed is used only when chosen and the model has it', async (t) => {
  const chat = start(t, { model: 'fake-astra', env: { CODEX_FAKE_FAST: '1' }, options: { fast: true } });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(chat.of('about')[0].models[0].fast, { label: 'Fast', detail: '1.5x speed. Uses more of your plan.' });
  chat.session.setOptions({});
  chat.session.send('hello');
  await chat.next('turn', 2);
  assert.deepEqual(chat.received('turn/start').map((one) => one.serviceTierForTurn), ['priority', undefined]);
});

for (const [name, env] of [['the model has none', {}], ['the models are not listed', { CODEX_FAKE_NO_MODELS: '1' }]]) {
  test(`nothing is sent about speed when ${name}`, async (t) => {
    const chat = start(t, { model: 'fake-astra', env, options: { fast: true } });
    chat.session.send('hello');
    await chat.next('turn');
    assert.equal('serviceTierForTurn' in chat.received('turn/start')[0], false);
  });
}

async function goalWhen(chat, fits) {
  for (let count = 1; ; count += 1) {
    const { goal } = await chat.next('goal', count);
    if (fits(goal)) return goal;
  }
}

test('a goal Codex does not begin on is sent as a message', async (t) => {
  const chat = start(t);
  chat.session.setGoal('  all tests pass  ');
  assert.equal(chat.of('busy')[0].busy, true);
  await chat.next('turn');
  assert.deepEqual(chat.received('thread/goal/set'), [{ threadId: 'thread-1', objective: 'all tests pass', status: 'active', origin: 'user' }]);
  assert.deepEqual(chat.received('turn/start').map((one) => one.input[0].text), ['all tests pass']);
  assert.deepEqual(chat.of('goal')[0].goal, { text: 'all tests pass', status: 'active', seconds: 3, tokens: 40 });
  chat.session.clearGoal();
  assert.equal(await goalWhen(chat, (goal) => !goal), null);
});

test('a goal Codex begins on by itself is not sent again, and Stop pauses it', async (t) => {
  const chat = start(t);
  await chat.next('session');
  chat.session.setGoal('eager and slow');
  await chat.next('text', 2);
  chat.session.stop();
  assert.equal((await chat.next('turn')).status, 'stopped');
  await goalWhen(chat, (goal) => goal?.status === 'paused');
  assert.deepEqual(chat.received('turn/start'), []);
  assert.equal(chat.of('busy').at(-1).busy, false);
});

test('Stop before Codex has begun on a goal sends nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = start(t);
  await chat.next('session');
  chat.session.setGoal('later');
  await chat.next('goal');
  chat.session.stop();
  t.mock.timers.tick(2000);
  assert.equal(chat.of('busy').at(-1).busy, false);
  await goalWhen(chat, (goal) => goal?.status === 'paused');
  assert.deepEqual(chat.received('turn/start'), []);
});

test('a goal that is refused is said, and a review has none', async (t) => {
  const chat = start(t);
  chat.session.setGoal('refused');
  assert.match((await chat.next('notice')).text, /could not set the goal: goals are off/);
  assert.equal(chat.of('busy').at(-1).busy, false);
  const review = start(t, { isReview: true });
  review.session.setGoal('x');
  assert.match(review.of('notice')[0].text, /A review cannot have a goal/);
});

for (const [target, sent] of [['uncommitted', { type: 'uncommittedChanges' }], [{ branch: 'main' }, { type: 'baseBranch', branch: 'main' }]]) {
  test(`Codex's own review of ${sent.type} is an answer`, async (t) => {
    const chat = start(t);
    chat.session.review(target);
    assert.deepEqual(await idle(chat), [`Looks fine: ${JSON.stringify(sent)}`]);
    assert.deepEqual(chat.received('review/start'), [{ threadId: 'thread-1', target: sent }]);
    assert.equal(chat.of('turn')[0].status, 'done');
  });
}

test('lists the connected tools with nothing from their settings', async (t) => {
  const chat = start(t);
  const found = await chat.session.tools();
  assert.deepEqual(found, [{ name: 'files', status: 'ready', tools: 2 }, { name: 'web', status: 'signIn', tools: 0 }]);
  assert.doesNotMatch(JSON.stringify(chat.events), /SECRET|secret/);
});

test('shows a picture by its path, never its data', async (t) => {
  const chat = start(t);
  chat.session.send('picture');
  await chat.next('turn');
  assert.deepEqual(chat.of('tool').map((one) => [one.title, one.detail]), [['Make an image', 'cat.png'], ['Look at an image', '/elsewhere/dog.png']]);
  assert.doesNotMatch(JSON.stringify(chat.events), /BASE64DATA/);
});

test('a model on this computer gets none of this', async (t) => {
  const chat = startLocal(t, { options: { fast: true } });
  chat.session.setGoal('x');
  chat.session.review('uncommitted');
  await assert.rejects(chat.session.tools(), /no connected tools/);
  chat.session.send('hello');
  await idle(chat);
  assert.deepEqual((await chat.next('about')).can, []);
  assert.equal('serviceTierForTurn' in chat.received('turn/start')[0], false);
  assert.deepEqual([...chat.received('thread/goal/set'), ...chat.received('review/start')], []);
});

test('a review and a goal wait until Codex has taken on the chosen mode', async (t) => {
  const chat = start(t, { options: { mode: 'plan' } });
  chat.session.review('uncommitted');
  chat.session.setGoal('x');
  await chat.next('notice', 2);
  assert.match(chat.of('notice')[0].text, /Send a message first/);
  assert.equal(chat.of('busy').at(-1).busy, false);
  assert.deepEqual([...chat.received('review/start'), ...chat.received('thread/goal/set')], []);
  chat.session.send('hello');
  await chat.next('turn');
  chat.session.review('uncommitted');
  await chat.next('turn', 2);
  assert.equal(chat.received('review/start').length, 1);
});
