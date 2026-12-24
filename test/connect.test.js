'use strict';

// The Connect page's host side, with a replaced check of the programs and small fake ones for signing in.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { createConnect } = require('../lib/connect');

const EXTRAS = ['copilot', 'cursor', 'qwen', 'kimi', 'vibe'];
const READY = { isReady: true, plan: 'Pro', models: 2 };
const SIGNED_OUT = { error: 'no', signIn: [{ id: 'account', label: 'Sign in' }] };

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(10)) {
    const result = check();
    if (result) return result;
  }
  throw new Error(`Waited too long for: ${what}`);
}

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A program that writes down how it was started. It ends at once, or with `waits` stays. */
function program(dir, name, { code = 0, waits = false, isStubborn = false } = {}) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const out = fs.fstatSync(1);
fs.writeFileSync(${JSON.stringify(`${file}.json`)}, JSON.stringify({
  pid: process.pid, args: process.argv.slice(2), cwd: process.cwd(),
  keys: ['ANTHROPIC_API_KEY', 'XAI_API_KEY'].filter((key) => key in process.env),
  isUnheard: out.isCharacterDevice() && out.rdev === fs.statSync('/dev/null').rdev,
}));
console.log('secret-token');
${isStubborn ? "process.on('SIGTERM', () => {});" : ''}
${waits ? 'setInterval(() => {}, 1000);' : `process.exit(${code});`}
`, { mode: 0o755 });
  return file;
}

/** `checks` says what the check of an agent finds. No program is installed unless `installed` names it. */
function open(t, { installed = ['claude', 'astra'], checks = {}, saved, answer, logins = {}, removing } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-connect-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })); // A program may still write there.
  // Local also needs Ollama on the PATH, which this computer may or may not have.
  const searchPath = process.env.PATH;
  t.after(() => { process.env.PATH = searchPath; });
  fs.mkdirSync(path.join(dir, 'bin'));
  program(path.join(dir, 'bin'), 'ollama');
  process.env.PATH = path.join(dir, 'bin');
  const at = (id) => (installed.includes(id) ? program(dir, id, logins[id]) : `/nowhere/${id}`);
  const settings = {
    claudePath: at('claude'), codexPath: at('astra'),
    programs: Object.fromEntries(['gemini', 'grok', ...EXTRAS].map((id) => [id, at(id)])),
  };
  const host = {
    posted: [], asked: [], links: [], checked: [], removed: [], changes: 0,
    memory: new Map(saved === undefined ? [] : [['agentBoard.connected', saved]]),
    record: (id) => JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')),
    hasStarted: (id) => fs.existsSync(path.join(dir, `${id}.json`)),
  };
  const connect = createConnect({
    memory: { get: (key) => host.memory.get(key), update: (key, value) => { host.memory.set(key, value); } },
    settings: () => settings,
    folder: path.join(dir, 'storage'),
    check: async (id) => {
      host.checked.push(id);
      return typeof checks[id] === 'function' ? checks[id]() : checks[id] ?? READY;
    },
    confirm: async (title, detail, buttons) => {
      host.asked.push({ title, detail, buttons });
      return answer ? buttons[0] : undefined;
    },
    openLink: (address) => host.links.push(address),
    post: (message) => host.posted.push(structuredClone(message)),
    onChange: () => { host.changes += 1; },
    removeCopies: async () => {
      host.removed.push(host.memory.get('agentBoard.connected'));
      await removing?.();
    },
  });
  t.after(() => connect.dispose());
  const programs = () => host.posted.at(-1).programs;
  const one = (id) => programs().find((p) => p.id === id);
  return { ...host, host, connect, programs, one, send: (name, id, method) => connect.receive({ name, id, method }) };
}

test('the programs come in their order, each with what is true for it', async (t) => {
  const { connect, programs, one } = open(t, {
    installed: ['claude', 'astra', 'gemini', 'grok'],
    checks: { astra: SIGNED_OUT, gemini: { error: 'It broke.' } },
  });
  await connect.open();
  assert.deepEqual(programs().map((p) => [p.id, p.state]), [
    ['claude', 'ready'], ['astra', 'signedOut'], ['gemini', 'failed'], ['grok', 'ready'], ['local', 'ready'],
  ]);
  assert.deepEqual([one('claude').isOn, one('claude').isFixed, one('grok').isOn, one('grok').isFixed], [true, true, false, false]);
  assert.deepEqual(one('astra').signIn, SIGNED_OUT.signIn);
  assert.equal(one('gemini').detail, 'It broke.');
  assert.match(one('grok').detail, /your plan: Pro\. It has not been tried/);
  assert.match(one('local').detail, /2 models found/);
});

test('a program that is not there is missing, and an extra one is only shown when it is', async (t) => {
  const none = open(t, { installed: [] });
  await none.connect.open();
  assert.deepEqual(none.programs().map((p) => p.id), ['claude', 'astra', 'gemini', 'grok', 'local']);
  assert.ok(none.programs().every((p) => p.state === 'missing' && p.install.text));
  assert.deepEqual(none.host.checked, []);

  const some = open(t, { installed: ['qwen'] });
  await some.connect.open();
  assert.equal(some.one('qwen').state, 'ready');
  assert.equal(some.one('copilot'), undefined);
  await some.send('help', 'copilot'); // It has no page of its own about installing.
  await some.send('help', 'gemini');
  assert.deepEqual(some.host.links, ['https://antigravity.google/docs/cli/acp/']);
});

test('at most two programs are checked at once, however often the page is opened', async (t) => {
  let running = 0;
  let most = 0;
  const slow = async () => {
    running += 1;
    most = Math.max(most, running);
    await sleep(20);
    running -= 1;
    return READY;
  };
  const installed = ['claude', 'astra', 'gemini', 'grok'];
  const { connect, send, host } = open(t, { installed, checks: Object.fromEntries(installed.map((id) => [id, slow])) });
  await Promise.all([connect.open(true), send('open')]);
  assert.equal(most, 2);
  assert.deepEqual([...host.checked].sort(), ['astra', 'claude', 'gemini', 'grok', 'local']);
});

test('a check that throws is a failure, not a card that stays at checking', async (t) => {
  const { connect, one } = open(t, { checks: { claude: () => { throw new Error('boom'); } } });
  await connect.open();
  assert.deepEqual([one('claude').state, one('claude').detail], ['failed', 'boom']);
});

test('signing in runs the program\'s own login, without keys, and hears nothing it says', async (t) => {
  for (const name of ['ANTHROPIC_API_KEY', 'XAI_API_KEY']) process.env[name] = 'must-not-arrive';
  t.after(() => ['ANTHROPIC_API_KEY', 'XAI_API_KEY'].forEach((name) => delete process.env[name]));
  let isIn = false;
  const check = () => (isIn ? READY : SIGNED_OUT);
  const { connect, send, one, host } = open(t, {
    installed: ['claude', 'astra', 'grok'], checks: { claude: check, grok: check },
  });
  await connect.open();
  isIn = true;
  // Claude loses what it could be billed by. Another company's agent gets no key at all.
  for (const [id, args, keys] of [['claude', ['auth', 'login', '--claudeai'], ['XAI_API_KEY']], ['grok', ['login'], []]]) {
    await send('signIn', id, 'account');
    const got = host.record(id);
    assert.deepEqual([got.args, got.keys, got.isUnheard], [args, keys, true], id);
    assert.equal(path.basename(got.cwd), 'storage');
    assert.equal(one(id).state, 'ready');
  }
  assert.doesNotMatch(JSON.stringify(host.posted), /secret-token/);
});

test('a login that fails says so', async (t) => {
  const { connect, send, one } = open(t, { checks: { claude: SIGNED_OUT }, logins: { claude: { code: 1 } } });
  await connect.open();
  await send('signIn', 'claude', 'account');
  assert.match(one('claude').detail, /^Signing in was not finished\. Sign in to use Claude\./);
});

test('what was not offered, and unknown names, do nothing', async (t) => {
  const { connect, send, host } = open(t, { checks: { claude: SIGNED_OUT } });
  await connect.open();
  const posted = host.posted.length;
  await send('signIn', 'claude', 'api-key');
  await send('signIn', 'astra', 'account'); // It is signed in: nothing was offered.
  for (const id of ['__proto__', 'constructor', 'nobody', 7, undefined]) {
    for (const name of ['check', 'signIn', 'cancel', 'on', 'off', 'help']) await send(name, id, 'account');
  }
  for (const name of ['__proto__', 'constructor', 'dispose', undefined]) await send(name, 'claude');
  await connect.receive();
  assert.equal(host.posted.length, posted);
  assert.equal(host.hasStarted('claude') || host.hasStarted('astra'), false);
  assert.deepEqual([host.links, host.asked, host.memory.size], [[], [], 0]);
});

test('Cancel and Dispose end a running login', async (t) => {
  for (const how of ['cancel', 'dispose']) {
    const { connect, send, one, host } = open(t, { checks: { claude: SIGNED_OUT }, logins: { claude: { waits: true } } });
    await connect.open();
    const running = send('signIn', 'claude', 'account');
    assert.equal(one('claude').state, 'signingIn');
    await until(() => host.hasStarted('claude'), 'the login');
    const { pid } = host.record('claude');
    if (how === 'cancel') await send('cancel', 'claude');
    else connect.dispose();
    await running;
    assert.equal(isAlive(pid), false, how);
    if (how === 'cancel') assert.equal(one('claude').detail, 'Sign in to use Claude.', 'no complaint about it');
  }
});

test('a login is given ten minutes', async (t) => {
  const { connect, send, one } = open(t, { checks: { claude: SIGNED_OUT }, logins: { claude: { waits: true } } });
  await connect.open();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = send('signIn', 'claude', 'account');
  t.mock.timers.tick(10 * 60_000);
  await running;
  assert.match(one('claude').detail, /^Signing in was not finished\./);
});

test('switching on asks first, and only for one that is ready', async (t) => {
  const installed = ['claude', 'astra', 'gemini', 'grok'];
  const no = open(t, { installed, checks: { grok: SIGNED_OUT } });
  await no.send('on', 'gemini'); // Not looked at yet.
  await no.connect.open();
  await no.send('on', 'grok');
  assert.deepEqual(no.host.asked, []);
  await no.send('on', 'gemini');
  assert.equal(no.host.asked.length, 1);
  assert.match(no.host.asked[0].detail, /Keys in your environment are not passed on/);
  assert.deepEqual([no.one('gemini').isOn, no.host.memory.size, no.host.changes], [false, 0, 0]);

  const yes = open(t, { installed, answer: true });
  await yes.connect.open();
  await yes.send('on', 'gemini');
  await yes.send('on', 'local');
  assert.deepEqual(yes.connect.available(), ['claude', 'astra', 'gemini', 'local']);
  assert.deepEqual([yes.host.asked.length, yes.host.changes, yes.one('gemini').isOn], [2, 2, true]);
  await yes.send('off', 'gemini');
  assert.deepEqual(yes.connect.available(), ['claude', 'astra', 'local']);
});

test('Claude and Codex cannot be switched off', async (t) => {
  const { connect, send, host } = open(t);
  await connect.open();
  await send('off', 'claude');
  await send('off', 'astra');
  assert.deepEqual(connect.available(), ['claude', 'astra']);
  assert.equal(host.changes, 0);
});

test('what was saved can be anything', (t) => {
  for (const saved of [null, 'gemini', 7, { gemini: true }, ['__proto__', 'constructor', 5]]) {
    assert.deepEqual(open(t, { saved }).connect.available(), ['claude', 'astra'], JSON.stringify(saved));
  }
  assert.deepEqual(open(t, { saved: ['nobody', 'grok'] }).connect.available(), ['claude', 'astra', 'grok']);
});

test('nothing is posted while the page is closed', async (t) => {
  const { connect, send, host } = open(t);
  await send('check', 'claude');
  assert.deepEqual(host.posted, []);
  await connect.open(true);
  assert.equal(host.posted[0].open, true);
  await send('close');
  const posted = host.posted.length;
  await send('check', 'claude');
  assert.equal(host.posted.length, posted);
});

test('Local asks too, and says what it adds to Ollama', async (t) => {
  const no = open(t);
  await no.connect.open();
  await no.send('on', 'local');
  assert.equal(no.host.asked.length, 1);
  assert.match(no.host.asked[0].detail, /copy with more room.*"agent-board\/".*Turning this off deletes the copies/s);
  assert.deepEqual([no.one('local').isOn, no.host.memory.size, no.host.changes, no.host.removed], [false, 0, 0, []]);
});

for (const [name, removing] of [['', undefined], [', also when that fails', async () => { throw new Error('Ollama is not running'); }]]) {
  test(`switching Local off removes the copies${name}`, async (t) => {
    const { connect, send, one, host } = open(t, { saved: ['local', 'gemini'], removing });
    await connect.open();
    await send('off', 'gemini');
    assert.deepEqual(host.removed, []);
    await send('off', 'local');
    assert.deepEqual(host.removed, [[]]);
    assert.deepEqual([one('local').isOn, connect.available(), host.changes], [false, ['claude', 'astra'], 2]);
  });
}

test('closing waits until a login that will not stop has been killed', async (t) => {
  const { connect, send, record, hasStarted } = open(t, { checks: { claude: SIGNED_OUT }, logins: { claude: { waits: true, isStubborn: true } } });
  await send('check', 'claude');
  send('signIn', 'claude', 'account');
  await until(() => hasStarted('claude'), 'the login to start');
  await sleep(100); // Until it listens for the signal.
  const { pid } = record('claude');
  await connect.dispose();
  assert.equal(isAlive(pid), false);
});

test('an agent that is installed but not turned on is among the others, and cannot be picked', (t) => {
  const { connect } = open(t, { installed: ['claude', 'astra', 'gemini', 'qwen'] });
  assert.deepEqual(connect.others(), ['gemini', 'local', 'qwen']);
  assert.deepEqual(connect.available(), ['claude', 'astra']);
});

test('use asks first, turns the agent on only when the user agrees, and always answers', async (t) => {
  const installed = ['claude', 'astra', 'gemini'];
  for (const answer of [false, true]) {
    const { send, connect, host } = open(t, { installed, answer });
    await send('use', 'gemini');
    assert.equal(host.asked.length, 1);
    assert.equal(connect.available().includes('gemini'), answer);
    assert.equal(connect.others().includes('gemini'), !answer);
    assert.deepEqual(host.posted.at(-1), { type: 'used', id: 'gemini' });
  }
});

test('use shows the Connect page instead of asking when the agent is not ready, and still answers', async (t) => {
  const { send, host } = open(t, { installed: ['gemini'], checks: { gemini: SIGNED_OUT }, answer: true });
  await send('use', 'gemini');
  assert.deepEqual(host.asked, []);
  assert.ok(host.posted.some((message) => message.open));
  assert.ok(host.posted.some((message) => message.type === 'used' && message.id === 'gemini'));
});
