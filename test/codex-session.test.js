'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startCodexSession } = require('../lib/codex-session');

const FAKE = path.join(__dirname, 'fakes', 'codex.js');

function start(t, { env = {}, ...options } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-codex-'));
  const out = path.join(folder, 'out');
  fs.mkdirSync(out);
  const events = [];
  let check = () => {};
  const session = startCodexSession({
    program: FAKE,
    args: ['app-server'],
    env: { AGENT_BOARD_TEST_OUT: out, ...env },
    cwd: folder,
    model: 'some-model',
    onEvent: (event) => {
      events.push(event);
      check();
    },
    ...options,
  });
  t.after(() => {
    session.dispose();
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
  return { session, events, of, next, records, folder };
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
  assert.deepEqual(chat.of('session'), [{ type: 'session', id: 'thread-1', model: 'some-model' }]);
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

test('messages sent while busy wait for the turn to end', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  chat.session.send('hello');
  const ask = await chat.next('ask');
  assert.equal(chat.of('plan').length, 0);
  chat.session.answer(ask.id, 'allow');
  assert.equal((await idle(chat, 2)).at(-1), '**Hello** from Codex.');
  await chat.next('busy', 2);
  assert.deepEqual(chat.of('busy').map((event) => event.busy), [true, false]);
});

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
  assert.equal((await chat.next('ask')).title, 'Add helped.txt');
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
