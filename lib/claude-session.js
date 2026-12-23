'use strict';

// Talks to `claude -p` in its stream-json mode and turns what it says into the chat panel's events.
// The events are described in docs/chat-panel.md.

const fs = require('node:fs');
const path = require('node:path');
const { placeOf, OUTSIDE } = require('./agents');
const { startJsonProcess } = require('./json-process');

const MAX_OUTPUT = 20000;
const MAX_COMPARED = 1024 * 1024; // The largest file a Write is compared with.
const MAX_LABEL = 60;
const DENIAL = 'The user said no.';
const NOT_PLAN = 'Claude is not signed in with your Claude plan, so nothing was sent. '
  + 'Run `claude` in a terminal and use /login to sign in with your plan.';

const firstLine = (text) => String(text ?? '').split('\n')[0];

/** Only reads the fields that say how Claude is billed. */
function usesPlan(account) {
  return Boolean(account?.subscriptionType) && !account.apiKeySource
    && (account.apiProvider ?? 'firstParty') === 'firstParty';
}

/** A unified diff of one replaced piece of a file. Its line numbers are not known, so none are given. */
function diffOf(before, after) {
  const split = (text) => (text ? String(text).replace(/\n$/, '').split('\n') : []);
  const old = split(before);
  const now = split(after);
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let end = 0;
  while (end < old.length - start && end < now.length - start && old.at(-1 - end) === now.at(-1 - end)) end += 1;
  const mark = (sign, lines) => lines.map((line) => sign + line);
  return [
    '@@',
    ...mark(' ', old.slice(0, start)),
    ...mark('-', old.slice(start, old.length - end)),
    ...mark('+', now.slice(start, now.length - end)),
    ...mark(' ', old.slice(old.length - end)),
  ].join('\n');
}

function bashNotes({ command, description, timeout, dangerouslyDisableSandbox, run_in_background: background, ...rest }) {
  return [
    dangerouslyDisableSandbox && 'Runs outside the sandbox',
    background && 'Keeps running in the background',
    ...Object.entries(rest).map(([name, value]) => `${name}: ${JSON.stringify(value)}`),
  ].filter(Boolean);
}

function cellNote({ edit_mode: mode = 'replace', cell_id: id, cell_number: number }) {
  const cell = id ?? number;
  if (mode === 'insert') return cell === undefined ? 'Inserts a new cell at the start' : `Inserts a new cell after cell ${cell}`;
  return `${mode === 'delete' ? 'Deletes' : 'Replaces'} cell ${cell}`;
}

/** The present content of a file that a Write replaces, or nothing if it cannot be compared. */
function contentOf(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size < MAX_COMPARED ? fs.readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined; // Usually a new file.
  }
}

/** What to show for a tool: its kind, a one-line title, the full input, changed files and notes. */
function describeTool(name, input = {}, cwd) {
  const notes = [];
  const place = (file) => {
    const found = placeOf(file, cwd);
    if (found.outside) notes.push(OUTSIDE);
    return found;
  };
  const described = (fields) => ({ ...fields, ...(notes.length && { notes }) });

  if (name === 'Bash') {
    const command = String(input.command ?? '');
    notes.push(...bashNotes(input));
    return described({ kind: 'command', title: `Run ${firstLine(command).slice(0, 80)}`, detail: command });
  }
  if (name === 'Edit' || name === 'Write' || name === 'NotebookEdit') {
    const target = input.file_path ?? input.notebook_path;
    const { path: file, outside } = place(target);
    let before = input.old_string;
    // A file outside the task may hold a login, so it is never read.
    if (name === 'Write' && !outside) before = contentOf(path.resolve(cwd, String(target)));
    if (name === 'Write' && outside && fs.existsSync(file)) notes.push('Replaces the whole file');
    if (name === 'NotebookEdit') notes.push(cellNote(input));
    if (input.replace_all) notes.push('Replaces every occurrence');
    const diff = diffOf(before, input.new_string ?? input.content ?? input.new_source);
    const title = firstLine(`${name === 'Write' ? 'Write' : 'Edit'} ${file}`);
    return described({ kind: 'edit', title, files: [{ path: file, diff }] });
  }
  if (name === 'Read' || name === 'LS') {
    const title = firstLine(`Read ${place(input.file_path ?? input.path ?? '.').path}`);
    return described({ kind: 'read', title });
  }
  if (name === 'Glob' || name === 'Grep') {
    if (input.path) place(input.path);
    return described({ kind: 'read', title: firstLine(`Search for ${input.pattern}`), detail: JSON.stringify(input) });
  }
  return { kind: 'other', title: String(name), detail: JSON.stringify(input) };
}

/**
 * The "allow for longer" choice, made only of suggestions its label can state truthfully.
 * The others, such as more folders or another mode, are dropped.
 */
function sessionChoice(suggestions = [], kind) {
  const offer = (label, updates, notes = []) => ({
    label, notes, updates: updates.map((update) => ({ ...update, destination: 'session' })),
  });
  const edits = kind === 'edit' && suggestions.find((s) => s.type === 'setMode' && s.mode === 'acceptEdits');
  if (edits) return offer('Allow all edits for this conversation', [edits]);
  const added = suggestions.filter((s) => s.type === 'addRules' && s.behavior === 'allow' && s.rules?.length);
  if (!added.length) return undefined;
  const rules = added.flatMap((s) => s.rules)
    .map(({ toolName, ruleContent }) => (ruleContent ? `${toolName}(${ruleContent})` : toolName)).join(', ');
  const label = `Allow ${rules} for this conversation`;
  if (label.length <= MAX_LABEL) return offer(label, added);
  return offer('Allow this and similar for this conversation', added, [`Also allows: ${rules}`]);
}

function planSteps(todos) {
  const status = { in_progress: 'active', completed: 'done' };
  return (Array.isArray(todos) ? todos : []).map((todo) => ({
    text: String(todo.content), status: status[todo.status] || 'pending',
  }));
}

function outputOf(content) {
  const text = Array.isArray(content)
    ? content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    : String(content ?? '');
  return text.slice(-MAX_OUTPUT);
}

function startClaudeSession({ program, args, env, cwd, onEvent }) {
  const queue = [];
  const asks = new Map(); // request id -> the request and its lasting rules, until it is answered
  const running = new Set(); // ids of tools without a result yet
  const denied = new Set(); // ids of tools the user said no to
  const streamed = new Map(); // message id -> ids of streamed blocks not yet seen finished
  let messageId;
  let wholeBlocks = 0;
  let ready = false;
  let busy = false;
  let inTurn = false;
  let stopping = false;
  let overageTold = false;
  let closed = false;
  let requests = 0;

  const emit = (event) => { if (!closed) onEvent(event); };
  const notice = (level, text) => emit({ type: 'notice', level, text });
  const setBusy = (value) => {
    if (busy === value) return;
    busy = value;
    emit({ type: 'busy', busy });
  };

  const child = startJsonProcess({ program, args, cwd, env, onMessage, onExit });

  const request = (body, id = `board-${++requests}`) => child.send({ type: 'control_request', request_id: id, request: body });
  const respond = (body) => child.send({ type: 'control_response', response: body });

  function close(error) {
    for (const id of [...asks.keys()]) withdraw(id);
    if (inTurn) emit({ type: 'turn', status: 'failed' });
    setBusy(false);
    emit({ type: 'end', ...(error && { error }) });
    closed = true;
  }

  function onExit({ code, error }) {
    if (!closed) close(error || (code === 0 ? undefined : `Claude ended unexpectedly (code ${code}).`));
  }

  function pump() {
    if (closed || !ready || inTurn || !queue.length) return;
    const text = queue.shift();
    inTurn = true;
    stopping = false;
    child.send({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' });
  }

  function onInitialize({ subtype, response, error }) {
    if (subtype === 'success' && usesPlan(response?.account)) {
      ready = true;
      pump();
      return;
    }
    close(subtype === 'success' ? NOT_PLAN : `Claude did not start: ${error}`);
    child.stop();
  }

  function onStream(event) {
    if (event.type === 'message_start') messageId = event.message.id;
    if (event.type !== 'content_block_delta') return;
    const { type, text, thinking } = event.delta;
    const kind = { text_delta: 'text', thinking_delta: 'thinking' }[type];
    const delta = text || thinking;
    if (!kind || !delta) return;
    const id = `${messageId}:${event.index}`;
    if (!streamed.has(messageId)) streamed.set(messageId, { text: [], thinking: [] });
    const ids = streamed.get(messageId)[kind];
    if (!ids.includes(id)) ids.push(id);
    emit({ type: kind, id, delta });
  }

  // A finished block comes alone in its message, so its place there says nothing about its place in
  // the stream. Blocks of one kind finish in the order they were streamed.
  function onBlock(message, block) {
    const text = block[block.type];
    if (!text) return;
    const id = streamed.get(message.id)?.[block.type].shift() || `${message.id}:whole${++wholeBlocks}`;
    emit({ type: block.type, id, text });
  }

  function onToolUse({ id, name, input }) {
    if (name === 'TodoWrite') return emit({ type: 'plan', steps: planSteps(input?.todos) });
    running.add(id);
    const described = describeTool(name, input, cwd);
    // A row may be cut; a question never is.
    if (described.kind === 'other') described.detail = described.detail.slice(0, 2000);
    emit({ type: 'tool', id, ...described, status: 'running' });
  }

  function onAssistant({ message, parent_tool_use_id: parent }) {
    for (const block of message.content) {
      if (block.type === 'tool_use') onToolUse(block);
      else if (parent == null && (block.type === 'text' || block.type === 'thinking')) onBlock(message, block);
    }
    const usage = message.usage;
    if (parent != null || !usage) return;
    const used = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
      .reduce((sum, key) => sum + (usage[key] || 0), 0);
    emit({ type: 'usage', used });
  }

  function onToolResults({ message }) {
    if (!Array.isArray(message.content)) return;
    for (const { type, tool_use_id: id, content, is_error: failed } of message.content) {
      if (type !== 'tool_result' || !running.delete(id)) continue;
      const status = denied.delete(id) ? 'declined' : failed ? 'failed' : 'done';
      emit({ type: 'tool', id, status, output: outputOf(content) });
    }
  }

  function onRequest({ request_id: id, request: body }) {
    if (body?.subtype !== 'can_use_tool') {
      respond({ subtype: 'error', request_id: id, error: 'Not supported' });
      return;
    }
    const described = describeTool(body.tool_name, body.input, cwd);
    const longer = sessionChoice(body.permission_suggestions, described.kind);
    asks.set(id, { body, updates: longer?.updates });
    const choices = [{ id: 'allow', label: 'Allow' }];
    if (longer) choices.push({ id: 'allowSession', label: longer.label });
    choices.push({ id: 'deny', label: 'Deny' });
    const notes = [...(described.notes || []), ...(longer?.notes || [])];
    emit({
      type: 'ask', id, ...described, ...(notes.length && { notes }),
      ...(body.decision_reason && { reason: String(body.decision_reason) }), choices,
    });
  }

  function withdraw(id) {
    if (asks.delete(id)) emit({ type: 'asked', id, choice: 'none' });
  }

  function answer(id, choice) {
    const open = asks.get(id);
    if (closed || !open || !['allow', 'allowSession', 'deny'].includes(choice)) return;
    const { body, updates } = open;
    if (choice === 'allowSession' && !updates) return;
    asks.delete(id);
    let response = { behavior: 'deny', message: DENIAL };
    if (choice === 'deny') denied.add(body.tool_use_id);
    else {
      response = { behavior: 'allow', updatedInput: body.input };
      if (choice === 'allowSession') response.updatedPermissions = updates;
    }
    respond({ subtype: 'success', request_id: id, response });
    emit({ type: 'asked', id, choice });
  }

  function onResult({ subtype, is_error: isError, result }) {
    // A tool that was interrupted may never report back.
    for (const id of running) emit({ type: 'tool', id, status: denied.has(id) ? 'declined' : 'failed' });
    running.clear();
    denied.clear();
    streamed.clear();
    for (const id of [...asks.keys()]) withdraw(id);
    if (stopping) emit({ type: 'turn', status: 'stopped' });
    else if (isError || subtype !== 'success') emit({ type: 'turn', status: 'failed', error: result || subtype });
    else emit({ type: 'turn', status: 'done' });
    inTurn = false;
    stopping = false;
    if (queue.length) pump();
    else setBusy(false);
  }

  function onRateLimit({ status, resetsAt, isUsingOverage } = {}) {
    if (isUsingOverage === true && !overageTold) {
      overageTold = true;
      notice('warning', 'Claude is now using extra usage, which can cost money beyond your plan.');
    }
    const reset = resetsAt ? ` It resets ${new Date(resetsAt * 1000).toLocaleString()}.` : '';
    if (status === 'allowed_warning') notice('info', `You are close to your Claude usage limit.${reset}`);
    if (status === 'rejected') notice('error', `You have reached your Claude usage limit.${reset}`);
  }

  function onMessage(message) {
    if (closed) return;
    const own = message.parent_tool_use_id == null;
    switch (message.type) {
      case 'control_response':
        if (message.response?.request_id === 'initialize' && !ready) onInitialize(message.response);
        break;
      case 'control_request': onRequest(message); break;
      case 'control_cancel_request': withdraw(message.request_id); break;
      case 'system':
        if (message.subtype === 'init') emit({ type: 'session', id: message.session_id, model: message.model });
        break;
      case 'stream_event': if (own && message.event) onStream(message.event); break;
      case 'assistant': if (Array.isArray(message.message?.content)) onAssistant(message); break;
      case 'user': if (message.message) onToolResults(message); break;
      case 'result': onResult(message); break;
      case 'rate_limit_event': onRateLimit(message.rate_limit_info); break;
    }
  }

  request({ subtype: 'initialize' }, 'initialize');

  return {
    send(text) {
      if (closed) return;
      queue.push(text);
      setBusy(true);
      pump();
    },
    answer,
    stop() {
      if (closed || !busy) return;
      if (!inTurn) { // Still starting: the waiting messages are the current turn.
        queue.length = 0;
        emit({ type: 'turn', status: 'stopped' });
        setBusy(false);
        return;
      }
      stopping = true;
      for (const id of [...asks.keys()]) answer(id, 'deny');
      request({ subtype: 'interrupt' });
    },
    dispose(now) {
      closed = true;
      return child.stop(now);
    },
  };
}

module.exports = { startClaudeSession };
