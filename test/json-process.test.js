'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startJsonProcess } = require('../lib/json-process');

/** Runs a small Node program and resolves when it has ended. */
function run(code, { env, use } = {}) {
  return new Promise((resolve) => {
    const messages = [];
    const child = startJsonProcess({
      program: process.execPath, args: ['-e', code], cwd: '/', env,
      onMessage: (message) => { messages.push(message); use?.(child, message); },
      onExit: (end) => resolve({ messages, end }),
    });
  });
}

test('reads messages however they are cut up, and skips lines that are not JSON', async () => {
  const { messages, end } = await run(`
    process.stdout.write('{"a":"caf'); process.stdout.write(Buffer.from([0xc3]));
    setTimeout(() => { process.stdout.write(Buffer.from([0xa9])); process.stdout.write('"}\\nnoise\\n5\\n{"b":2}\\n'); }, 50);
  `);
  assert.deepEqual(messages, [{ a: 'café' }, { b: 2 }]);
  assert.deepEqual(end, { code: 0 });
});

test('sends one line per message, and stop lets the program finish', async () => {
  const { messages, end } = await run(`
    console.log('{"ready":true}');
    require('readline').createInterface({ input: process.stdin })
      .on('line', (line) => console.log(JSON.stringify({ got: JSON.parse(line) })))
      .on('close', () => console.log('{"bye":true}'));
  `, { use: (child, m) => { if (m.ready) child.send({ text: 'two\nlines' }); if (m.got) child.stop(); } });
  assert.deepEqual(messages, [{ ready: true }, { got: { text: 'two\nlines' } }, { bye: true }]);
  assert.equal(end.code, 0);
});

test('reports a program that fails or does not exist, once', async () => {
  const { end } = await run('console.error("went wrong"); process.exit(3)');
  assert.deepEqual(end, { code: 3, error: 'went wrong' });
  const missing = await new Promise((resolve) => {
    startJsonProcess({ program: '/nowhere/x', args: [], cwd: '/', onMessage() {}, onExit: resolve });
  });
  assert.match(missing.error, /ENOENT/);
});

test('removes variables set to null, and those of VS Code itself', async () => {
  Object.assign(process.env, { AB_REMOVE: '1', AB_KEEP: '1', VSCODE_AB: '1', ELECTRON_AB: '1' });
  const { messages } = await run(
    'console.log(JSON.stringify({ names: Object.keys(process.env).filter((n) => /AB(_|$)/.test(n)).sort() }))',
    { env: { AB_REMOVE: null, AB_NEW: 'x' } },
  );
  assert.deepEqual(messages, [{ names: ['AB_KEEP', 'AB_NEW'] }]);
});

test('ends although a program it started still holds the pipes open', { timeout: 3000 }, async () => {
  const { messages, end } = await run(`
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'],
      { stdio: 'inherit' });
    process.stdout.write(JSON.stringify({ pid: child.pid }) + '\\n', () => process.exit(0));
  `);
  process.kill(messages[0].pid);
  assert.deepEqual(end, { code: 0 });
});

test('a message that the caller cannot handle does not stop the ones after it', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { messages } = await run('console.log(\'{"a":1}\\n{"b":2}\')', { use: (child, m) => { if (m.a) throw new TypeError('bad'); } });
  assert.deepEqual(messages, [{ a: 1 }, { b: 2 }]);
  assert.equal(console.error.mock.callCount(), 1);
});

// A program that closes what it talks through, and lives on.
const SILENT = (more = '') => `${more} console.log(JSON.stringify({ pid: process.pid })); require('fs').closeSync(1); setInterval(() => {}, 1000);`;
const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

for (const [name, code] of [['', SILENT()], [', also when it ignores SIGTERM', SILENT("process.on('SIGTERM', () => {});")]]) {
  test(`a program that stops talking is ended${name}`, { timeout: 10_000 }, async () => {
    let ends = 0;
    const messages = [];
    await new Promise((resolve) => {
      startJsonProcess({
        program: process.execPath, args: ['-e', code], cwd: '/',
        onMessage: (message) => messages.push(message),
        onExit: () => { ends += 1; setTimeout(resolve, 100); },
      });
    });
    assert.equal(ends, 1);
    assert.equal(isAlive(messages[0].pid), false);
  });
}

test('stopping at once a program that has stopped talking kills after one wait, not two', { timeout: 10_000 }, async () => {
  let child;
  let started;
  await new Promise((resolve) => {
    child = startJsonProcess({
      program: process.execPath, args: ['-e', SILENT("process.on('SIGTERM', () => {});")], cwd: '/',
      onMessage: () => setTimeout(() => { started = Date.now(); child.stop(true); }, 200),
      onExit: resolve,
    });
  });
  assert.ok(Date.now() - started < 4500, `took ${Date.now() - started} ms`);
});
