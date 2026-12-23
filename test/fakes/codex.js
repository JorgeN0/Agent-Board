#!/usr/bin/env node
'use strict';

// Stands in for `codex app-server`. What it does depends on a word in the message.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const waiting = new Map(); // Our requests to the client.
let cwd;
let threadId;
let turnId;
let turns = 0;
let lastRequest = 0;
let timer;

const notify = (method, params) => send({ method, params: { threadId, turnId, ...params } });
const started = (item) => notify('item/started', { item });
const completed = (item) => notify('item/completed', { item });
const newId = (kind) => `${kind}-${process.pid}-${turns}`;

function request(method, params, then) {
  const id = lastRequest++;
  waiting.set(id, then);
  send({ id, method, params: { threadId, turnId, startedAtMs: 0, ...params } });
  return id;
}

function finish(status = 'completed') {
  clearInterval(timer);
  notify('turn/completed', { turn: { id: turnId, status } });
  turnId = undefined;
}

function say(pieces) {
  const id = newId('message');
  started({ type: 'agentMessage', id, text: '' });
  for (const delta of pieces) notify('item/agentMessage/delta', { itemId: id, delta });
  completed({ type: 'agentMessage', id, text: pieces.join('') });
}

const report = (answer) => {
  say([JSON.stringify(answer.result ?? answer.error)]);
  finish();
};

const turnKinds = {
  run() {
    const id = newId('command');
    const item = { type: 'commandExecution', id, command: "/bin/zsh -lc 'echo hello'", cwd, status: 'inProgress' };
    started(item);
    request('item/commandExecution/requestApproval', { itemId: id, command: item.command, cwd, reason: 'To say hello' }, (answer) => {
      const ran = answer.result.decision !== 'decline';
      if (ran) notify('item/commandExecution/outputDelta', { itemId: id, delta: 'hello\n' });
      completed({ ...item, status: ran ? 'completed' : 'declined', ...(ran && { aggregatedOutput: 'hello\n', exitCode: 0 }) });
      report(answer);
    });
  },
  edit() {
    const id = newId('change');
    const file = path.join(cwd, 'a.txt');
    const item = { type: 'fileChange', id, status: 'inProgress', changes: [{ path: file, kind: { type: 'add' }, diff: 'new\n' }] };
    started(item);
    request('item/fileChange/requestApproval', { itemId: id }, (answer) => {
      const accepted = answer.result.decision !== 'decline';
      if (accepted) fs.writeFileSync(file, 'new\n');
      completed({ ...item, status: accepted ? 'completed' : 'declined' });
      report(answer);
    });
  },
  permission() {
    const permissions = { network: { enabled: true }, fileSystem: { read: null, write: ['/somewhere'] } };
    request('item/permissions/requestApproval', { itemId: newId('permission'), cwd, permissions, reason: 'To download' }, report);
  },
  blind() {
    request('item/fileChange/requestApproval', { itemId: 'never-seen' }, (first) => {
      request('item/commandExecution/requestApproval', { itemId: newId('command') }, (second) => {
        say([JSON.stringify([first.result, second.result])]);
        finish();
      });
    });
  },
  stdin() {
    request('item/commandExecution/requestApproval', { itemId: newId('command'), kind: 'writeStdin', command: 'yes' }, report);
  },
  movefile() {
    const id = newId('change');
    const changes = [{ path: 'a.txt', kind: { type: 'update', move_path: '../b.txt' }, diff: '@@ -1 +1 @@\n-a\n+b' }];
    started({ type: 'fileChange', id, status: 'inProgress', changes });
    request('item/fileChange/requestApproval', { itemId: id }, report);
  },
  helperpatch() {
    const changes = [{ path: 'helped.txt', kind: { type: 'add' }, diff: 'x\n' }];
    notify('item/fileChange/patchUpdated', { threadId: 'a-helper', itemId: 'patched', changes });
    request('item/fileChange/requestApproval', { threadId: 'a-helper', itemId: 'patched' }, report);
  },
  abandon() {
    request('item/commandExecution/requestApproval', { itemId: newId('command'), command: 'ls' }, () => {});
    finish();
  },
  spend() {
    const rateLimits = { primary: { usedPercent: 100 }, credits: { hasCredits: true, unlimited: false } };
    notify('account/rateLimits/updated', { rateLimits });
    notify('account/rateLimits/updated', { rateLimits });
    finish();
  },
  withdraw() {
    const requestId = request('item/commandExecution/requestApproval', { itemId: newId('command'), command: 'ls' }, () => {});
    notify('serverRequest/resolved', { requestId });
    finish();
  },
  unknown() {
    request('item/tool/call', {}, report);
  },
  slow() {
    const id = newId('message');
    timer = setInterval(() => notify('item/agentMessage/delta', { itemId: id, delta: 'word ' }), 100);
  },
  crash() {
    process.stderr.write('codex fell over\n', () => process.exit(1));
  },
  trouble() {
    notify('error', { error: { message: 'Reconnecting' }, willRetry: true });
    notify('error', { error: { message: 'Gave up' }, willRetry: false });
    const rateLimits = { primary: { usedPercent: 95, resetsAt: 1800000000 }, secondary: { usedPercent: 10 } };
    notify('account/rateLimits/updated', { rateLimits });
    notify('account/rateLimits/updated', { rateLimits });
    notify('turn/completed', { threadId: 'a-helper', turn: { id: 'other', status: 'completed' } });
    notify('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: 'It broke' } } });
  },
  answer() {
    const id = newId('reasoning');
    started({ type: 'reasoning', id, summary: [], content: [] });
    notify('item/reasoning/summaryTextDelta', { itemId: id, delta: 'Thinking' });
    completed({ type: 'reasoning', id, summary: ['Thinking'], content: [] });
    notify('turn/plan/updated', { plan: [{ step: 'Look', status: 'completed' }, { step: 'Answer', status: 'inProgress' }] });
    say(['**Hello** ', 'from ', 'Codex.']);
    const last = { totalTokens: 120 };
    notify('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 500 }, last, modelContextWindow: 1000 } });
    finish();
  },
};

function record(params) {
  const folder = process.env.AGENT_BOARD_TEST_OUT;
  if (!folder) return;
  const file = path.join(folder, `codex-${process.pid}-${Date.now()}.json`);
  const content = { args: process.argv.slice(2), cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null, thread: params };
  fs.writeFileSync(`${file}.part`, JSON.stringify(content));
  fs.renameSync(`${file}.part`, file);
}

function handle({ id, method, params, result, error }) {
  if (method === undefined) {
    const then = waiting.get(id);
    waiting.delete(id);
    then?.({ result, error });
  } else if (method === 'initialize') {
    send({ id, result: { userAgent: 'fake' } });
  } else if (method === 'account/read') {
    const type = process.env.CODEX_FAKE_API_KEY ? 'apiKey' : 'chatgpt';
    send({ id, result: { account: { type, planType: 'plus', email: 'someone@example.invalid' } } });
  } else if (method === 'thread/start' || method === 'thread/resume') {
    record(params);
    if (process.env.CODEX_FAKE_NO_THREAD) return send({ id, error: { code: -32000, message: 'no such thread' } });
    cwd = params.cwd;
    threadId = params.threadId || 'thread-1';
    const modelProvider = process.env.CODEX_FAKE_PROVIDER || 'openai';
    send({ id, result: { thread: { id: threadId }, model: params.model, modelProvider } });
  } else if (method === 'turn/start') {
    turns += 1;
    turnId = `turn-${turns}`;
    const { text } = params.input[0];
    send({ id, result: { turn: { id: turnId } } });
    notify('turn/started', { turn: { id: turnId } });
    const kind = Object.keys(turnKinds).find((word) => text.includes(word)) || 'answer';
    turnKinds[kind]();
  } else if (method === 'turn/interrupt') {
    send({ id, result: {} });
    if (params.turnId === turnId) finish('interrupted');
  }
}

readline.createInterface({ input: process.stdin })
  .on('line', (line) => handle(JSON.parse(line)))
  .on('close', () => process.exit(0));
