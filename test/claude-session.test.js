'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { startClaudeSession } = require('../lib/claude-session');

const FAKE = path.join(__dirname, 'fakes', 'claude.js');
const options = { timeout: 2000 };

function start(t, env = {}, given = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-'));
  const log = path.join(cwd, 'received.log');
  const events = [];
  let check = () => {};
  const session = startClaudeSession({
    program: FAKE, args: [], cwd,
    env: { ANTHROPIC_API_KEY: null, AGENT_BOARD_TEST_OUT: null, FAKE_CLAUDE_LOG: log, ...env },
    onEvent: (event) => { events.push(event); check(); },
    ...given,
  });
  t.after(async () => {
    await session.dispose(true);
    // Nothing from `account` may ever reach an event.
    assert.doesNotMatch(JSON.stringify(events), /someone@example|subscriptionType|apiKeySource|apiProvider|Claude Pro|firstParty/);
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  const of = (type) => events.filter((event) => event.type === type);
  /** Resolves with the n-th event of a type, once it has arrived. */
  const next = (type, n = 1) => new Promise((resolve) => {
    check = () => { if (of(type).length >= n) resolve(of(type)[n - 1]); };
    check();
  });
  const received = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const responses = () => received().filter((m) => m.type === 'control_response').map((m) => m.response);
  /** The turn has ended and the session is free again. */
  const idle = async (n = 1) => { await next('turn', n); };
  return { session, events, of, next, idle, received, responses, cwd };
}

/** The events as the page would hold them: one entry for each type and id. */
function entries(events, type) {
  const byId = new Map();
  for (const { delta, ...event } of events.filter((e) => e.type === type)) {
    const old = byId.get(event.id) || {};
    byId.set(event.id, { ...old, ...event, ...(delta && { text: (old.text || '') + delta }) });
  }
  return [...byId.values()].map((entry) => entry.text);
}

test('streams thinking and text without doubling them', options, async (t) => {
  const s = start(t);
  s.session.send('hi');
  await s.idle();
  assert.deepEqual(entries(s.events, 'thinking'), ['Let me think.']);
  assert.deepEqual(entries(s.events, 'text'), ['# Hello\n\nThis is **Markdown**.']);
  assert.ok(s.of('text').filter((e) => e.delta).length > 1);
  assert.equal(s.of('session')[0].model, 'fake-model');
  assert.equal(s.of('usage')[0].used, 100);
  assert.deepEqual(s.of('turn'), [{ type: 'turn', status: 'done' }]);
  assert.deepEqual(s.of('busy').map((e) => e.busy), [true, false]);
  // The reply to get_context_usage is the usage that knows the size.
  while (!s.of('usage').some((event) => event.size)) await sleep(10);
  assert.deepEqual(s.received().map((m) => m.request?.subtype || m.type), ['initialize', 'get_settings', 'user', 'get_context_usage']);
});

test('with an API key it sends no message and ends', options, async (t) => {
  const s = start(t, { ANTHROPIC_API_KEY: 'not-a-real-key' });
  s.session.send('hi');
  assert.match((await s.next('end')).error, /plan/);
  s.session.send('again');
  await sleep(100);
  assert.deepEqual(s.events.map((e) => e.type), ['busy', 'busy', 'end']);
  assert.deepEqual(s.received().map((m) => m.type), ['control_request']);
});

test('messages sent while busy are written at once, into the running turn', options, async (t) => {
  const s = start(t);
  s.session.send('slow');
  await s.next('text');
  s.session.send('second');
  while (s.received().filter((m) => m.type === 'user').length < 2) await sleep(10);
  assert.deepEqual(s.of('turn'), []);
  s.session.stop();
  await s.idle();
  await sleep(50);
  assert.deepEqual(s.of('turn').map((e) => e.status), ['stopped']);
  assert.equal(s.of('busy').at(-1).busy, false);
});

test('a message written during a turn that gets its own turn is busy again', options, async (t) => {
  const s = start(t);
  s.session.send('first');
  s.session.send('second');
  await s.idle(2);
  const order = s.events.filter((e) => e.type === 'turn' || e.type === 'busy').map((e) => e.busy ?? e.status);
  assert.deepEqual(order, [true, 'done', false, true, 'done', false]);
});

for (const choice of ['allow', 'allowSession', 'deny']) {
  test(`answers a permission question with ${choice}, once`, options, async (t) => {
    const s = start(t);
    s.session.send('run it');
    const ask = await s.next('ask');
    assert.equal(ask.title, 'Run echo hello');
    assert.equal(ask.detail, 'echo hello');
    assert.deepEqual(ask.choices.map((c) => c.id), ['allow', 'allowSession', 'deny']);
    s.session.answer(ask.id, 'something else');
    s.session.answer(ask.id, choice);
    s.session.answer(ask.id, 'allow');
    s.session.answer('unknown', 'allow');
    await s.idle();
    assert.deepEqual(s.of('asked'), [{ type: 'asked', id: ask.id, choice }]);
    const expected = {
      allow: { behavior: 'allow', updatedInput: { command: 'echo hello' } },
      allowSession: {
        behavior: 'allow',
        updatedInput: { command: 'echo hello' },
        updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }],
      },
      deny: { behavior: 'deny', message: 'The user said no.' },
    }[choice];
    assert.deepEqual(s.responses().map((r) => r.response), [expected]);
    const last = s.of('tool').at(-1);
    assert.equal(last.status, choice === 'deny' ? 'declined' : 'done');
    if (choice !== 'deny') assert.equal(last.output, 'hello\n');
  });
}

test('shows an edit as a diff with a relative path', options, async (t) => {
  const s = start(t);
  s.session.send('edit');
  const ask = await s.next('ask');
  assert.equal(ask.kind, 'edit');
  assert.equal(ask.title, 'Edit a.txt');
  assert.deepEqual(ask.files, [{ path: 'a.txt', diff: '@@\n+edited by the fake claude' }]);
  s.session.answer(ask.id, 'allow');
  await s.idle();
  assert.equal(fs.readFileSync(path.join(s.cwd, 'a.txt'), 'utf8'), 'edited by the fake claude\n');
  assert.equal(s.of('tool').at(-1).output, 'The file was updated.');
});

test('a withdrawn question is closed as unanswered and gets no reply', options, async (t) => {
  const s = start(t);
  s.session.send('withdraw');
  await s.idle();
  const [ask] = s.of('ask');
  assert.deepEqual(s.of('asked'), [{ type: 'asked', id: ask.id, choice: 'none' }]);
  s.session.answer(ask.id, 'allow');
  assert.deepEqual(s.responses(), []);
});

test('stop while asking denies first, and the session stays usable', options, async (t) => {
  const s = start(t);
  s.session.send('run it');
  const ask = await s.next('ask');
  s.session.stop();
  await s.idle();
  assert.deepEqual(s.of('asked'), [{ type: 'asked', id: ask.id, choice: 'deny' }]);
  assert.equal(s.of('turn')[0].status, 'stopped');
  const written = () => s.received().filter((m) => m.type === 'control_response' || m.request?.subtype === 'interrupt');
  while (written().length < 2) await sleep(10); // The turn can end before the interrupt is read.
  const sent = written();
  assert.equal(sent[0].response.response.behavior, 'deny');
  assert.equal(sent[1].request.subtype, 'interrupt');
  s.session.send('hi');
  await s.idle(2);
  assert.equal(s.of('turn')[1].status, 'done');
});

test('stop while streaming ends the turn, and the session stays usable', options, async (t) => {
  const s = start(t);
  s.session.send('slow');
  await s.next('text', 2);
  s.session.stop();
  await s.idle();
  assert.equal(s.of('turn')[0].status, 'stopped');
  s.session.send('hi');
  await s.idle(2);
  assert.equal(s.of('turn')[1].status, 'done');
});

test('a crash ends the session with what the program said', options, async (t) => {
  const s = start(t);
  s.session.send('crash');
  assert.match((await s.next('end')).error, /fake claude crashed/);
  assert.equal(s.of('turn')[0].status, 'failed');
  assert.equal(s.of('busy').at(-1).busy, false);
});

test('a program that cannot be started ends the session', options, async () => {
  const end = await new Promise((resolve) => {
    startClaudeSession({ program: '/no/such/claude', args: [], cwd: os.tmpdir(), onEvent: resolve });
  });
  assert.equal(end.type, 'end');
  assert.match(end.error, /ENOENT/);
});

test('nothing follows dispose', options, async (t) => {
  const s = start(t);
  s.session.send('slow');
  await s.next('text');
  s.session.dispose();
  const length = s.events.length;
  s.session.send('hi');
  s.session.stop();
  await sleep(300);
  assert.equal(s.events.length, length);
});

test('an unknown request gets an error reply', options, async (t) => {
  const s = start(t);
  s.session.send('strange');
  await s.idle();
  assert.deepEqual(s.responses().map((r) => [r.subtype, r.error]), [['error', 'Not supported']]);
  assert.deepEqual(s.of('ask'), []);
});

test('warns about extra usage once, and reports limits', options, async (t) => {
  const s = start(t);
  s.session.send('overage');
  await s.idle();
  const notices = s.of('notice');
  assert.deepEqual(notices.map((n) => n.level), ['warning', 'info', 'error']);
  assert.match(notices[0].text, /cost money/);
  assert.ok(notices[2].text.includes(new Date(2000000000 * 1000).toLocaleString()));
});

test('ignores what a helper agent says', options, async (t) => {
  const s = start(t);
  s.session.send('helper');
  await s.idle();
  assert.deepEqual(entries(s.events, 'text'), ['From the main agent.']);
  assert.deepEqual(s.of('thinking'), []);
});

/** Asks the fake for one permission question and returns it. */
async function asked(t, name, input, suggestions, prepare) {
  const s = start(t);
  prepare?.(s.cwd);
  s.session.send(`ask ${JSON.stringify({ name, input, suggestions })}`);
  return { s, ask: await s.next('ask') };
}

const rules = (...list) => ({ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: list });
const mode = (name) => ({ type: 'setMode', mode: name, destination: 'session' });

test('the longer permission says what it allows, and grants nothing else', options, async (t) => {
  const shown = rules({ toolName: 'Bash', ruleContent: 'npm test:*' });
  const hidden = [mode('bypassPermissions'), mode('acceptEdits'), { type: 'addDirectories', directories: ['/'] }, { ...shown, behavior: 'deny' }];
  const { s, ask } = await asked(t, 'Bash', { command: 'npm test' }, [...hidden, shown]);
  assert.equal(ask.choices[1].label, 'Allow Bash(npm test:*) for this conversation');
  s.session.answer(ask.id, 'allowSession');
  await s.idle();
  assert.deepEqual(s.responses()[0].response.updatedPermissions, [{ ...shown, destination: 'session' }]);
});

test('long rules are listed in a note', options, async (t) => {
  const { ask } = await asked(t, 'Bash', { command: 'x' }, [rules({ toolName: 'Bash', ruleContent: 'y'.repeat(80) })]);
  assert.equal(ask.choices[1].label, 'Allow this and similar for this conversation');
  assert.deepEqual(ask.notes, [`Also allows: Bash(${'y'.repeat(80)})`]);
});

test('an edit may offer all edits; a suggestion that cannot be named is not offered', options, async (t) => {
  const edit = await asked(t, 'Edit', { file_path: 'a', old_string: 'x', new_string: 'y' }, [mode('acceptEdits')]);
  assert.equal(edit.ask.choices[1].label, 'Allow all edits for this conversation');
  const other = await asked(t, 'Bash', { command: 'x' }, [mode('acceptEdits'), { type: 'addDirectories', directories: ['/'] }]);
  assert.deepEqual(other.ask.choices.map((c) => c.id), ['allow', 'deny']);
  other.s.session.answer(other.ask.id, 'allowSession');
  assert.deepEqual(other.s.of('asked'), []);
});

test('notes what a Bash or edit input does beyond what is shown', options, async (t) => {
  const bash = await asked(t, 'Bash', {
    command: 'ls', description: 'List', timeout: 5, dangerouslyDisableSandbox: true, run_in_background: true, shell: 'x',
  });
  assert.deepEqual(bash.ask.notes, ['Runs outside the sandbox', 'Keeps running in the background', 'shell: "x"']);
  const edit = await asked(t, 'Edit', { file_path: 'a', old_string: 'x', new_string: 'y', replace_all: true });
  assert.deepEqual(edit.ask.notes, ['Replaces every occurrence']);
  for (const [input, note] of [
    [{ edit_mode: 'delete', cell_id: 'c3', new_source: '' }, 'Deletes cell c3'],
    [{ edit_mode: 'insert', new_source: 'x' }, 'Inserts a new cell at the start'],
    [{ cell_id: 'c3', new_source: 'x' }, 'Replaces cell c3'],
  ]) {
    const { ask } = await asked(t, 'NotebookEdit', { notebook_path: 'n.ipynb', ...input });
    assert.deepEqual(ask.notes, [note]);
  }
});

test('a Write over a file shows the lines it removes', options, async (t) => {
  const { ask } = await asked(t, 'Write', { file_path: 'a', content: 'kept\nnew\n' }, undefined,
    (cwd) => fs.writeFileSync(path.join(cwd, 'a'), 'kept\nold\n'));
  assert.equal(ask.files[0].diff, '@@\n kept\n-old\n+new');
});

test('the question is never cut, only the row', options, async (t) => {
  const { s, ask } = await asked(t, 'mcp__x__run', { pad: 'a'.repeat(3000), then: 'the end' });
  assert.match(ask.detail, /the end/);
  assert.equal(s.of('tool')[0].detail.length, 2000);
});

test('a path that leaves the task folder through a link is shown whole, with a note', options, async (t) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret'), 'do not read\n');
  const link = (cwd) => {
    fs.symlinkSync(outside, path.join(cwd, 'link'));
    fs.symlinkSync(path.join(outside, 'not-yet'), path.join(cwd, 'dangling'));
  };
  for (const [file, real] of [['link/secret', 'secret'], ['link/new/file', 'new/file'], ['dangling', 'not-yet']]) {
    const { ask } = await asked(t, 'Read', { file_path: file }, undefined, link);
    assert.equal(ask.title, `Read ${path.join(outside, real)}`);
    assert.deepEqual(ask.notes, ['Outside the task folder']);
  }
  const { ask } = await asked(t, 'Write', { file_path: 'link/secret', content: 'new\n' }, undefined, link);
  assert.deepEqual(ask.notes, ['Outside the task folder', 'Replaces the whole file']);
  assert.equal(ask.files[0].diff, '@@\n+new');
});

const controls = (s) => s.received().filter((m) => m.type === 'control_request' && /^(set_|apply_)/.test(m.request.subtype))
  .map((m) => m.request);
const said = (s) => JSON.parse(s.of('text').filter((e) => e.text).at(-1).text);

test('tells what Claude offers and what is in use after the plan check', options, async (t) => {
  const s = start(t);
  const about = await s.next('about');
  assert.deepEqual(about.models[0], {
    id: 'default', label: 'Default', detail: 'The usual one', efforts: ['low', 'high'], images: true,
  });
  assert.deepEqual(about.models[1].efforts, []);
  assert.deepEqual(about.modes.map((m) => m.id), ['ask', 'plan', 'edits', 'auto']);
  assert.deepEqual(about.commands, [{ name: 'compact', detail: 'Make room', hint: '<what to keep>' }]);
  assert.deepEqual(await s.next('options'), { type: 'options', model: null, effort: null, mode: 'ask' });
});

test('changes model, mode and effort at once; the model\'s own effort needs a new start', options, async (t) => {
  const s = start(t, {}, { args: ['--effort', 'low'], options: { effort: 'low' } });
  await s.next('about');
  assert.equal(s.session.setOptions({ model: 'small', mode: 'plan', effort: 'low' }), true);
  const last = () => s.of('options').at(-1);
  while (last().model !== 'small' || last().mode !== 'plan') await sleep(10);
  assert.deepEqual(last(), { type: 'options', model: 'small', effort: 'low', mode: 'plan' });
  const changes = () => controls(s);
  assert.deepEqual(changes(), [{ subtype: 'set_model', model: 'small' }, { subtype: 'set_permission_mode', mode: 'plan' }]);
  assert.equal(s.session.setOptions({ model: 'small', mode: 'plan', effort: 'high' }), true);
  assert.equal(s.session.setOptions({ model: 'small', mode: 'plan' }), false);
  while (!changes().some((c) => c.subtype === 'apply_flag_settings')) await sleep(10);
  assert.deepEqual(changes().at(-1), { subtype: 'apply_flag_settings', settings: { effortLevel: 'high', ultracode: false } });
});

test('options given at the start are in use before the first message', options, async (t) => {
  const s = start(t, {}, { options: { mode: 'edits', model: 'small' } });
  s.session.send('hi');
  await s.idle();
  assert.deepEqual(s.received().slice(1, 5).map((m) => m.request?.subtype || m.type), ['set_model', 'set_permission_mode', 'get_settings', 'user']);
});

test('refused modes are never sent', options, async (t) => {
  const s = start(t);
  await s.next('about');
  for (const mode of ['bypassPermissions', 'dontAsk', 'other']) assert.throws(() => s.session.setOptions({ mode }), /cannot use the mode/);
  assert.throws(() => s.session.setOptions({ model: '--x' }), /cannot use the model/);
  assert.deepEqual(controls(s), []);
});

test('a mode Claude reports and must not be in is shown as other', options, async (t) => {
  const s = start(t);
  s.session.send('bypass');
  await s.idle();
  assert.equal(s.of('options').at(-1).mode, 'other');
  assert.deepEqual(controls(s), []);
});

test('sends images as blocks before the text, and refuses too many', options, async (t) => {
  const s = start(t);
  const image = path.join(s.cwd, 'a.png');
  fs.writeFileSync(image, 'png');
  assert.throws(() => s.session.send('hi', Array(6).fill({ path: image, mime: 'image/png' })), /At most 5/);
  assert.deepEqual(s.events, []);
  s.session.send('hi', [{ path: image, mime: 'image/png' }]);
  await s.idle();
  assert.deepEqual(s.received().find((m) => m.type === 'user').message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('png').toString('base64') } },
    { type: 'text', text: 'hi' },
  ]);
});

test('compact is the /compact message, and the context has a size', options, async (t) => {
  const s = start(t);
  s.session.compact();
  await s.next('usage', 2);
  assert.equal(s.received().find((m) => m.type === 'user').message.content, '/compact');
  assert.deepEqual(s.of('usage').at(-1), {
    type: 'usage', used: 50, size: 1000, compactsAt: 800,
    parts: [{ name: 'System prompt', tokens: 40 }, { name: 'Messages', tokens: 10 }],
  });
});

const compactions = (s) => s.of('compact').map(({ type, ...event }) => event);

test('a compaction is running and then done, once although Claude says it twice', options, async (t) => {
  const s = start(t);
  s.session.compact();
  await s.idle();
  assert.deepEqual(compactions(s), [{ status: 'running' }, { status: 'done' }]);
});

test('a compaction Claude does by itself in the middle of an answer says so', options, async (t) => {
  const s = start(t);
  s.session.send('autocompact');
  await s.idle();
  assert.deepEqual(compactions(s), [{ status: 'running' }, { status: 'done', auto: true }]);
});

test('a compaction that fails says why, also after one that went well in the same turn', options, async (t) => {
  const s = start(t, { FAKE_CLAUDE_COMPACT: 'fail' });
  s.session.compact();
  await s.idle();
  const failed = { status: 'failed', error: 'Not enough messages to compact.' };
  assert.deepEqual(compactions(s), [{ status: 'running' }, failed]);

  const twice = start(t);
  twice.session.send('autocompact twice');
  await twice.idle();
  assert.deepEqual(compactions(twice), [{ status: 'running' }, { status: 'done', auto: true }, { status: 'running' }, failed]);
});

test('a compaction the user stops is not called done', options, async (t) => {
  const s = start(t, { FAKE_CLAUDE_COMPACT: 'slow' });
  s.session.compact();
  await s.next('compact');
  s.session.stop();
  await s.idle();
  assert.deepEqual(compactions(s), [{ status: 'running' }]);
  assert.equal(s.of('turn')[0].status, 'stopped');
});

test('a turn without a compaction says nothing of one', options, async (t) => {
  const s = start(t);
  s.session.send('hi');
  await s.idle();
  assert.deepEqual(compactions(s), []);
});

for (const [name, given] of [
  ['larger than the size', { autoCompactThreshold: 1001, categories: 'Messages' }],
  ['negative', { autoCompactThreshold: -5, categories: { kind: 'used' } }],
  ['text', { autoCompactThreshold: '800', categories: [null, 'x', { kind: 'used', tokens: '9' }, { kind: 'used', tokens: -1 }] }],
  ['not switched on', { isAutoCompactEnabled: 'yes', categories: 7 }],
]) {
  test(`a place to compact at that is ${name} is left out, and so are odd parts`, options, async (t) => {
    const s = start(t, { FAKE_CLAUDE_CONTEXT: JSON.stringify(given) });
    s.session.refresh();
    assert.deepEqual(await s.next('usage'), { type: 'usage', used: 300, size: 1000 });
  });
}

test('the size is asked again after a model change', options, async (t) => {
  const s = start(t);
  s.session.refresh();
  assert.equal((await s.next('usage')).size, 1000);
  s.session.setOptions({ model: 'small' });
  assert.equal((await s.next('usage', 2)).size, 2000);
});

test('refresh asks for limits and context without a message', options, async (t) => {
  const s = start(t);
  s.session.refresh();
  assert.deepEqual(await s.next('limits'), { type: 'limits', note: 'Pro plan', windows: [
    { label: '5 hours', usedPercent: 61, resetsAt: Date.parse('2026-12-23T07:00:00+00:00') },
    { label: '7 days', usedPercent: 24 },
  ] });
  await s.next('usage');
  assert.deepEqual(s.received().map((m) => m.request?.subtype || m.type), ['initialize', 'get_settings', 'get_usage', 'get_context_usage']);
});

test('refresh with an API key asks for nothing', options, async (t) => {
  const s = start(t, { ANTHROPIC_API_KEY: 'not-a-real-key' });
  s.session.refresh();
  await s.next('end');
  assert.equal(s.received().length, 1);
});

test('usage data of the wrong types is left out', options, async (t) => {
  const usage = { subscription_type: 7, rate_limits: { five_hour: { utilization: '61' }, seven_day: { utilization: 1, resets_at: 5 } } };
  const s = start(t, { FAKE_CLAUDE_USAGE: JSON.stringify(usage) });
  s.session.refresh();
  assert.deepEqual(await s.next('limits'), { type: 'limits', windows: [{ label: '7 days', usedPercent: 1 }] });
});

test('answers a question of Claude by its text', options, async (t) => {
  const s = start(t);
  s.session.send('question');
  const ask = await s.next('ask');
  assert.equal(ask.kind, 'question');
  assert.deepEqual(ask.questions[1], {
    id: '1', header: 'More', text: 'Which others?', multi: true,
    options: [{ label: 'Red', detail: 'Warm' }, { label: 'Blue', detail: 'Cold' }],
  });
  assert.deepEqual(ask.choices.map((c) => c.id), ['submit', 'deny']);
  s.session.answer(ask.id, 'allow');
  s.session.answer(ask.id, 'submit', { answers: { 0: ['Red'], 1: ['Red', 'my own'] } });
  await s.idle();
  const answer = said(s);
  assert.equal(answer.behavior, 'allow');
  assert.equal(answer.updatedInput.questions.length, 2);
  assert.deepEqual(answer.updatedInput.answers, { 'Which colour?': 'Red', 'Which others?': 'Red, my own' });
});

for (const [choice, mode, sent] of [['planAsk', 'ask', 'default'], ['planEdits', 'edits', 'acceptEdits']]) {
  test(`approving a plan with ${choice} changes the mode`, options, async (t) => {
    const s = start(t, {}, { args: ['--permission-mode', 'plan'], options: { mode: 'plan' } });
    s.session.send('plan');
    const ask = await s.next('ask');
    assert.equal(ask.kind, 'plan');
    assert.equal(ask.markdown, '# The plan\n\nDo it.');
    assert.equal(ask.notes, undefined);
    s.session.answer(ask.id, choice);
    await s.idle();
    while (s.of('options').at(-1).mode !== mode) await sleep(10);
    assert.equal(controls(s).at(-1).mode, sent);
    assert.equal(said(s).behavior, 'allow');
    assert.equal(said(s).updatedInput.allowedPrompts, undefined);
  });
}

for (const [text, message] of [[undefined, 'The user wants to keep planning.'], ['Smaller steps', 'Smaller steps']]) {
  test(`keeping to plan says ${message}`, options, async (t) => {
    const s = start(t, {}, { options: { mode: 'plan' } });
    s.session.send('plan');
    const ask = await s.next('ask');
    s.session.answer(ask.id, 'deny', { text });
    await s.idle();
    assert.deepEqual(said(s), { behavior: 'deny', message });
    assert.equal(s.of('options').at(-1).mode, 'plan');
  });
}

test('a review stays in plan mode and cannot leave it', options, async (t) => {
  const s = start(t, {}, { isReview: true, options: { mode: 'auto' } });
  s.session.send(`ask ${JSON.stringify({ name: 'ExitPlanMode', input: { plan: 'x' } })}`);
  await s.idle();
  assert.deepEqual(s.of('ask'), []);
  s.session.setOptions({ mode: 'edits' });
  assert.deepEqual(controls(s), []);
  assert.equal(s.responses()[0].response.behavior, 'deny');
});

test('a Write over a file that cannot be compared says that it replaces it', options, async (t) => {
  for (const content of [Buffer.from([0, 1, 2]), Buffer.from([0xff, 0xfe]), Buffer.alloc(2 * 1024 * 1024, 'a')]) {
    const { ask } = await asked(t, 'Write', { file_path: 'a', content: 'new\n' }, undefined,
      (cwd) => fs.writeFileSync(path.join(cwd, 'a'), content));
    assert.deepEqual(ask.notes, ['Replaces the whole file']);
  }
  const { ask } = await asked(t, 'Write', { file_path: 'fresh', content: 'new\n' });
  assert.equal(ask.notes, undefined);
});

test('a plan and a question are cards, not rows too, and say what was answered', options, async (t) => {
  const s = start(t, {}, { args: ['--permission-mode', 'plan'], options: { mode: 'plan' } });
  s.session.send('plan');
  const plan = await s.next('ask');
  assert.equal(plan.notes, undefined);
  s.session.answer(plan.id, 'deny', { text: 'Smaller' });
  await s.idle();
  assert.equal(s.of('asked')[0].text, 'Smaller');
  s.session.send('question');
  const question = await s.next('ask', 2);
  s.session.answer(question.id, 'submit', { answers: { 0: ['Red', ''], odd: ['x'] } });
  await s.idle(2);
  assert.deepEqual(s.of('asked')[1], { type: 'asked', id: question.id, choice: 'submit', answers: { 0: ['Red'] } });
  assert.deepEqual(s.of('tool'), []);
});

for (const [name, env, error] of [
  ['a program that never answers is ended, with a message', { FAKE_CLAUDE_MUTE: '1' }, /did not answer in time, so nothing was sent/],
  ['a program that has answered is left to take its time', {}, undefined],
]) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = start(t, env);
    s.session.send('slow');
    if (!error) await s.next('about');
    t.mock.timers.tick(60_000);
    if (error) assert.match(s.of('end')[0].error, error);
    else assert.deepEqual(s.of('end'), []);
    t.mock.timers.reset();
  });
}

// ---------------------------------------------------------------- Helpers that go on without a turn

const until = async (check) => { while (!check()) await sleep(10); };
const slow = { timeout: 15_000 };
const release = (s, how = '') => {
  fs.writeFileSync(path.join(s.cwd, 'release.tmp'), how);
  fs.renameSync(path.join(s.cwd, 'release.tmp'), path.join(s.cwd, 'release'));
};
const listed = (s) => s.of('helpers').at(-1)?.helpers ?? [];
const isAway = (s) => listed(s).some((one) => one.background && one.status === 'running');
const order = (s) => s.events.filter((e) => e.type === 'turn' || e.type === 'busy').map((e) => e.busy ?? e.status);
const requests = (s, subtype) => s.received().filter((m) => m.request?.subtype === subtype).map((m) => m.request);

test('a task in the background is told before the turn ends, and the turn Claude begins by itself has an end', slow, async (t) => {
  const s = start(t);
  s.session.send('background');
  await s.idle();
  const at = (check) => s.events.findIndex(check);
  assert.ok(at((e) => e.type === 'helpers') < at((e) => e.type === 'turn'));
  assert.ok(isAway(s));
  assert.equal(listed(s)[0].name, 'Look around');
  assert.equal(listed(s)[0].kind, 'agent');
  release(s);
  await s.idle(2);
  assert.deepEqual(order(s), [true, 'done', false, true, 'done', false]);
  await until(() => !isAway(s));
  assert.equal(listed(s)[0].status, 'done');
  assert.equal(listed(s)[0].tokens, 1200);
});

test('without a turn to follow, work is over only after a moment', slow, async (t) => {
  const s = start(t);
  s.session.send('background');
  await s.idle();
  release(s, 'quiet');
  await until(() => listed(s).some((one) => one.id === 'waking'));
  assert.ok(isAway(s), 'still at work while a turn may follow');
  await until(() => !isAway(s));
});

test('Stop without a turn ends the tasks, says that it was stopped, and stays usable', slow, async (t) => {
  const s = start(t);
  s.session.send('background');
  await s.idle();
  s.session.stop();
  assert.equal(s.of('turn').at(-1).status, 'stopped');
  await until(() => !isAway(s));
  assert.equal(requests(s, 'stop_task').length, 1);
  assert.equal(requests(s, 'interrupt').length, 0);
  assert.equal(listed(s)[0].status, 'stopped');
  s.session.send('hi');
  await s.idle(3);
  assert.equal(s.of('turn').at(-1).status, 'done');
});

test('a turn that begins after Stop is interrupted', slow, async (t) => {
  const s = start(t);
  s.session.send('background wakes');
  await s.idle();
  s.session.stop();
  await until(() => order(s).at(-1) === false && s.of('turn').length === 3);
  assert.deepEqual(s.of('turn').map((e) => e.status), ['done', 'stopped', 'stopped']);
  assert.equal(requests(s, 'interrupt').length, 1);
});

test('a task that does not stop ends the program', slow, async (t) => {
  const s = start(t);
  s.session.send('background stubborn');
  await s.idle();
  s.session.stop();
  const end = await s.next('end');
  assert.equal(end.error, undefined);
  assert.match(s.of('notice').at(-1).text, /did not stop, so Claude was ended/);
});

test('a permission question of a task stays after the turn, and Stop says no', slow, async (t) => {
  const s = start(t);
  s.session.send('background asking');
  const ask = await s.next('ask');
  await s.idle();
  assert.deepEqual(s.of('asked'), []);
  s.session.stop();
  assert.deepEqual(s.of('asked'), [{ type: 'asked', id: ask.id, choice: 'deny' }]);
});

test('a helper of a turn is listed, what is ambient is not, and a new message clears it', slow, async (t) => {
  const s = start(t);
  s.session.send('helpers');
  await s.idle();
  await until(() => listed(s)[0]?.status === 'done');
  assert.deepEqual(listed(s).map((one) => [one.name, one.background, one.detail]), [['Count the files', false, 'Counted']]);
  s.session.send('hi');
  await until(() => !listed(s).length);
});

test('effort and ultracode change without a restart, and what the model uses is told', slow, async (t) => {
  const s = start(t, { FAKE_CLAUDE_XHIGH: '1' });
  const about = await s.next('about');
  assert.deepEqual(about.models[0].efforts, ['low', 'high', 'xhigh', 'ultracode']);
  assert.deepEqual(about.styles, ['default', 'Concise']);
  assert.deepEqual(about.can, ['goal', 'tools', 'suggest']);
  assert.equal(s.session.setOptions({ effort: 'ultracode' }), true);
  await until(() => s.of('options').at(-1).effort === 'ultracode');
  assert.equal(s.session.setOptions({ effort: 'low' }), true);
  await until(() => s.of('options').at(-1).effort === 'low');
  assert.deepEqual(requests(s, 'apply_flag_settings').map((r) => r.settings), [
    { effortLevel: 'xhigh', ultracode: true }, { effortLevel: 'low', ultracode: false },
  ]);
  assert.equal(s.session.setOptions({ effort: null }), false);
  assert.equal(s.session.setOptions({ effort: 'low', style: 'Concise' }), false);
  assert.doesNotMatch(JSON.stringify(s.events), /settings-secret/);
});

test('ultracode is not offered where Claude says it cannot', slow, async (t) => {
  const s = start(t, { FAKE_CLAUDE_XHIGH: '1', FAKE_CLAUDE_NO_ULTRA: '1' });
  assert.deepEqual((await s.next('about', 2)).models[0].efforts, ['low', 'high', 'xhigh']);
});

test('suggestions are asked for only when wanted', slow, async (t) => {
  const s = start(t, {}, { suggestions: true });
  s.session.send('hi');
  assert.deepEqual(await s.next('suggestion'), { type: 'suggestion', text: 'Run the tests' });
  assert.equal(requests(s, 'initialize')[0].promptSuggestions, true);
  const without = start(t);
  without.session.send('hi');
  await without.idle();
  assert.equal(requests(without, 'initialize')[0].promptSuggestions, undefined);
});

test('a goal is shown, and Stop does not let it go on', slow, async (t) => {
  const s = start(t);
  s.session.setGoal('run forever');
  assert.deepEqual(s.of('goal')[0].goal, { text: 'run forever', status: 'active' });
  await s.next('text');
  await until(() => s.of('goal').at(-1).goal?.rounds === 1);
  s.session.stop();
  await s.idle();
  assert.deepEqual(s.of('turn').map((e) => e.status), ['stopped']);
  assert.equal(s.of('goal').at(-1).goal, null);
  assert.deepEqual(s.received().filter((m) => m.type === 'user').map((m) => m.message.content), ['/goal run forever', '/goal clear']);
});

test('only a message that the user typed says so', slow, async (t) => {
  const s = start(t);
  s.session.send('typed', undefined, { human: true });
  await s.idle();
  s.session.send('made');
  await s.idle(2);
  assert.deepEqual(s.received().filter((m) => m.type === 'user').map((m) => m.origin), [{ kind: 'human' }, undefined]);
});

test('connected tools are named with their state, and nothing of their settings', slow, async (t) => {
  const s = start(t);
  const tools = await s.session.tools();
  assert.deepEqual(tools.map(({ note, ...one }) => one), [
    { name: 'files', status: 'ready', tools: 2 }, { name: 'web', status: 'failed' }, { name: 'mail', status: 'signIn' },
  ]);
  assert.equal(tools[1].note.length, 200);
  assert.doesNotMatch(JSON.stringify(tools), /config-secret/);
  assert.deepEqual(s.of('user'), []);
});

test('a workflow is asked about with its whole script, and never allowed for longer', slow, async (t) => {
  const script = `export const meta = { name: 'review' }\n${'await agent("look");\n'.repeat(300)}`;
  const { ask } = await asked(t, 'Workflow', { script, description: 'Looks twice' });
  assert.equal(ask.detail, script);
  assert.deepEqual(ask.notes, ['Description: Looks twice']);
  assert.deepEqual(ask.choices.map((c) => c.id), ['allow', 'deny']);
  const file = await asked(t, 'Workflow', { script: 'not this', scriptPath: 'w.js' }, undefined,
    (cwd) => fs.writeFileSync(path.join(cwd, 'w.js'), 'this one runs'));
  assert.equal(file.ask.detail, 'this one runs');
  assert.ok(file.ask.notes.includes('Runs the script in w.js'));
});
