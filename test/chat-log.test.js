'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLog, saveLog, loadLog, listLogs } = require('../lib/chat-log');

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
  const name = fs.readdirSync(storage).find((file) => file.endsWith('.json'));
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

test('every conversation is a file of its own, listed newest first, with its options', (t) => {
  const { storage, chat } = place(t);
  const talk = (text, at) => {
    const log = createLog();
    log.add({ type: 'user', text });
    Object.assign(log, { at, options: { model: 'm', effort: null, mode: 'plan' } });
    saveLog(storage, chat, log);
    return log;
  };
  const first = talk('fix the bug\nplease', 1000);
  const second = talk('x'.repeat(100), 2000);
  saveLog(storage, chat, createLog()); // An empty one is shown next, but not listed.
  assert.deepEqual(listLogs(storage, chat), [
    { id: second.id, title: 'x'.repeat(60), at: 2000, messages: 1 },
    { id: first.id, title: 'fix the bug', at: 1000, messages: 1 },
  ]);
  assert.equal(loadLog(storage, chat), null);
  assert.equal(loadLog(storage, chat, first.id).options.mode, 'plan');
  assert.equal(loadLog(storage, chat, '../../x'), null);
  saveLog(storage, chat, loadLog(storage, chat, first.id));
  assert.equal(loadLog(storage, chat).id, first.id);
  assert.deepEqual(listLogs(storage, { ...chat, agent: 'astra' }), []);
});

test('a conversation saved by version 0.2.0 still opens and is listed', (t) => {
  const { storage, chat } = place(t);
  const name = crypto.createHash('sha256').update(JSON.stringify([chat.folder, chat.agent, chat.isReview])).digest('hex');
  fs.mkdirSync(storage);
  const made = fs.statSync(chat.folder).birthtimeMs;
  const events = [{ type: 'user', text: 'old words' }, { type: 'session', id: 's0' }];
  fs.writeFileSync(path.join(storage, `${name.slice(0, 32)}.json`), JSON.stringify({ made, events }));
  assert.equal(loadLog(storage, chat).sessionId(), 's0');
  const [entry] = listLogs(storage, chat);
  assert.deepEqual([entry.id, entry.title, entry.messages], ['0', 'old words', 1]);
  saveLog(storage, chat, createLog());
  assert.equal(loadLog(storage, chat), null);
  assert.equal(loadLog(storage, chat, '0').sessionId(), 's0');
});

test('an answer that ends with a question says so until the next message', () => {
  const log = createLog();
  const answer = (text) => {
    for (const event of [{ type: 'user', text: 'go' }, { type: 'text', id: `a${Math.random()}`, text }]) log.add(event);
    log.lastTurn = 'done';
    return log.live(false);
  };
  for (const [text, line] of [
    ['Done.\n\nShall I go on?', 'Shall I go on?'],
    ['**Shall I?**  \n\n  ', '**Shall I?**'],
    ['(see `a?`)', '(see `a?`)'],
    ['He asked "why?"', 'He asked "why?"'],
    ['続けますか？', '続けますか？'],
    ['<img src=x onerror=1>?', '<img src=x onerror=1>?'],
  ]) assert.deepEqual(answer(text), { line: `Asked: ${line}`, kind: 'asked' }, text);
  for (const text of ['Why? Because.', 'What?\nDone.', '```\nx\n```', '?\n**', '', `${'*'.repeat(1e6)}x`]) assert.deepEqual(answer(text), {});
  assert.equal(answer(`${'long '.repeat(100)}?`).line.length, 120);

  answer('Again?');
  assert.deepEqual(log.live(false, true), {}, 'a team that goes on asks nobody');
  assert.equal(log.live(true).line, 'Thinking', 'a message is on its way');
  for (const how of ['stopped', 'failed', undefined]) {
    log.lastTurn = how;
    assert.deepEqual(log.live(false), {}, String(how));
  }
  log.lastTurn = 'done';
  log.add({ type: 'user', text: 'yes' });
  assert.deepEqual(log.live(false), {}, 'the question before the last message is answered');
});
