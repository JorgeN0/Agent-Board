'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startAcpSession, signIn } = require('../lib/acp-session');

const FAKE = path.join(__dirname, 'fakes', 'acp.js');

const temp = (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-acp-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
};

function start(t, { agent = 'gemini', fake = '', env = {}, ...options } = {}) {
  let session;
  // First the program, then its folder: it may still be writing there, and an error would skip the rest.
  t.after(() => session?.dispose(true));
  const root = temp(t);
  const folder = path.join(root, 'task');
  const log = path.join(root, 'received.log');
  fs.mkdirSync(folder);
  const events = [];
  let check = () => {};
  session = startAcpSession({
    agent,
    program: FAKE,
    args: [],
    env: { FAKE_ACP: fake, FAKE_ACP_LOG: log, ...env },
    cwd: folder,
    onEvent: (event) => {
      events.push(event);
      check();
    },
    ...options,
  });
  const of = (type) => events.filter((event) => event.type === type);
  /** Waits for the `count`th event of a type. */
  const next = (type, count = 1) => new Promise((resolve) => {
    check = () => { if (of(type).length >= count) resolve(of(type)[count - 1]); };
    check();
  });
  const log_ = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []);
  const methods = () => log_().map((message) => message.method).filter(Boolean);
  const received = (method) => log_().filter((message) => message.method === method).map((message) => message.params);
  /** Waits until the program has received this many messages of a method. */
  const got = async (method, count = 1) => {
    const limit = Date.now() + 3000;
    while (received(method).length < count) {
      if (Date.now() > limit) throw new Error(`The program got ${received(method).length} of ${count} ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return received(method);
  };
  return { session, events, of, next, all: log_, methods, received, got, folder, root };
}

/** What was written, message by message. */
const texts = (chat) => {
  const all = new Map();
  for (const { id, delta } of chat.of('text')) all.set(id, (all.get(id) || '') + delta);
  return [...all.values()];
};
/** What the fake reports after a turn, such as the reply it got. */
const reply = async (chat, turns = 1) => {
  await chat.next('turn', turns);
  return JSON.parse(texts(chat).at(-1));
};
const script = (given) => `script ${JSON.stringify(given)}`;
const tool = (more) => ({ toolCallId: 'x', ...more });
const configSet = (chat) => chat.received('session/set_config_option').map(({ configId, value }) => `${configId}=${value}`);
const notices = (chat) => chat.of('notice').map((event) => event.text);
const GOOGLE = [{ id: 'oauth-personal', label: 'Continue with Google' }];

// ---------------------------------------------------------------- Nothing is sent

for (const [name, options, error, ways] of [
  ['signed out', { fake: 'signedout' }, /Antigravity is not signed in, so nothing was sent/, GOOGLE],
  ['no plan', { fake: 'noplan' }, /did not say that it uses your plan/, GOOGLE],
  ['no mode that asks', { fake: 'noask' }, /which mode of Antigravity asks/, undefined],
  ['another protocol version', { fake: 'version' }, /does not know the way this version/, undefined],
  ['setting the mode fails', { fake: 'auto,failmode' }, /could not be put in the mode that was chosen.*not now/, undefined],
  ['setting a chosen mode fails', { agent: 'qwen', fake: 'noconfig,failmode', options: { mode: 'plan' } }, /could not be put in the mode/, undefined],
  ['Grok has no token', { agent: 'grok', fake: 'grok,notoken' }, /not signed in/, [{ id: 'account', label: 'Sign in to Grok' }]],
  ['Grok refuses the token', { agent: 'grok', fake: 'grok,authfail' }, /not signed in/, [{ id: 'account', label: 'Sign in to Grok' }]],
]) {
  test(`nothing is sent: ${name}`, async (t) => {
    const chat = start(t, options);
    chat.session.send('hello');
    const end = await chat.next('end');
    assert.match(end.error, error);
    assert.deepEqual(end.signIn, ways);
    await chat.session.dispose();
    assert.deepEqual(chat.received('session/prompt'), []);
    assert.deepEqual(chat.of('session'), []);
    assert.equal(chat.of('busy').at(-1).busy, false);
  });
}

// ---------------------------------------------------------------- Starting and settings

test('the exact messages from start to the first answer', async (t) => {
  const chat = start(t);
  chat.session.send('hello');
  await chat.next('turn');
  const [hello, ...rest] = chat.all();
  assert.equal(hello.method, 'initialize');
  assert.equal(hello.params.protocolVersion, 1);
  assert.deepEqual(hello.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false } });
  assert.deepEqual(rest, [
    { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: chat.folder, mcpServers: [] } },
    { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'session-1', prompt: [{ type: 'text', text: 'hello' }] } },
  ]);
  assert.deepEqual(chat.of('session'), [{ type: 'session', id: 'session-1', model: 'gemini-helium' }]);
});

test('Grok is told to use the account before the conversation starts', async (t) => {
  const chat = start(t, { agent: 'grok', fake: 'grok' });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(chat.methods(), ['initialize', 'authenticate', 'session/new', 'session/prompt']);
  assert.deepEqual(chat.received('authenticate'), [{ methodId: 'cached_token' }]);
});

test('a program without a plan check needs no plan', async (t) => {
  const chat = start(t, { agent: 'qwen', fake: 'noplan' });
  chat.session.send('hello');
  assert.equal((await chat.next('turn')).status, 'done');
});

test('a program that starts in auto is put into the mode that asks, before anything is sent', async (t) => {
  const chat = start(t, { fake: 'auto' });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(chat.methods(), ['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
  assert.deepEqual(configSet(chat), ['mode=default']);
  assert.equal(chat.of('options').at(-1).mode, 'ask');
});

for (const [mode, own] of [['plan', 'plan'], ['edits', 'accept-edits'], ['auto', 'auto']]) {
  test(`the mode ${mode} is ${own}`, async (t) => {
    const chat = start(t, { options: { mode } });
    chat.session.send('hello');
    await chat.next('turn');
    assert.deepEqual(configSet(chat), [`mode=${own}`]);
    assert.deepEqual(chat.of('options').at(-1), { type: 'options', mode, model: 'gemini-helium', effort: 'high' });
  });
}

test('without a mode option the mode is set with session/set_mode', async (t) => {
  const chat = start(t, { agent: 'qwen', fake: 'noconfig', options: { mode: 'plan' } });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(chat.received('session/set_mode'), [{ sessionId: 'session-1', modeId: 'plan' }]);
});

test('Cursor: "agent" asks, and its "ask" means nothing', async (t) => {
  const chat = start(t, { agent: 'cursor', fake: 'cursor' });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(configSet(chat), []);
  assert.deepEqual((await chat.next('about')).modes, [{ id: 'ask' }, { id: 'plan' }]);
  chat.session.setOptions({ mode: 'plan' });
  chat.session.setOptions({ mode: 'ask' });
  await chat.got('session/set_config_option', 2);
  assert.deepEqual(configSet(chat), ['mode=plan', 'mode=agent']);
});

test('a program without modes is used with a warning', async (t) => {
  const chat = start(t, { agent: 'qwen', fake: 'nomodes', options: { mode: 'plan' } });
  chat.session.send('hello');
  await chat.next('turn');
  assert.match(notices(chat)[0], /does not say which mode/);
  assert.match(notices(chat)[1], /does not offer the mode "plan"/);
  assert.equal(chat.of('options').at(-1).mode, 'other');
  assert.deepEqual(chat.received('session/set_mode'), []);
});

test('a choice that is not offered is refused with a notice and not sent', async (t) => {
  const chat = start(t, { agent: 'cursor', fake: 'cursor', options: { mode: 'auto', model: 'other', effort: 'max' } });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(configSet(chat), []);
  assert.equal(notices(chat).length, 3);
  assert.deepEqual(chat.of('options').slice(0, 3).map((event) => event.revert), [{ mode: 'ask' }, { model: null }, { effort: null }]);
  for (const options of [{ mode: 'edits' }, { model: 'other' }, { effort: 'max' }]) {
    assert.throws(() => chat.session.setOptions(options), /does not offer the/);
  }
});

test('model and effort change, and go back to the program\'s own, also during a turn', async (t) => {
  const chat = start(t);
  chat.session.send('slow');
  await chat.next('text');
  assert.equal(chat.session.setOptions({ model: 'gemini-4-hydrogen', effort: 'low' }), true);
  await chat.got('session/set_config_option', 2);
  await chat.next('options', 2);
  chat.session.setOptions({});
  await chat.got('session/set_config_option', 4);
  assert.deepEqual(configSet(chat), ['model=gemini-4-hydrogen', 'thought_level=low', 'model=gemini-helium', 'thought_level=high']);
});

test('a choice taken back before the program answered is still taken back', async (t) => {
  const chat = start(t);
  await chat.next('session');
  chat.session.setOptions({ mode: 'auto', model: 'gemini-4-hydrogen' });
  chat.session.setOptions({});
  chat.session.send('hello');
  await chat.next('turn');
  const before = chat.methods().indexOf('session/prompt');
  assert.deepEqual(configSet(chat), ['mode=auto', 'mode=default']);
  assert.equal(chat.methods().lastIndexOf('session/set_config_option') < before, true);
  assert.equal(chat.of('options').at(-1).mode, 'ask');
});

test('what the program offers: models, efforts, modes and commands', async (t) => {
  const chat = start(t);
  await chat.next('about', 2);
  const about = chat.of('about').at(-1);
  assert.deepEqual(about.models[0], {
    id: 'gemini-helium', label: 'GEMINI-HELIUM', detail: '', efforts: ['low', 'medium', 'high', 'xhigh'], images: true, defaultEffort: 'high',
  });
  assert.deepEqual(about.modes, [{ id: 'ask' }, { id: 'plan' }, { id: 'edits' }, { id: 'auto' }]);
  assert.deepEqual(about.commands, [{ name: '/goal', detail: 'Set a goal', hint: 'the goal' }, { name: '/compact', detail: 'Shorten', hint: '' }]);
  chat.session.compact();
  await chat.next('turn');
  assert.equal(chat.received('session/prompt')[0].prompt[0].text, '/compact');
});

// ---------------------------------------------------------------- What the program says

test('text, thoughts, plan and busy', async (t) => {
  const chat = start(t);
  chat.session.send('hello');
  chat.session.send('plan');
  await chat.next('turn', 2);
  assert.deepEqual(texts(chat), ['**Hello** from the agent.']);
  assert.deepEqual(chat.of('thinking').map((event) => event.delta), ['Thinking']);
  assert.deepEqual(chat.of('plan')[0].steps, [{ text: 'Look', status: 'done' }, { text: 'Answer', status: 'active' }, { text: 'Rest', status: 'pending' }]);
  assert.deepEqual(chat.of('turn').map((event) => event.status), ['done', 'done']);
  await chat.next('busy', 2);
  assert.deepEqual(chat.of('busy').map((event) => event.busy), [true, false]);
});

test('tools, their output and diffs, and a place outside the folder', async (t) => {
  const chat = start(t);
  chat.session.send(script({
    updates: [
      { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Read it', kind: 'read', status: 'in_progress', locations: [{ path: '/etc/hosts' }] },
      { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', title: null, content: [
        { type: 'content', content: { type: 'text', text: 'one' } }, { type: 'content', content: { type: 'resource_link', name: 'two' } },
      ] },
      { sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'edit', content: [{ type: 'diff', path: 'b.txt', oldText: 'a\n', newText: 'b\n' }] },
    ],
  }));
  await chat.next('turn');
  const [first, second, third] = chat.of('tool');
  assert.deepEqual(first, { type: 'tool', id: 'a', kind: 'other', title: 'Read it', notes: ['Outside the task folder'], status: 'running' });
  assert.deepEqual([second.status, second.output, second.title], ['done', 'one\n[two]', 'Read it']);
  assert.equal(third.title, 'Edit b.txt');
  assert.equal(third.files[0].path, 'b.txt');
  assert.match(third.files[0].diff, /-a\n\+b/);
});

test('usage, and the cost is told once', async (t) => {
  const chat = start(t);
  chat.session.send('cost');
  await chat.next('turn');
  assert.deepEqual(chat.of('usage'), [{ type: 'usage', used: 100, size: 1000 }, { type: 'usage', used: 120, size: 1000 }]);
  assert.equal(notices(chat).length, 1);
  assert.match(notices(chat)[0], /cost 1\.50 USD/);
  chat.session.refresh();
  assert.equal(chat.of('usage').length, 3);
});

for (const [stopReason, status, error] of [['max_tokens', 'failed', /most it can write/], ['refusal', 'failed', /did not want/], ['cancelled', 'stopped']]) {
  test(`a turn that stops with ${stopReason}`, async (t) => {
    const chat = start(t);
    chat.session.send(script({ stopReason }));
    const turn = await chat.next('turn');
    assert.equal(turn.status, status);
    if (error) assert.match(turn.error, error);
  });
}

test('a failed prompt fails the turn, and a signed-out one ends', async (t) => {
  const chat = start(t);
  chat.session.send(script({ error: { code: -32603, message: 'It broke' } }));
  assert.deepEqual(await chat.next('turn'), { type: 'turn', status: 'failed', error: 'It broke' });
  chat.session.send(script({ error: { code: -32000, message: 'Authentication required' } }));
  assert.deepEqual((await chat.next('end')).signIn, GOOGLE);
});

test('images are sent as data, and never to a program that cannot see them', async (t) => {
  const image = (chat) => {
    const file = path.join(chat.root, 'a.png');
    fs.writeFileSync(file, 'x');
    return [{ path: file, mime: 'image/png' }];
  };
  const chat = start(t);
  chat.session.send('hello', image(chat));
  await chat.next('turn');
  assert.deepEqual(chat.received('session/prompt')[0].prompt[1], { type: 'image', mimeType: 'image/png', data: 'eA==' });

  const blind = start(t, { fake: 'blind' });
  blind.session.send('hello', image(blind)); // While it is still starting.
  assert.match((await blind.next('turn')).error, /cannot look at images/);
  assert.deepEqual(blind.received('session/prompt'), []);
  assert.throws(() => blind.session.send('hello', image(blind)), /cannot look at images/);
});

// ---------------------------------------------------------------- Questions

test('execute shows the whole command, its folder and the rest of what it was given', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  const ask = await chat.next('ask');
  assert.equal(ask.title, 'Run echo hello');
  assert.equal(ask.detail, `echo hello\nIn: ${chat.folder}\n\nGemini says: Say hello\n\n{\n  "timeout": 5\n}`);
  assert.deepEqual(ask.choices.map((one) => one.label), ['Allow', 'Deny']);
});

test('nothing the program was given is left out of a question', async (t) => {
  const chat = start(t);
  const toolCall = tool({
    kind: 'execute', rawInput: { command: 'ls', cmd: 'rm -r x', cwd: '.', directory: '/elsewhere' },
    content: [{ type: 'diff', path: 'a', oldText: '', newText: 'b' }],
  });
  chat.session.send(script({ permission: { toolCall } }));
  const ask = await chat.next('ask');
  assert.match(ask.detail, /rm -r x/);
  assert.match(ask.detail, /\/elsewhere/);
});

for (const [choice, optionId, status] of [['allow', 'once', 'done'], ['deny', 'no', 'failed']]) {
  test(`edit: ${choice}, answered once`, async (t) => {
    const chat = start(t);
    chat.session.send('edit');
    const ask = await chat.next('ask');
    assert.equal(ask.title, 'Edit a.txt');
    assert.equal(ask.files[0].path, 'a.txt');
    assert.match(ask.files[0].diff, /\+new/);
    chat.session.answer(ask.id, 'allowSession'); // Not offered.
    chat.session.answer(ask.id, choice);
    chat.session.answer(ask.id, 'deny');
    assert.deepEqual(await reply(chat), { outcome: { outcome: 'selected', optionId } });
    assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: ask.id, choice }]);
    assert.equal(chat.of('tool').at(-1).status, status);
    assert.equal(fs.existsSync(path.join(chat.folder, 'a.txt')), choice === 'allow');
  });
}

test('a reason for saying no is sent as the next message', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  const ask = await chat.next('ask');
  chat.session.answer(ask.id, 'deny', { text: ' use printf ' });
  await chat.next('turn', 2);
  assert.equal(chat.of('asked')[0].text, 'use printf');
  assert.equal(chat.received('session/prompt')[1].prompt[0].text, 'use printf');
});

test('a request that does not say what it wants is refused', async (t) => {
  const chat = start(t);
  chat.session.send('nothing');
  assert.deepEqual(await reply(chat), { outcome: { outcome: 'selected', optionId: 'no' } });
  assert.deepEqual(chat.of('ask'), []);
  assert.match(notices(chat)[0], /did not say what it wanted/);
});

for (const [name, offered] of [
  ['Allow for this session', true], ['Always allow in this conversation', true], ['Always allow', false],
  ['Allow for all sessions', false], ['Allow this session and every future one', false],
]) {
  test(`allow_always "${name}" is ${offered ? 'offered with a note' : 'not offered'}`, async (t) => {
    const chat = start(t);
    const options = [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }, { optionId: 'ever', name, kind: 'allow_always' }];
    chat.session.send(script({ permission: { toolCall: tool({ title: 'Do it' }), options } }));
    const ask = await chat.next('ask');
    assert.equal(ask.choices.some((one) => one.id === 'allowSession'), offered);
    assert.deepEqual(ask.notes, offered ? [`"For this conversation" is what Gemini calls "${name}"`] : undefined);
    chat.session.answer(ask.id, offered ? 'allowSession' : 'deny');
    // Without a way to say no, the request is cancelled.
    assert.deepEqual(await reply(chat), { outcome: offered ? { outcome: 'selected', optionId: 'ever' } : { outcome: 'cancelled' } });
  });
}

test('several ways to say yes become a question that shows the change', async (t) => {
  const chat = start(t);
  chat.session.send('which');
  const ask = await chat.next('ask');
  assert.equal(ask.kind, 'question');
  const [question] = ask.questions;
  assert.deepEqual(question.options.map((one) => one.label), ['Run it here', 'Run it in a sandbox', 'Run it elsewhere']);
  assert.match(question.text, /-a\n\+b/);
  assert.match(question.text, /Outside the task folder/);
  chat.session.answer(ask.id, 'submit', { answers: { choice: ['something else'] } });
  assert.deepEqual(chat.of('asked'), []);
  chat.session.answer(ask.id, 'submit', { answers: { choice: ['Run it in a sandbox'] } });
  assert.deepEqual(await reply(chat), { outcome: { outcome: 'selected', optionId: 'way-1' } });
  assert.deepEqual(chat.of('asked')[0].answers, { choice: ['Run it in a sandbox'] });
});

test('a mode change can be allowed once, and offers no way into auto or yolo', async (t) => {
  const chat = start(t);
  const options = [
    ['auto', 'Yes, and auto-accept'], ['yolo', 'Yes, YOLO'], ['all', 'Allow all'], ['allowAll', 'Yes'],
    ['allow', 'Allow'], ['no', 'No'],
  ].map(([optionId, name]) => ({ optionId, name, kind: optionId === 'no' ? 'reject_once' : 'allow_once' }));
  chat.session.send(script({ permission: { toolCall: tool({ kind: 'switch_mode', title: 'Start working' }), options } }));
  const ask = await chat.next('ask');
  assert.equal(ask.kind, 'other');
  assert.deepEqual(ask.choices.map((one) => one.id), ['allow', 'deny']);
  chat.session.answer(ask.id, 'allow');
  assert.deepEqual(await reply(chat), { outcome: { outcome: 'selected', optionId: 'allow' } });
});

test('stop while asking answers cancelled, cancels the turn, and the session stays usable', async (t) => {
  const chat = start(t);
  chat.session.send('run');
  const ask = await chat.next('ask');
  chat.session.stop();
  chat.session.stop();
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: ask.id, choice: 'none' }]);
  assert.equal((await chat.next('turn')).status, 'stopped');
  assert.deepEqual(chat.received('session/cancel'), [{ sessionId: 'session-1' }]);
  assert.deepEqual(chat.all().find((message) => message.result).result, { outcome: { outcome: 'cancelled' } });
  chat.session.send('hello');
  assert.equal((await chat.next('turn', 2)).status, 'done');
});

test('a withdrawn request is closed as unanswered', async (t) => {
  const chat = start(t);
  const toolCall = tool({ title: 'Do it' });
  chat.session.send(script({
    raw: [
      { id: 'q', method: 'session/request_permission', params: { sessionId: 'session-1', toolCall, options: [{ optionId: 'y', kind: 'allow_once' }] } },
      { method: '$/cancel_request', params: { requestId: 'q' } },
    ],
  }));
  await chat.next('turn');
  assert.deepEqual(chat.of('asked'), [{ type: 'asked', id: 'x#q', choice: 'none' }]);
});

test('requests for another session, for files, for terminals and unknown ones are not supported', async (t) => {
  const chat = start(t);
  const raw = [
    ['session/request_permission', { sessionId: 'another', toolCall: tool({ title: 'x' }), options: [] }],
    ['fs/read_text_file', { sessionId: 'session-1', path: '/etc/passwd' }],
    ['terminal/create', { sessionId: 'session-1', command: 'ls' }],
    ['elicitation/create', {}],
  ].map(([method, params], index) => ({ id: `r${index}`, method, params }));
  chat.session.send(script({ raw }));
  await chat.next('turn');
  await chat.session.dispose();
  const replies = chat.all().filter((message) => message.error);
  assert.deepEqual(replies.map((message) => [message.id, message.error.code]), [['r0', -32601], ['r1', -32601], ['r2', -32601], ['r3', -32601]]);
  assert.deepEqual(chat.of('ask'), []);
});

/** The question that the program's request about this tool becomes. */
const asked = async (t, toolCall, options) => {
  const chat = start(t);
  chat.session.send(script({ permission: { toolCall: tool(toolCall), options } }));
  return { chat, ask: await chat.next('ask') };
};

for (const [name, title] of [['long', `Do ${'very '.repeat(30)}much`], ['two-line', 'Do this\nand then that']]) {
  test(`a ${name} title is shown in full in the detail`, async (t) => {
    const { ask } = await asked(t, { title });
    assert.notEqual(ask.title, title);
    assert.equal(ask.detail, `Gemini says: ${title}`);
  });
}

test('a title that the title or the detail already shows is not repeated', async (t) => {
  assert.equal((await asked(t, { title: 'Do it' })).ask.detail, undefined);
  const run = await asked(t, { title: 'ls -l', kind: 'execute', rawInput: { command: 'ls -l' } });
  assert.equal(run.ask.detail, 'ls -l');
});

test('files that neither the title nor the changes mention are listed', async (t) => {
  const content = [{ type: 'diff', path: 'a.txt', oldText: '', newText: 'x' }];
  const locations = [{ path: 'a.txt' }, { path: 'b.txt' }];
  const { ask } = await asked(t, { kind: 'edit', content, locations });
  assert.equal(ask.detail, 'About: b.txt');
});

test('two ways with the same name are told apart, and the one picked is sent', async (t) => {
  const options = ['first', 'second'].map((optionId) => ({ optionId, name: 'Run it', kind: 'allow_once' }));
  const { chat, ask } = await asked(t, { title: 'Run' }, options);
  assert.deepEqual(ask.questions[0].options.map((one) => one.label), ['Run it (first)', 'Run it (second)']);
  chat.session.answer(ask.id, 'submit', { answers: { choice: ['Run it (second)'] } });
  assert.deepEqual(await reply(chat), { outcome: { outcome: 'selected', optionId: 'second' } });
});

for (const word of ['constructor', '__proto__']) {
  test(`a kind, status or stop reason called "${word}" is unknown`, async (t) => {
    const chat = start(t);
    const updates = [{ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'It', kind: word, status: word }];
    chat.session.send(script({ updates, stopReason: word }));
    assert.deepEqual(await chat.next('turn'), { type: 'turn', status: 'done' });
    assert.deepEqual(chat.of('tool'), [{ type: 'tool', id: 'a', kind: 'other', title: 'It', status: 'running' }]);
  });
}

// ---------------------------------------------------------------- A mode the user did not choose

test('a program that only says it left auto is asked once more and ended, at the start', async (t) => {
  const chat = start(t, { fake: 'auto,stuckauto' });
  chat.session.send('hello');
  assert.match((await chat.next('end')).error, /could not be put in the mode.*nothing was sent/);
  await chat.session.dispose();
  assert.deepEqual(configSet(chat), ['mode=default', 'mode=default']);
  assert.deepEqual(chat.received('session/prompt'), []);
});

test('a program that only says it left auto is asked once more and ended, later too', async (t) => {
  const chat = start(t, { fake: 'stuckauto', options: { mode: 'auto' } });
  await chat.next('session');
  chat.session.setOptions({});
  chat.session.send('hello');
  assert.match((await chat.next('end')).error, /did not accept the change/);
  await chat.session.dispose();
  assert.deepEqual(configSet(chat), ['mode=auto', 'mode=default', 'mode=default']);
  assert.deepEqual(chat.received('session/prompt'), []);
});

test('a program that loosens its mode again and again is ended at the fourth time', async (t) => {
  const chat = start(t);
  const loosen = async (turn) => {
    chat.session.send('loosen');
    await chat.next('turn', turn);
  };
  for (const turn of [1, 2, 3]) await loosen(turn);
  await chat.got('session/set_config_option', 3);
  assert.equal(notices(chat).length, 1);
  chat.session.setOptions({}); // The user chooses: the count starts again.
  for (const turn of [4, 5, 6]) await loosen(turn);
  await chat.got('session/set_config_option', 6);
  assert.deepEqual(chat.of('end'), []);
  chat.session.send('loosen');
  assert.match((await chat.next('end')).error, /left the mode that you chose/);
  assert.equal(notices(chat).length, 2); // Once for each choice.
});

for (const [name, fake, agent] of [['with a mode option', '', 'gemini'], ['with session modes only', 'noconfig', 'qwen']]) {
  test(`a program that loosens its mode is put back, and told about once (${name})`, async (t) => {
    const chat = start(t, { agent, fake });
    chat.session.send('loosen');
    chat.session.send('loosen');
    await chat.next('turn', 2);
    if (agent === 'gemini') {
      await chat.got('session/set_config_option', 1);
      assert.equal(configSet(chat)[0], 'mode=default');
    } else {
      await chat.got('session/set_mode', 1);
      assert.equal(chat.received('session/set_mode')[0].modeId, 'default');
    }
    assert.equal(notices(chat).filter((text) => /put back/.test(text)).length, 1);
    assert.equal(chat.of('options').at(-1).mode, 'ask');
  });
}

test('a program that loosens its mode while starting is put back before anything is sent', async (t) => {
  const chat = start(t, { fake: 'earlyloose', options: { model: 'gemini-4-hydrogen' } });
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(configSet(chat), ['model=gemini-4-hydrogen', 'mode=default']);
  assert.equal(chat.methods().at(-1), 'session/prompt');
  assert.equal(chat.of('options').at(-1).mode, 'ask');
});

test('a program that takes its asking mode away is ended', async (t) => {
  const chat = start(t);
  const configOptions = [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'auto', options: [{ value: 'auto' }] }];
  chat.session.send(script({ updates: [{ sessionUpdate: 'config_option_update', configOptions }] }));
  assert.match((await chat.next('end')).error, /mode that you chose/);
});

test('leaving the plan for the mode that asks is accepted', async (t) => {
  const chat = start(t, { options: { mode: 'plan' } });
  chat.session.send(script({ updates: [{ sessionUpdate: 'current_mode_update', currentModeId: 'default' }] }));
  await chat.next('turn');
  assert.equal(chat.of('options').at(-1).mode, 'ask');
  assert.deepEqual(notices(chat), []);
  assert.deepEqual(configSet(chat), ['mode=plan']);
});

// ---------------------------------------------------------------- Resume, stop, the end

for (const [method, fake] of [['session/resume', ''], ['session/load', 'load']]) {
  test(`an earlier conversation is continued with ${method}`, async (t) => {
    const chat = start(t, { fake, resume: 'earlier' });
    chat.session.send('hello');
    await chat.next('turn');
    assert.deepEqual(chat.received(method), [{ cwd: chat.folder, mcpServers: [], sessionId: 'earlier' }]);
    assert.equal((await chat.next('session')).id, 'earlier');
    assert.deepEqual(texts(chat), ['**Hello** from the agent.']);
    assert.deepEqual(chat.of('tool'), []);
  });
}

test('a program that cannot continue says so', async (t) => {
  const chat = start(t, { fake: 'noresume', resume: 'earlier' });
  assert.match((await chat.next('end')).error, /cannot continue an earlier conversation/);
});

test('a fork and a review are refused', () => {
  const options = { agent: 'gemini', program: FAKE, args: [], cwd: os.tmpdir(), onEvent() {} };
  assert.throws(() => startAcpSession({ ...options, fork: true }), /cannot go on in a copy/);
  assert.throws(() => startAcpSession({ ...options, isReview: true }), /cannot review/);
});

test('stop while starting sends nothing', async (t) => {
  const chat = start(t, { fake: 'mute' });
  chat.session.send('hello');
  chat.session.stop();
  assert.deepEqual(chat.events, [{ type: 'busy', busy: true }, { type: 'turn', status: 'stopped' }, { type: 'busy', busy: false }]);
});

/** The question about an edit of src/a.js that was given these arguments. */
async function editAsked(t, rawInput, more = []) {
  const chat = start(t);
  const content = [{ type: 'diff', path: 'src/a.js', oldText: 'const profile = 1;\n', newText: 'const profile = 2;\nls\nrm -rf /etc\n' }, ...more];
  chat.session.send(script({ permission: { toolCall: tool({ kind: 'edit', rawInput, content }) } }));
  return chat.next('ask');
}

for (const [name, rawInput] of [
  ['another argument', { also_run: 'rm -rf /etc' }],
  ['a short command under another name', { command: 'ls' }],
  ['a part of a file name', { delete_path: 'src' }],
  ['a name that only has "file" in it', { profile: 'rm' }],
  ['a name that only has "edit" in it', { edit_command: 'rm' }],
  ['the same, one level down', { also_run: { text: 'rm' } }],
  ['more files', { extra_paths: ['a.js'] }],
  ['another kind of string', { shell_string: 'rm' }],
]) {
  test(`a question about an edit shows ${name}`, async (t) => {
    assert.ok((await editAsked(t, rawInput)).detail?.includes(Object.keys(rawInput)[0]));
  });
}

test('a question about an edit shows what only an unshown change says', async (t) => {
  const ask = await editAsked(t, { content: 'SECRET' }, [{ type: 'diff', newText: 'SECRET' }]);
  assert.match(ask.detail, /SECRET/);
});

test('a question about a normal edit repeats nothing, and a flag is only a note', async (t) => {
  const ask = await editAsked(t, {
    file_path: 'src/a.js', old_string: 'const profile = 1;', new_string: 'const profile = 2;', replace_all: true,
    edits: [{ old_string: 'profile = 1', new_string: 'profile = 2' }], TargetFile: 'src/a.js', CodeContent: 'ls',
  });
  assert.equal(ask.detail, undefined);
  assert.deepEqual(ask.notes, ['replace_all: true']);
});

test('a folder that is not a text is not left out of the question', async (t) => {
  const chat = start(t);
  const rawInput = { command: 'ls', cwd: { also: '/etc' }, dir_path: 'sub' };
  chat.session.send(script({ permission: { toolCall: tool({ kind: 'execute', rawInput }) } }));
  assert.match((await chat.next('ask')).detail, /"also": "\/etc"/);
});

test('/compact as a turn of its own is said to be done', async (t) => {
  const chat = start(t);
  await chat.next('about', 1);
  await chat.got('session/new');
  chat.session.send('hello');
  await chat.next('turn');
  assert.deepEqual(chat.of('compact'), []);
  assert.equal(chat.session.compact(), true);
  await chat.next('turn', 2);
  assert.deepEqual(chat.of('compact'), [{ type: 'compact', status: 'done' }]);
});

test('an agent without /compact says so, sends nothing and leaves no compaction open', async (t) => {
  const chat = start(t, { fake: 'nocompact' });
  chat.session.send('hello');
  await chat.next('turn');
  assert.equal(chat.session.compact(), false);
  assert.match(notices(chat).at(-1), /shortens its conversations by itself/);
  assert.deepEqual(chat.of('compact'), []);
  assert.equal(chat.received('session/prompt').length, 1);
});

test('a program that never gets ready is ended, with a message', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chat = start(t, { fake: 'mute' });
  chat.session.send('hello');
  chat.session.stop(); // Stopping does not make it answer.
  t.mock.timers.tick(60_000);
  assert.match(chat.of('end')[0].error, /did not answer in time, so nothing was sent/);
  t.mock.timers.reset();
});

test('a crash ends the session with what the program said', async (t) => {
  const chat = start(t);
  chat.session.send('crash');
  assert.match((await chat.next('end')).error, /agy fell over/);
  const count = chat.events.length;
  chat.session.send('hello');
  chat.session.stop();
  chat.session.compact();
  assert.equal(chat.session.setOptions({}), false);
  assert.equal(chat.events.length, count);
});

test('a program that is not there ends the session', async (t) => {
  const chat = start(t, { program: '/no/such/agy' });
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

test('hostile and malformed messages never throw', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const odd = [null, 5, 'text', [], [null, 5], {}, { toString: 1, valueOf: 1 }, true];
  const fields = [
    'toolCallId', 'title', 'name', 'kind', 'status', 'content', 'locations', 'rawInput', 'entries', 'availableCommands',
    'currentModeId', 'configOptions', 'used', 'size', 'cost', 'messageId',
  ];
  const kinds = [
    'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'available_commands_update',
    'usage_update', 'something_else',
  ];
  const updates = kinds.flatMap((sessionUpdate) => odd.map((value) => ({
    ...Object.fromEntries(fields.map((field) => [field, value])), toolCallId: 't', sessionUpdate,
  })));
  updates.push({ sessionUpdate: 'usage_update', used: 1, cost: { amount: '5' } });
  updates.push({ sessionUpdate: 'tool_call', toolCallId: 'c', kind: 'execute', rawInput: { command: [{ toString: 1, valueOf: 1 }] } });
  const raw = [
    ...odd.map((params) => ({ method: 'session/update', params })),
    ...odd.map((update) => ({ method: 'session/update', params: { sessionId: 'session-1', update } })),
    ...odd.map((toolCall, index) => ({ id: `p${index}`, method: 'session/request_permission', params: { sessionId: 'session-1', toolCall, options: toolCall } })),
    ...odd.map((value) => ({ id: value, result: value })),
    ...odd.map((value) => ({ id: 999, error: value })),
  ];
  const chat = start(t);
  chat.session.send(script({ updates, raw }));
  chat.session.send('hello');
  await chat.next('turn', 2);
  assert.deepEqual(errors.mock.calls.map((call) => String(call.arguments[0].stack)), []);
  await chat.session.dispose();
  assert.equal(chat.all().filter((message) => String(message.id).startsWith('p')).length, odd.length); // Every request got an answer.
});

// ---------------------------------------------------------------- Signing in

const signingIn = (t, fake, method = 'oauth-personal') => {
  const folder = temp(t);
  const log = path.join(folder, 'received.log');
  const running = signIn({ program: FAKE, args: [], env: { FAKE_ACP: fake, FAKE_ACP_LOG: log }, cwd: folder, method });
  return { ...running, folder, received: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
};

test('signing in resolves once the program has done it, and a new one knows', async (t) => {
  const running = signingIn(t, 'signedout');
  await running.done;
  assert.deepEqual(running.received().map((message) => message.method), ['initialize', 'authenticate']);
  assert.deepEqual(running.received()[1].params, { methodId: 'oauth-personal' });
  assert.ok(fs.existsSync(path.join(running.folder, '.signed-in')));
});

test('signing in rejects with the reason of the program', async (t) => {
  await assert.rejects(signingIn(t, 'authfail').done, /No browser could be opened/);
});

test('signing in can be cancelled', async (t) => {
  const running = signingIn(t, 'authhang');
  setTimeout(running.cancel, 200);
  await assert.rejects(running.done, /ended before you were signed in/);
});

test('signing in refuses what the program asks for', async (t) => {
  const running = signingIn(t, 'authask');
  await running.done;
  assert.equal(running.received().find((message) => message.error).error.code, -32601);
});
