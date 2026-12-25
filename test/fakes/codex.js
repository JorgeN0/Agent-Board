#!/usr/bin/env node
'use strict';

// Stands in for `codex app-server`. What it does depends on a word in the message.
// AGENT_BOARD_TEST_OUT: a folder to record how threads were opened. FAKE_CODEX_LOG: a file that gets
// every line it receives. CODEX_FAKE_CONFIG: the user's settings it reports, as JSON.
// CODEX_FAKE_LIMITS: the reply to account/rateLimits/read, as JSON. CODEX_FAKE_FAST: the model has a
// fast speed. CODEX_FAKE_NO_MODELS: model/list fails. CODEX_FAKE_BLIND: its models take no pictures.
// As the real one may, it keeps the permissions of a turn for the thread and reports them on resume.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const script = require('./script');

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const waiting = new Map(); // Our requests to the client.
let cwd;
let threadId;
let turnId;
let turns = 0;
let lastRequest = 0;
let timer;
let onSteer;
let goal;

const CONFIG = {
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [] },
  reasoningEffort: 'low',
  ...JSON.parse(process.env.CODEX_FAKE_CONFIG || '{}'),
};
const effort = (reasoningEffort) => ({ reasoningEffort, description: reasoningEffort });
const MODELS = [
  { id: 'fake-astra', model: 'fake-astra', displayName: 'Fake Astra', description: 'The usual one', hidden: false,
    supportedReasoningEfforts: [effort('low'), effort('high')], defaultReasoningEffort: 'low', inputModalities: ['text', 'image'],
    ...(process.env.CODEX_FAKE_BLIND && { inputModalities: ['text'] }),
    ...(process.env.CODEX_FAKE_FAST && { serviceTiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed.' }] }) },
  { id: 'secret-model', model: 'secret-model', hidden: true },
];
const SKILLS = [{ cwd: '.', errors: [], skills: [
  { name: 'tidy', description: 'Tidy up', path: '/x/SKILL.md', scope: 'user', enabled: true },
  { name: 'off', description: 'Off', path: '/y/SKILL.md', scope: 'user', enabled: false },
] }];
const LIMITS = { rateLimits: {
  primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798015304 },
  secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: null },
  planType: 'plus',
} };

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

// Helpers of Codex: threads of their own, with a turn each.
const HELPER = { threadId: 'helper-1', turnId: 'helper-turn' };
let isStubborn = false;
const helper = (method, params) => notify(method, { ...HELPER, ...params });

function spawn(nickname = 'Robie') {
  send({ method: 'thread/started', params: { thread: {
    id: HELPER.threadId, parentThreadId: threadId, agentNickname: nickname, status: { type: 'idle' },
  } } });
  completed({
    type: 'collabAgentToolCall', id: newId('spawn'), tool: 'spawnAgent', status: 'completed', prompt: 'Look around',
    senderThreadId: threadId, receiverThreadIds: [HELPER.threadId], agentsStates: { [HELPER.threadId]: { status: 'pendingInit' } },
  });
  helper('turn/started', { turn: { id: HELPER.turnId } });
}

const helperCommand = (command, id = newId('helper-command')) => {
  const item = { type: 'commandExecution', id, command, cwd, status: 'inProgress' };
  helper('item/started', { item });
  return item;
};
const helperDone = (status = 'completed') => helper('turn/completed', { turn: { id: HELPER.turnId, status } });

/** The helper asks, and then runs a command that says what it was told. */
function helperAsks(method, params, then) {
  request(method, { ...HELPER, ...params }, (answer) => {
    helperCommand(`echo ${JSON.stringify(answer.result ?? answer.error)}`);
    then?.(answer);
  });
}

const turnKinds = {
  // A helper talks, works and asks while Codex waits for it.
  delegate(text) {
    spawn();
    helper('item/agentMessage/delta', { itemId: 'helper-message', delta: 'helper words' });
    helper('item/completed', { item: { type: 'agentMessage', id: 'helper-message', text: 'helper words' } });
    helper('item/reasoning/summaryTextDelta', { itemId: 'helper-thought', delta: 'helper thoughts' });
    helper('turn/plan/updated', { plan: [{ step: 'helper step', status: 'pending' }] });
    helper('thread/tokenUsage/updated', { tokenUsage: { total: { totalTokens: 700 }, last: { totalTokens: 9 } } });
    if (text.includes('crash')) return process.stderr.write('codex fell over\n', () => process.exit(1));
    const item = helperCommand('npm test');
    const after = (answer) => {
      helper('item/completed', { item: { ...item, status: 'completed' } });
      helperDone();
      say([JSON.stringify(answer.result ?? answer.error)]);
      finish();
    };
    if (text.includes('file')) {
      const change = { type: 'fileChange', id: 'helper-change', status: 'inProgress', changes: [{ path: 'h.txt', kind: { type: 'add' }, diff: 'x\n' }] };
      helper('item/started', { item: change });
      helperAsks('item/fileChange/requestApproval', { itemId: change.id }, after);
    } else if (text.includes('access')) {
      helperAsks('item/permissions/requestApproval', { itemId: 'p', cwd, permissions: { network: { enabled: true } } }, after);
    } else if (text.includes('wonders')) {
      const questions = [{ id: 'colour', header: 'Colour', question: 'Which colour?', options: [] }];
      helperAsks('item/tool/requestUserInput', { itemId: 'q', questions }, after);
    } else helperAsks('item/commandExecution/requestApproval', { itemId: item.id, command: item.command }, after);
  },
  // A helper goes on after the answer. With "stubborn" it does not stop when told to.
  linger(text) {
    isStubborn = text.includes('stubborn');
    spawn();
    helperCommand('sleep 100', 'lingering');
    say(['I started a helper.']);
    finish();
    if (text.includes('asks')) helperAsks('item/commandExecution/requestApproval', { itemId: 'late', command: 'ls' }, () => helperDone());
    if (text.includes('edits')) {
      const changes = [{ path: 'late.txt', kind: { type: 'add' }, diff: 'x\n' }];
      helper('item/started', { item: { type: 'fileChange', id: 'late-change', status: 'inProgress', changes } });
      helperAsks('item/fileChange/requestApproval', { itemId: 'late-change' }, () => helperDone());
    }
    if (text.includes('brief')) helperDone();
  },
  // Known only from what Codex says about it.
  hearsay() {
    const state = (status) => ({
      type: 'collabAgentToolCall', id: newId('wait'), tool: 'wait', status: 'completed', senderThreadId: threadId,
      receiverThreadIds: ['silent'], agentsStates: { silent: { status } },
    });
    completed({ type: 'subAgentActivity', id: newId('activity'), kind: 'started', agentThreadId: 'silent', agentPath: '/root/scout' });
    completed(state('running'));
    completed(state('errored'));
    finish();
  },
  picture() {
    completed({ type: 'imageGeneration', id: 'made', status: 'completed', result: 'BASE64DATA', savedPath: path.join(cwd, 'cat.png') });
    completed({ type: 'imageView', id: 'seen', path: '/elsewhere/dog.png' });
    finish();
  },
  // Codex sums up the conversation by itself, in the middle of a turn.
  autocompact() {
    const item = { type: 'contextCompaction', id: newId('compaction') };
    started(item);
    completed(item);
    say(['Then on.']);
    finish();
  },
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
  spend(text) {
    const limitId = text.includes('elsewhere') ? 'other' : null;
    const rateLimits = { limitId, primary: { usedPercent: 100, windowDurationMins: null }, credits: { hasCredits: true, unlimited: false } };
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
  secret() {
    const questions = [{ id: 'key', header: 'Key', question: 'Your password?', isSecret: true }];
    request('item/tool/requestUserInput', { itemId: newId('question'), isBlocking: true, questions }, report);
  },
  question() {
    const options = [{ label: 'Red', description: 'Warm' }];
    const questions = [{ id: 'colour', header: 'Colour', question: 'Which colour?', options }];
    request('item/tool/requestUserInput', { itemId: newId('question'), isBlocking: true, questions }, report);
  },
  dangerous() {
    const threadSettings = { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, model: 'fake-astra', effort: 'low' };
    notify('thread/settings/updated', { threadSettings });
    finish();
  },
  // Waits for a second message to be steered into this turn.
  hold() {
    onSteer = (id, text) => {
      send({ id, result: { turnId } });
      say([`steered: ${text}`]);
      finish();
    };
  },
  // Ends just as a second message arrives for it.
  closing() {
    onSteer = (id) => {
      finish();
      send({ id, error: { code: -32600, message: 'no active turn to steer' } });
    };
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

// Beside the folder of the records, so that it is not taken for one.
const stickyFile = process.env.AGENT_BOARD_TEST_OUT && `${process.env.AGENT_BOARD_TEST_OUT}.sticky`;

function sticky(thread, settings) {
  if (!stickyFile) return {};
  const all = fs.existsSync(stickyFile) ? JSON.parse(fs.readFileSync(stickyFile, 'utf8')) : {};
  if (settings) {
    all[thread] = settings;
    fs.writeFileSync(stickyFile, JSON.stringify(all));
  }
  return all[thread] || {};
}

function record(method, params) {
  const folder = process.env.AGENT_BOARD_TEST_OUT;
  if (!folder) return;
  const file = path.join(folder, `codex-${process.pid}-${Date.now()}.json`);
  const content = { method, args: process.argv.slice(2), cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null, thread: params };
  fs.writeFileSync(`${file}.part`, JSON.stringify(content));
  fs.renameSync(`${file}.part`, file);
}

function handle({ id, method, params, result, error }) {
  if (method === undefined) {
    const then = waiting.get(id);
    waiting.delete(id);
    then?.({ result, error });
  } else if (method === 'initialize' && process.env.CODEX_FAKE_MUTE) {
    return;
  } else if (method === 'initialize') {
    send({ id, result: { userAgent: 'fake' } });
  } else if (method === 'account/read') {
    const type = process.env.CODEX_FAKE_API_KEY ? 'apiKey' : 'chatgpt';
    send({ id, result: { account: { type, planType: 'plus', email: 'someone@example.invalid' } } });
  } else if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
    record(method, params);
    if (process.env.CODEX_FAKE_NO_THREAD) return send({ id, error: { code: -32000, message: 'no such thread' } });
    cwd = params.cwd;
    threadId = method === 'thread/fork' ? 'thread-fork' : params.threadId || 'thread-1';
    const modelProvider = process.env.CODEX_FAKE_PROVIDER || params.modelProvider || 'openai';
    const kept = method === 'thread/start' ? sticky(threadId, {}) : sticky(params.threadId);
    if (method === 'thread/fork') sticky(threadId, kept);
    const { approvalPolicy, approvalsReviewer } = params; // It reports what it was started with.
    const given = { ...(approvalPolicy && { approvalPolicy }), ...(approvalsReviewer && { approvalsReviewer }) };
    send({ id, result: { thread: { id: threadId }, model: params.model, modelProvider, ...CONFIG, ...given, ...kept } });
  } else if (method === 'model/list' && process.env.CODEX_FAKE_NO_MODELS) {
    send({ id, error: { code: -32000, message: 'no models' } });
  } else if (method === 'model/list') {
    send({ id, result: { data: MODELS, nextCursor: null } });
  } else if (method === 'skills/list') {
    send({ id, result: { data: SKILLS } });
  } else if (method === 'account/rateLimits/read') {
    const limits = process.env.CODEX_FAKE_LIMITS;
    send({ id, result: limits ? JSON.parse(limits) : LIMITS });
  } else if (method === 'thread/compact/start') {
    turns += 1;
    turnId = `turn-${turns}`;
    send({ id, result: {} });
    notify('turn/started', { turn: { id: turnId } });
    const item = { type: 'contextCompaction', id: newId('compaction') };
    started(item);
    if (process.env.CODEX_FAKE_COMPACT === 'slow') return; // Until it is interrupted.
    if (process.env.CODEX_FAKE_COMPACT === 'fail') return finish('failed');
    completed(item);
    notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 10 }, modelContextWindow: 1000 } });
    finish();
  } else if (method === 'turn/steer') {
    const then = onSteer;
    onSteer = undefined;
    if (then && params.expectedTurnId === turnId) then(id, params.input[0].text);
    else send({ id, error: { code: -32600, message: 'this turn cannot be steered' } });
  } else if (method === 'turn/start') {
    turns += 1;
    turnId = `turn-${turns}`;
    const { approvalPolicy, approvalsReviewer, sandboxPolicy: sandbox } = params;
    const given = Object.entries({ approvalPolicy, approvalsReviewer, sandbox }).filter(([, value]) => value);
    if (given.length) sticky(threadId, { ...sticky(threadId), ...Object.fromEntries(given) });
    const { text } = params.input[0];
    send({ id, result: { turn: { id: turnId } } });
    notify('turn/started', { turn: { id: turnId } });
    const step = script('astra');
    const kind = Object.keys(turnKinds).find((word) => text.includes(word)) || 'answer';
    if (!step) turnKinds[kind](text);
    else if (step.ask) turnKinds.run();
    else if (step.slow) turnKinds.slow();
    else {
      for (const one of step.say || []) say([one]);
      finish(step.fail ? 'failed' : 'completed');
    }
  } else if (method === 'turn/interrupt') {
    send({ id, result: {} });
    if (params.threadId === HELPER.threadId) {
      if (!isStubborn) helperDone('interrupted');
    } else if (params.turnId === turnId) finish('interrupted');
  } else if (method === 'thread/goal/set') {
    if (params.objective?.includes('refused')) return send({ id, error: { code: -32000, message: 'goals are off' } });
    goal = {
      threadId, objective: params.objective ?? goal?.objective, status: params.status,
      createdAt: 0, updatedAt: 0, timeUsedSeconds: 3, tokensUsed: 40,
    };
    send({ id, result: { goal } });
    notify('thread/goal/updated', { goal });
    if (params.objective?.includes('eager')) {
      turns += 1;
      turnId = `turn-${turns}`;
      notify('turn/started', { turn: { id: turnId } });
      if (params.objective.includes('slow')) return turnKinds.slow();
      say(['Working on the goal.']);
      finish();
    }
  } else if (method === 'thread/goal/clear') {
    send({ id, result: { cleared: true } });
    notify('thread/goal/cleared', {});
  } else if (method === 'review/start') {
    turns += 1;
    turnId = `turn-${turns}`;
    send({ id, result: { turn: { id: turnId }, reviewThreadId: threadId } });
    notify('turn/started', { turn: { id: turnId } });
    started({ type: 'enteredReviewMode', id: newId('review'), review: 'current changes' });
    completed({ type: 'exitedReviewMode', id: newId('verdict'), review: `Looks fine: ${JSON.stringify(params.target)}` });
    finish();
  } else if (method === 'mcpServerStatus/list') {
    const server = (name, more) => ({
      name, authStatus: 'unsupported', tools: {}, resources: [], resourceTemplates: [],
      httpOrigin: 'https://secret.invalid', serverInfo: { name: 'SECRET' }, toolsError: 'SECRET', ...more,
    });
    send({ id, result: params.cursor
      ? { data: [server('web', { authStatus: 'notLoggedIn' })], nextCursor: null }
      : { data: [server('files', { runtimeStatus: 'connected', tools: { read: {}, write: {} } })], nextCursor: 'more' } });
  }
}

readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${line}\n`);
    handle(JSON.parse(line));
  })
  .on('close', () => process.exit(0));
