'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLog, saveLog, loadLog } = require('../lib/chat-log');

function place(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'task');
  fs.mkdirSync(folder);
  return { storage: path.join(root, 'storage'), chat: { folder, agent: 'claude', isReview: false } };
}

test('a conversation comes back from disk as it was, for this agent and role only', (t) => {
  const { storage, chat } = place(t);
  const log = createLog();
  log.add({ type: 'session', id: 's1', model: 'm' });
  log.add({ type: 'busy', busy: true });
  log.add({ type: 'user', text: 'hi' });
  log.add({ type: 'text', id: 't', delta: 'Hel' });
  log.add({ type: 'text', id: 't', delta: 'lo' });
  log.add({ type: 'tool', id: 'c', kind: 'command', title: 'Run x', status: 'running' });
  log.add({ type: 'output', id: 'c', delta: 'out' });
  saveLog(storage, chat, log);
  const back = loadLog(storage, chat);
  assert.deepEqual(back.events(), log.events());
  assert.equal(back.isBusy(), true);
  assert.equal(back.sessionId(), 's1');
  assert.equal(loadLog(storage, { ...chat, agent: 'astra' }), null);
  assert.equal(loadLog(storage, { ...chat, isReview: true }), null);
  assert.equal(fs.statSync(storage).mode & 0o077, 0, 'only the user can read it');
});

test('a very long conversation can still be continued', (t) => {
  const { storage, chat } = place(t);
  const log = createLog();
  log.add({ type: 'session', id: 's1' });
  for (let i = 0; i < 1500; i += 1) log.add({ type: 'user', text: `message ${i}` });
  saveLog(storage, chat, log);
  const back = loadLog(storage, chat);
  assert.equal(back.sessionId(), 's1');
  const texts = back.events().filter((e) => e.type === 'user');
  assert.equal(texts.length, 1000);
  assert.equal(texts.at(-1).text, 'message 1499');
});

test('a new task with the name of an old one does not get its conversation', (t) => {
  const { storage, chat } = place(t);
  const log = createLog();
  log.add({ type: 'session', id: 's1' });
  saveLog(storage, chat, log);
  fs.renameSync(chat.folder, `${chat.folder}-old`);
  assert.equal(loadLog(storage, chat), null);
  fs.mkdirSync(chat.folder);
  assert.equal(loadLog(storage, chat), null);
});

test('a damaged file is the same as no conversation', (t) => {
  const { storage, chat } = place(t);
  const log = createLog();
  log.add({ type: 'session', id: 's1' });
  saveLog(storage, chat, log);
  const [name] = fs.readdirSync(storage);
  fs.writeFileSync(path.join(storage, name), '{"made":');
  assert.equal(loadLog(storage, chat), null);
});

test('settling closes open questions and unfinished steps', () => {
  const log = createLog();
  log.add({ type: 'busy', busy: true });
  log.add({ type: 'tool', id: 'c', title: 'Run x', status: 'running' });
  log.add({ type: 'ask', id: 'q', title: 'Run x', choices: [] });
  assert.equal(log.openAsks().length, 1);
  log.settle();
  assert.equal(log.openAsks().length, 0);
  assert.equal(log.isBusy(), false);
  assert.equal(log.events().find((e) => e.type === 'tool').status, 'failed');
});
