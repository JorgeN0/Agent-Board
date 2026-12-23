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

function start(t, env = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-'));
  const log = path.join(cwd, 'received.log');
  const events = [];
  let check = () => {};
  const session = startClaudeSession({
    program: FAKE, args: [], cwd,
    env: { ANTHROPIC_API_KEY: null, AGENT_BOARD_TEST_OUT: null, FAKE_CLAUDE_LOG: log, ...env },
    onEvent: (event) => { events.push(event); check(); },
  });
  t.after(() => {
    session.dispose();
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
  assert.deepEqual(s.received().map((m) => m.request?.subtype || m.type), ['initialize', 'user']);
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

test('messages sent while busy wait for the turn to end', options, async (t) => {
  const s = start(t);
  s.session.send('first');
  s.session.send('second');
  await s.idle(2);
  const order = s.events.filter((e) => e.type === 'turn' || e.type === 'busy').map((e) => e.busy ?? e.status);
  assert.deepEqual(order.slice(0, 5), [true, 'done', 'done', false]);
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
  while (s.received().length < 4) await sleep(10); // The turn can end before the interrupt is read.
  const sent = s.received().slice(2);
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
