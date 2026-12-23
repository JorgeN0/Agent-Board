'use strict';

// Talks to `codex app-server` and turns what it says into the chat panel's events.
// See docs/chat-panel.md. This is the only file that knows Codex's protocol.

const path = require('node:path');
const { startJsonProcess } = require('./json-process');
const { version } = require('../package.json');

const MAX_OUTPUT = 20000;
const CHOICES = [
  { id: 'allow', label: 'Allow' },
  { id: 'allowSession', label: 'Allow for this conversation' },
  { id: 'deny', label: 'Deny' },
];
const DECISIONS = { allow: 'accept', allowSession: 'acceptForSession', deny: 'decline' };
const ITEM_STATUS = { inProgress: 'running', completed: 'done', failed: 'failed', declined: 'declined' };
const PLAN_STATUS = { pending: 'pending', inProgress: 'active', completed: 'done' };
const TURN_STATUS = { completed: 'done', interrupted: 'stopped', failed: 'failed' };
const NOT_THE_PLAN = 'Codex is not signed in with your ChatGPT plan, so nothing was sent. '
  + 'Run `codex login` in a terminal, sign in with ChatGPT, then try again.';

const cut = (text) => text.slice(-MAX_OUTPUT);
const oneLine = (text) => text.trim().split('\n')[0].slice(0, 80);

/** `/bin/zsh -lc 'npm test'` -> `npm test`, so the title says what really runs. */
function innerCommand(command) {
  const wrapped = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/.exec(command);
  if (!wrapped) return command;
  const quoted = /^(['"])([\s\S]*)\1$/.exec(wrapped[1]);
  if (!quoted) return wrapped[1];
  return quoted[1] === "'" ? quoted[2].replaceAll("'\\''", "'") : quoted[2].replace(/\\(["\\$`])/g, '$1');
}

function relativePath(cwd, file) {
  const relative = path.relative(cwd, path.resolve(cwd, file));
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? file : relative;
}

/** Codex gives the bare content of an added or deleted file; the page wants a diff. */
function unifiedDiff({ diff, kind }) {
  if (kind.type === 'update' || diff.startsWith('@@') || !diff) return diff;
  const lines = diff.replace(/\n$/, '').split('\n');
  const added = kind.type === 'add';
  const range = added ? `-0,0 +1,${lines.length}` : `-1,${lines.length} +0,0`;
  return [`@@ ${range} @@`, ...lines.map((line) => `${added ? '+' : '-'}${line}`)].join('\n');
}

const fileList = (cwd, changes) => changes.map((change) => ({ path: relativePath(cwd, change.path), diff: unifiedDiff(change) }));

function fileTitle(cwd, changes) {
  if (changes.length !== 1) return changes.length ? `Change ${changes.length} files` : 'Change files';
  const verb = { add: 'Add', delete: 'Delete' }[changes[0].kind.type] || 'Edit';
  return `${verb} ${relativePath(cwd, changes[0].path)}`;
}

/** The fields of a `tool` event for one of Codex's items. */
function describeItem(cwd, item) {
  switch (item.type) {
    case 'commandExecution':
      return {
        kind: 'command',
        title: `Run ${oneLine(innerCommand(item.command))}`,
        detail: item.command,
        ...(item.aggregatedOutput && { output: cut(item.aggregatedOutput) }),
      };
    case 'fileChange':
      return { kind: 'edit', title: fileTitle(cwd, item.changes), files: fileList(cwd, item.changes) };
    case 'mcpToolCall':
      return {
        kind: 'other',
        title: oneLine(`${item.server}: ${item.tool}`),
        detail: JSON.stringify(item.arguments, null, 2),
        ...(item.error && { output: cut(item.error.message) }),
      };
    case 'webSearch':
      return { kind: 'other', title: oneLine(`Search the web: ${item.query}`), detail: item.query };
    default: {
      const words = item.type.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
      const detail = item.tool || item.path || item.text || item.review;
      return { kind: 'other', title: words[0].toUpperCase() + words.slice(1), ...(detail && { detail: String(detail) }) };
    }
  }
}

function describePermissions({ network, fileSystem }, cwd) {
  const where = (target) => target.path || target.pattern
    || [target.value.kind, target.value.path, target.value.subpath].filter(Boolean).join(' ');
  return [
    network?.enabled && 'Network access',
    ...(fileSystem?.read || []).map((file) => `Read: ${file}`),
    ...(fileSystem?.write || []).map((file) => `Write: ${file}`),
    ...(fileSystem?.entries || []).map((entry) => `Access "${entry.access}": ${where(entry.path)}`),
    `Asked from: ${cwd}`,
  ].filter(Boolean).join('\n');
}

function startCodexSession({ program, args, env, cwd, model, isReview, resume, onEvent }) {
  const calls = new Map(); // Our requests that wait for a reply.
  const asks = new Map(); // Questions for the user that are still open.
  const items = new Map(); // An approval for a file change names only the item.
  const queue = [];
  let lastCall = 0;
  let threadId;
  let turn = null; // The turn under way: {id?, stopping?}
  let busy = false;
  let warned = false;
  let ended = false;
  let disposed = false;

  const emit = (event) => { if (!disposed && !ended) onEvent(event); };
  const setBusy = (value) => {
    if (busy === value) return;
    busy = value;
    emit({ type: 'busy', busy });
  };

  const proc = startJsonProcess({
    program,
    args,
    cwd,
    env,
    onMessage: receive,
    onExit: ({ code, error }) => end(error || (code === 0 ? undefined : `Codex ended unexpectedly (code ${code}).`)),
  });

  function call(method, params, done, failed) {
    lastCall += 1;
    calls.set(lastCall, { done, failed });
    proc.send({ id: lastCall, method, params });
  }

  function end(error) {
    if (ended) return;
    withdrawAll();
    setBusy(false);
    emit({ type: 'end', ...(error && { error }) });
    ended = true;
    proc.stop();
  }

  const giveUp = (what) => ({ message }) => end(`${what}: ${message}`);

  function connect() {
    const clientInfo = { name: 'agent_board', title: 'Agent Board', version };
    call('initialize', { clientInfo }, () => {
      proc.send({ method: 'initialized' });
      call('account/read', {}, checkPlan, giveUp('Codex could not check how you are signed in'));
    }, giveUp('Codex could not start'));
  }

  function checkPlan({ account }) {
    if (account?.type !== 'chatgpt') return end(NOT_THE_PLAN);
    // Without `sandbox` and `approvalPolicy` the user's own Codex settings apply, as in the terminal.
    const params = { cwd, model, ...(isReview && { sandbox: 'read-only' }) };
    const opened = (result) => {
      threadId = result.thread.id;
      emit({ type: 'session', id: threadId, model: result.model || model });
      next();
    };
    if (resume) {
      call('thread/resume', { threadId: resume, ...params }, opened, giveUp('Codex could not continue the earlier conversation'));
    } else {
      call('thread/start', params, opened, giveUp('Codex could not start a conversation'));
    }
  }

  function next() {
    if (!threadId || turn || !queue.length) return;
    const current = {};
    turn = current;
    setBusy(true);
    call('turn/start', { threadId, input: [{ type: 'text', text: queue.shift() }] },
      (result) => identify(current, result.turn.id),
      ({ message }) => { if (turn === current) finish('failed', message); });
  }

  function identify(current, id) {
    if (current.id) return;
    current.id = id;
    if (current.stopping) interrupt();
  }

  // An error here means the turn had already ended.
  const interrupt = () => call('turn/interrupt', { threadId, turnId: turn.id }, () => {}, () => {});

  function finish(status, error) {
    turn = null;
    withdrawAll();
    items.clear();
    emit({ type: 'turn', status, ...(error && { error }) });
    if (queue.length) next();
    else setBusy(false);
  }

  function receive(message) {
    const { id, method, params = {} } = message;
    if (ended || disposed) return;
    if (method === undefined) return reply(message);
    if (id !== undefined) return serve(id, method, params);
    notice(method, params);
  }

  function reply({ id, result, error }) {
    const waiting = calls.get(id);
    if (!waiting) return;
    calls.delete(id);
    if (error) waiting.failed(error);
    else waiting.done(result);
  }

  function ask(requestId, params, question, result) {
    const respond = (choice) => proc.send({ id: requestId, result: result(choice) });
    if (turn?.stopping) return respond('deny');
    const id = `${params.itemId}#${requestId}`;
    asks.set(id, { requestId, respond });
    emit({ type: 'ask', id, ...question, ...(params.reason && { reason: params.reason }), choices: CHOICES });
  }

  function answer(id, choice) {
    const open = asks.get(id);
    if (!open || !Object.hasOwn(DECISIONS, choice)) return;
    asks.delete(id);
    open.respond(choice);
    emit({ type: 'asked', id, choice });
  }

  const withdrawAll = () => [...asks.keys()].forEach((id) => answer(id, 'deny'));

  function withdraw(requestId) {
    for (const [id, open] of asks) {
      if (open.requestId !== requestId) continue;
      asks.delete(id);
      emit({ type: 'asked', id, choice: 'deny' });
    }
  }

  const decision = (choice) => ({ decision: DECISIONS[choice] });

  function serve(id, method, params) {
    const item = items.get(params.itemId);
    if (method === 'item/commandExecution/requestApproval') {
      const command = params.command || item?.command || '';
      const host = params.networkApprovalContext?.host;
      const title = host ? `Allow network access to ${host}` : `Run ${oneLine(innerCommand(command)) || 'a command'}`;
      const detail = [command, params.cwd && `In: ${params.cwd}`].filter(Boolean).join('\n');
      ask(id, params, { kind: 'command', title: oneLine(title), detail }, decision);
    } else if (method === 'item/fileChange/requestApproval') {
      const changes = item?.changes || [];
      ask(id, params, {
        kind: 'edit',
        title: fileTitle(cwd, changes),
        files: fileList(cwd, changes),
        ...(params.grantRoot && { detail: `Also asks to write anywhere under ${params.grantRoot} for this conversation.` }),
      }, decision);
    } else if (method === 'item/permissions/requestApproval') {
      const { network, fileSystem } = params.permissions;
      const granted = { ...(network && { network }), ...(fileSystem && { fileSystem }) };
      const question = { kind: 'other', title: 'Allow more access', detail: describePermissions(params.permissions, params.cwd) };
      ask(id, params, question, (choice) => (choice === 'deny'
        ? { permissions: {} }
        : { permissions: granted, scope: choice === 'allow' ? 'turn' : 'session' }));
    } else {
      proc.send({ id, error: { code: -32601, message: 'Not supported' } });
    }
  }

  function showItem(item, completed) {
    const { id, type } = item;
    if (type === 'userMessage') return;
    if (type === 'agentMessage') {
      if (completed) emit({ type: 'text', id, text: item.text });
    } else if (type === 'reasoning') {
      const parts = item.summary?.length ? item.summary : item.content;
      if (completed && parts?.length) emit({ type: 'thinking', id, text: parts.join('\n\n') });
    } else {
      const status = ITEM_STATUS[item.status] || (completed ? 'done' : 'running');
      emit({ type: 'tool', id, ...describeItem(cwd, item), status });
    }
  }

  function warnAboutLimits({ primary, secondary }) {
    const window = [primary, secondary].find((limit) => limit?.usedPercent > 90);
    if (warned || !window) return;
    warned = true;
    const reset = window.resetsAt ? ` It resets ${new Date(window.resetsAt * 1000).toLocaleString()}.` : '';
    emit({ type: 'notice', level: 'warning', text: `Codex has used ${window.usedPercent}% of your usage limit.${reset}` });
  }

  function notice(method, params) {
    if (method === 'serverRequest/resolved') return withdraw(params.requestId);
    if (method === 'account/rateLimits/updated') return warnAboutLimits(params.rateLimits);
    if (['commandExecution', 'fileChange'].includes(params.item?.type)) items.set(params.item.id, params.item);
    // Helpers that Codex starts have their own threads; their turns are not this conversation's.
    if (params.threadId && params.threadId !== threadId) return;
    const { itemId: id, delta } = params;
    switch (method) {
      case 'turn/started':
        turn ||= {};
        setBusy(true);
        return identify(turn, params.turn.id);
      case 'turn/completed':
        if (turn) finish(TURN_STATUS[params.turn.status] || 'failed', params.turn.error?.message);
        return;
      case 'item/started':
        return showItem(params.item, false);
      case 'item/completed':
        return showItem(params.item, true);
      case 'item/agentMessage/delta':
        return emit({ type: 'text', id, delta });
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        return emit({ type: 'thinking', id, delta });
      case 'item/commandExecution/outputDelta':
        return emit({ type: 'output', id, delta: cut(delta) });
      case 'item/fileChange/patchUpdated': {
        const item = { id, type: 'fileChange', status: 'inProgress', changes: params.changes };
        items.set(id, item);
        return showItem(item, false);
      }
      case 'turn/plan/updated':
        return emit({ type: 'plan', steps: params.plan.map(({ step, status }) => ({ text: step, status: PLAN_STATUS[status] })) });
      case 'thread/tokenUsage/updated': {
        const { last, modelContextWindow: size } = params.tokenUsage;
        return emit({ type: 'usage', used: last.totalTokens, ...(size && { size }) });
      }
      case 'error':
        return emit({ type: 'notice', level: params.willRetry ? 'info' : 'error', text: params.error.message });
    }
  }

  connect();

  return {
    send(text) {
      if (ended || disposed) return;
      queue.push(text);
      setBusy(true);
      next();
    },
    answer,
    stop() {
      if (ended || disposed) return;
      withdrawAll();
      if (turn) {
        if (turn.stopping) return;
        turn.stopping = true;
        if (turn.id) interrupt();
      } else if (queue.length) { // Still starting: the waiting messages are the current turn.
        queue.length = 0;
        emit({ type: 'turn', status: 'stopped' });
        setBusy(false);
      }
    },
    dispose(now) {
      disposed = true;
      return proc.stop(now);
    },
  };
}

module.exports = { startCodexSession };
