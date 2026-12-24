'use strict';

// Talks to `claude -p` in its stream-json mode and turns what it says into the chat panel's events.
// The events are described in docs/chat-panel.md.

const { isUtf8 } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { placeOf, OUTSIDE, checkOptions, checkImages, EFFORTS, STYLE_NAME, PERMISSION_MODES } = require('./agents');
const { createHelpers } = require('./claude-helpers');
const { startJsonProcess } = require('./json-process');

const MAX_OUTPUT = 20000;
const START_LIMIT = 60_000; // For a program to answer the first request.
const STOP_LIMIT = 5000; // For helpers that were told to stop.
const TOOLS_LIMIT = 30_000;
const MAX_STYLES = 50;
const MAX_TOOLS = 100;
// `/goal` with one of these ends the goal.
const GOAL_ENDS = /^(clear|stop|off|reset|none|cancel)$/i;
const TOOL_STATES = { connected: 'ready', failed: 'failed', 'needs-auth': 'signIn', pending: 'starting', disabled: 'off' };
const MAX_COMPARED = 1024 * 1024; // The largest file a Write is compared with.
const MAX_LABEL = 60;
const DENIAL = 'The user said no.';
const SIGN_IN = [{ id: 'account', label: 'Sign in with Claude' }];
const NOT_PLAN = 'Claude is not signed in with your Claude plan, so nothing was sent. '
  + 'Run `claude` in a terminal and use /login to sign in with your plan.';

const firstLine = (text) => String(text ?? '').split('\n')[0];
const MAX_PARTS = 20; // Lines of what fills the context.
const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const string = (value) => (typeof value === 'string' ? value : '');
const count = (value) => (Number.isFinite(value) ? value : 0);

const PLAN_DENIAL = 'The user wants to keep planning.';
const MODES = [
  { id: 'ask', label: 'Ask', detail: 'Asks before it changes files or runs commands' },
  { id: 'plan', label: 'Plan', detail: 'Reads and makes a plan, changes nothing' },
  { id: 'edits', label: 'Accept edits', detail: 'Edits files in the task without asking. Most commands still ask' },
  { id: 'auto', label: 'Auto', detail: 'Claude decides what is safe to do without asking' },
];
const PLAN_CHOICES = [
  { id: 'planAsk', label: 'Approve, ask before edits' },
  { id: 'planEdits', label: 'Approve, accept edits' },
  { id: 'deny', label: 'Keep planning' },
];
const QUESTION_CHOICES = [{ id: 'submit', label: 'Submit' }, { id: 'deny', label: 'Skip' }];
/** The permission mode for a running program, and back. Anything unknown is `other`. */
const controlMode = (mode) => (mode === 'ask' ? 'default' : PERMISSION_MODES[mode]);
const chatMode = (mode) => (mode === 'default' ? 'ask'
  : Object.keys(PERMISSION_MODES).find((id) => PERMISSION_MODES[id] === mode) || 'other');

/** Only what a list of connected tools shows: their settings can hold secrets and stay here. */
function toolsOf({ mcpServers }) {
  return list(mcpServers).filter((one) => typeof one.name === 'string' && Object.hasOwn(TOOL_STATES, one.status))
    .slice(0, MAX_TOOLS).map(({ name, status, tools, error }) => ({
      name: name.slice(0, 80),
      status: TOOL_STATES[status],
      ...(Array.isArray(tools) && { tools: tools.length }),
      // An address can carry a key.
      ...(typeof error === 'string' && error && { note: error.replace(/\S*:\/\/\S+/g, '(address)').slice(0, 200) }),
    }));
}

function aboutOf({ models, commands, available_output_styles: styles }, noUltracode) {
  return {
    type: 'about',
    models: list(models).filter((model) => typeof model.value === 'string').map((model) => ({
      id: model.value,
      label: string(model.displayName) || model.value,
      detail: string(model.description),
      efforts: EFFORTS.filter((effort) => Array.isArray(model.supportedEffortLevels)
        && (model.supportedEffortLevels.includes(effort)
          || (effort === 'ultracode' && !noUltracode && model.supportedEffortLevels.includes('xhigh')))),
      images: true,
    })),
    modes: MODES,
    commands: list(commands).filter((command) => typeof command.name === 'string')
      .map(({ name, description, argumentHint }) => ({ name, detail: string(description), hint: string(argumentHint) })),
    styles: (Array.isArray(styles) ? styles : []).filter((one) => typeof one === 'string' && STYLE_NAME.test(one)).slice(0, MAX_STYLES),
    can: ['goal', 'tools', 'suggest'],
  };
}

/** The windows of the plan's limits that Claude gives a value for. */
function windowsOf(limits) {
  return [['five_hour', '5 hours'], ['seven_day', '7 days']].flatMap(([key, label]) => {
    const { utilization, resets_at: resets } = limits[key] || {};
    if (!Number.isFinite(utilization)) return [];
    const resetsAt = typeof resets === 'string' ? Date.parse(resets) : NaN;
    return [{ label, usedPercent: utilization, ...(Number.isFinite(resetsAt) && { resetsAt }) }];
  });
}

function questionsOf({ questions }) {
  const given = list(questions);
  if (!given.length || given.length !== questions.length || !given.every((q) => typeof q.question === 'string')) return undefined;
  return given.map((q, index) => ({
    id: String(index),
    header: string(q.header),
    text: q.question,
    options: list(q.options).map((option) => ({ label: string(option.label), detail: string(option.description) })),
    multi: q.multiSelect === true,
  }));
}

/** What the user answered, by the question's id. */
const chosenOf = (questions, given) => Object.fromEntries(questions.flatMap(({ id }) => {
  const chosen = (Array.isArray(given?.[id]) ? given[id] : []).filter((one) => typeof one === 'string' && one);
  return chosen.length ? [[id, chosen]] : [];
}));

/** The answers as Claude's tool takes them: by the question's text, several joined. */
function answersOf(questions, given) {
  const chosen = chosenOf(questions, given);
  return Object.fromEntries(questions.filter(({ id }) => chosen[id]).map(({ id, text }) => [text, chosen[id].join(', ')]));
}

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
    if (!stat.isFile() || stat.size >= MAX_COMPARED) return undefined;
    const bytes = fs.readFileSync(file);
    return isUtf8(bytes) && !bytes.includes(0) ? bytes.toString() : undefined;
  } catch {
    return undefined; // Usually a new file.
  }
}

/** Whether there is surely nothing at this path. */
function isMissing(file) {
  try {
    fs.statSync(file);
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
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
    // Without the old content the diff looks like a new file, so say that it is not.
    if (name === 'Write' && before === undefined && !isMissing(path.resolve(cwd, file))) notes.push('Replaces the whole file');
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
  if (name === 'Workflow') {
    const { script, scriptPath, name: label, description, ...rest } = input;
    let text = string(script);
    // A file is run instead of the script, so it is the file that has to be shown.
    if (scriptPath !== undefined) {
      const { path: file, outside } = place(scriptPath);
      text = (!outside && contentOf(path.resolve(cwd, file))) || '';
      notes.push(`Runs the script in ${file}`);
    }
    if (label !== undefined) notes.push(`Name: ${label}`);
    if (description !== undefined) notes.push(`Description: ${description}`);
    notes.push(...Object.entries(rest).map(([key, value]) => `${key}: ${JSON.stringify(value)}`));
    if (!text) notes.push('The script itself is not part of this question, so it cannot be shown');
    const title = firstLine(`Run a workflow${typeof label === 'string' ? `: ${label}` : ''}`).slice(0, 80);
    return described({ kind: 'other', title, detail: text || JSON.stringify(input) });
  }
  return { kind: 'other', title: String(name), detail: JSON.stringify(input) };
}

/**
 * The "allow for longer" choice, made only of suggestions its label can state truthfully.
 * The others, such as more folders or another mode, are dropped.
 */
function sessionChoice(given, kind) {
  const suggestions = list(given);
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
  return list(todos).map((todo) => ({
    text: String(todo.content), status: status[todo.status] || 'pending',
  }));
}

function outputOf(content) {
  const text = Array.isArray(content)
    ? list(content).filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    : String(content ?? '');
  return text.slice(-MAX_OUTPUT);
}

function startClaudeSession({ program, args, env, cwd, isReview, options, suggestions, onEvent }) {
  let wanted = checkOptions('claude', options);
  if (isReview) wanted.mode = 'plan';
  const startStyle = wanted.style ?? null;
  // What the program surely has. The arguments may say the same; asking twice does no harm.
  const applied = { model: null, mode: isReview ? 'plan' : 'ask', effort: wanted.effort };
  let shown = { ...wanted };
  let models = [];
  const queue = []; // Messages that wait for the plan check.
  const calls = new Map(); // request id -> what to do with the reply
  const asks = new Map(); // request id -> the request and its choices, until it is answered
  const running = new Map(); // id of a tool without a result yet -> the helper's tool call, or null
  const denied = new Set(); // ids of tools the user said no to
  const streamed = new Map(); // message id -> ids of streamed blocks not yet seen finished
  let messageId;
  let wholeBlocks = 0;
  let ready = false;
  let busy = false;
  let inTurn = false;
  let stopping = false;
  let quiet = false; // The user pressed Stop, and no message has been written since.
  let stopTimer;
  let goal = null;
  let about; // The reply to `initialize`, without the account.
  let noUltracode = false;
  const wantsTools = []; // Who waits for the program to be ready.
  let overageTold = false;
  let wantsRefresh = false;
  let size; // How many tokens fit in the conversation.
  let compactsAt; // With this many, Claude sums up the conversation by itself.
  let compaction; // What was last said about one in the turn under way.
  let isSummed = false; // Claude said in this turn that one went well.
  let closed = false;
  let requests = 0;

  const emit = (event) => { if (!closed) onEvent(event); };
  const notice = (level, text) => emit({ type: 'notice', level, text });
  const setBusy = (value) => {
    if (busy === value) return;
    busy = value;
    emit({ type: 'busy', busy });
  };
  const showOptions = () => emit({ type: 'options', ...shown });
  function report(change) {
    const next = { ...shown, ...change };
    if (next.model === shown.model && next.mode === shown.mode && next.effort === shown.effort) return;
    shown = next;
    showOptions();
  }

  const child = startJsonProcess({ program, args, cwd, env, onMessage, onExit });
  const helpers = createHelpers({
    emit: (given) => emit({ type: 'helpers', helpers: given }),
    isTurn: () => inTurn,
    // A step of a helper that never said how it went does not stay at work for ever.
    onOver() {
      if (!inTurn) endTools((parent) => parent != null);
    },
  });

  function endTools(matches) {
    for (const [id, parent] of running) {
      if (!matches(parent)) continue;
      running.delete(id);
      emit({ type: 'tool', id, status: denied.delete(id) ? 'declined' : 'failed' });
    }
  }

  function setGoalState(next) {
    goal = next; // Also "no goal" is told again: the page may know of one from before this program.
    emit({ type: 'goal', goal });
  }

  const request = (body, id = `board-${++requests}`) => child.send({ type: 'control_request', request_id: id, request: body });
  const respond = (body) => child.send({ type: 'control_response', response: body });
  function call(body, done, failed = () => {}) {
    const id = `board-${++requests}`;
    calls.set(id, { done, failed });
    request(body, id);
  }

  /** The name the user picked, if Claude answers with the model that name stands for. */
  const modelName = (id) => (models.some((m) => m.value === wanted.model && m.resolvedModel === id) ? wanted.model : id);

  function programMode(mode) {
    if (typeof mode !== 'string') return;
    applied.mode = wanted.mode = chatMode(mode);
    report({ mode: wanted.mode });
  }

  /** Changes one setting of the running program, and shows what it says it did. */
  function change(key, body, done) {
    const before = applied[key];
    applied[key] = wanted[key];
    call(body, done, (error) => {
      applied[key] = wanted[key] = before;
      notice('error', `Claude could not change the ${key}: ${error}`);
      // The host forgets a choice that cannot be used; a mode is reported as it is anyway.
      emit({ type: 'options', ...shown, ...(key !== 'mode' && { revert: { [key]: before } }) });
    });
  }

  function apply() {
    if (!ready || closed) return;
    if (wanted.model !== applied.model) {
      change('model', { subtype: 'set_model', model: wanted.model ?? 'default' }, ({ model }) => {
        report({ model: wanted.model && typeof model === 'string' ? modelName(model) : wanted.model });
        askContext(); // Another model can have another size.
        askSettings(); // And another effort.
      });
    }
    // Back to the model's own choice needs a new start: `null` here would give another level.
    if (wanted.effort !== applied.effort && wanted.effort !== null) {
      const isUltra = wanted.effort === 'ultracode';
      const settings = { effortLevel: isUltra ? 'xhigh' : wanted.effort, ultracode: isUltra };
      change('effort', { subtype: 'apply_flag_settings', settings }, askSettings);
    }
    // `other` is a mode the program chose itself; it is never asked for.
    if (!isReview && wanted.mode !== applied.mode && PERMISSION_MODES[wanted.mode]) {
      change('mode', { subtype: 'set_permission_mode', mode: controlMode(wanted.mode) }, ({ mode }) => programMode(mode));
    }
  }

  /** What the model really uses. Nothing else of the settings is read. */
  function askSettings() {
    call({ subtype: 'get_settings' }, ({ applied: used }) => {
      if (!used || typeof used !== 'object') return;
      if (used.ultracodeAvailable === false && !noUltracode) {
        noUltracode = true;
        emit(aboutOf(about, noUltracode));
      }
      report({ effort: used.ultracode === true ? 'ultracode' : EFFORTS.includes(used.effort) ? used.effort : null });
    });
  }

  function askContext() {
    call({ subtype: 'get_context_usage' }, (answer) => {
      const { totalTokens: used, maxTokens, autoCompactThreshold: threshold, isAutoCompactEnabled, categories } = answer;
      if (Number.isFinite(maxTokens) && maxTokens > 0) size = maxTokens;
      compactsAt = isAutoCompactEnabled === true && Number.isFinite(threshold) && threshold > 0 && threshold <= size ? threshold : undefined;
      const parts = list(categories).filter(({ kind, tokens }) => kind === 'used' && Number.isFinite(tokens) && tokens > 0)
        .slice(0, MAX_PARTS).map(({ name, tokens }) => ({ name: string(name).slice(0, 60), tokens }));
      if (Number.isFinite(used)) emit({ type: 'usage', used, ...room(), ...(parts.length && { parts }) });
    });
  }
  const room = () => ({ ...(size && { size }), ...(compactsAt && { compactsAt }) });

  /** Claude sums up the conversation, because it was asked to (`/compact`) or because it is full. */
  function showCompact(status, more) {
    if (compaction === status) return; // It is said in more than one way.
    compaction = status;
    isSummed = false; // A success said before is about an earlier one.
    emit({ type: 'compact', status, ...more });
    if (status === 'done') askContext();
  }

  function refresh() {
    if (closed) return;
    if (!ready) {
      wantsRefresh = true;
      return;
    }
    call({ subtype: 'get_usage' }, ({ rate_limits: limits, subscription_type: plan }) => {
      if (!limits || typeof limits !== 'object') return;
      const note = /^[a-z]{1,20}$/i.test(plan) ? `${plan[0].toUpperCase()}${plan.slice(1)} plan` : undefined;
      emit({ type: 'limits', windows: windowsOf(limits), ...(note && { note }) });
    });
    askContext();
  }

  /** Ends the timers and tells those who wait for an answer that none comes. */
  function forget() {
    clearTimeout(starting);
    clearTimeout(stopTimer);
    helpers.close();
    for (const { failed } of [...calls.values()]) failed('Claude ended.');
    calls.clear();
    for (const { reject } of wantsTools.splice(0)) reject(new Error('Claude ended before it could say.'));
  }

  function close(error, signIn) {
    for (const id of [...asks.keys()]) withdraw(id);
    if (inTurn) emit({ type: 'turn', status: 'failed' });
    setBusy(false);
    emit({ type: 'end', ...(error && { error }), ...(signIn && { signIn }) });
    closed = true;
    forget();
  }

  function onExit({ code, error }) {
    if (!closed) close(error || (code === 0 ? undefined : `Claude ended unexpectedly (code ${code}).`));
  }

  // `origin` says that the user typed it: without that the word "ultracode" in it does nothing.
  const say = (content, isHuman) => child.send({
    type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '',
    ...(isHuman && { origin: { kind: 'human' } }),
  });

  function write({ content, human }) {
    quiet = false;
    if (!inTurn) {
      inTurn = true;
      stopping = false;
      helpers.newMessage();
    }
    say(content, human);
  }

  /** Claude began a turn by itself, for example when a task in the background ended. */
  function beginTurn() {
    if (inTurn || !ready) return;
    inTurn = true;
    stopping = false;
    setBusy(true);
    helpers.turnBegan();
    if (!quiet) return;
    stopping = true; // The user stopped everything.
    request({ subtype: 'interrupt' });
  }

  function onInitialize({ subtype, response, error }) {
    if (subtype === 'success' && usesPlan(response?.account)) {
      ready = true;
      models = list(response.models);
      const { account, ...offered } = response;
      about = offered;
      emit(aboutOf(about));
      showOptions();
      apply();
      askSettings();
      queue.splice(0).forEach(write);
      wantsTools.splice(0).forEach(askTools);
      if (wantsRefresh) refresh();
      return;
    }
    if (subtype === 'success') close(NOT_PLAN, SIGN_IN);
    else close(`Claude did not start: ${error}`);
    child.stop();
  }

  function onReply({ request_id: id, subtype, response, error } = {}) {
    if (id === 'initialize') {
      clearTimeout(starting);
      if (!ready) onInitialize({ subtype, response, error });
      return;
    }
    const waiting = calls.get(id);
    if (!waiting) return;
    calls.delete(id);
    if (subtype === 'success') waiting.done(response || {});
    else waiting.failed(string(error) || 'no reason given');
  }

  function onStream(event) {
    if (event.type === 'message_start') messageId = event.message?.id;
    if (event.type !== 'content_block_delta' || !event.delta) return;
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

  function onToolUse({ id, name, input }, parent) {
    if (name === 'TodoWrite') return emit({ type: 'plan', steps: planSteps(input?.todos) });
    if (name === 'ExitPlanMode' || name === 'AskUserQuestion') return; // Their card shows them.
    running.set(id, parent ?? null);
    const described = describeTool(name, input, cwd);
    // A row may be cut; a question never is.
    if (described.kind === 'other') described.detail = described.detail.slice(0, 2000);
    emit({ type: 'tool', id, ...described, status: 'running' });
  }

  function onAssistant({ message, parent_tool_use_id: parent }) {
    for (const block of list(message.content)) {
      if (block.type === 'tool_use') onToolUse(block, parent);
      else if (parent == null && (block.type === 'text' || block.type === 'thinking')) onBlock(message, block);
    }
    const usage = message.usage;
    if (parent != null || !usage) return;
    const used = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']
      .reduce((sum, key) => sum + count(usage[key]), 0);
    emit({ type: 'usage', used, ...room() });
  }

  function onToolResults({ message }) {
    if (!Array.isArray(message.content)) return;
    for (const { type, tool_use_id: id, content, is_error: failed } of list(message.content)) {
      if (type !== 'tool_result' || !running.delete(id)) continue;
      const status = denied.delete(id) ? 'declined' : failed ? 'failed' : 'done';
      emit({ type: 'tool', id, status, output: outputOf(content) });
    }
  }

  /** A permission question, a plan to approve or a question of Claude's own. */
  function questionFor({ tool_name: tool, input, permission_suggestions: suggestions, decision_reason: reason }) {
    if (tool === 'AskUserQuestion') {
      const questions = questionsOf(input);
      return questions && { kind: 'question', title: 'Claude has a question', questions, choices: QUESTION_CHOICES };
    }
    if (tool === 'ExitPlanMode') {
      // Whatever else comes with the plan is shown: approving may allow it too. Not the prompts
      // it asks to be allowed, which are never passed back.
      const notes = Object.entries(input).filter(([name]) => !['plan', 'planFilePath', 'allowedPrompts'].includes(name))
        .map(([name, value]) => `${name}: ${JSON.stringify(value)}`);
      if (!string(input.plan)) notes.push('The text of the plan was not given');
      return { kind: 'plan', title: 'Claude has a plan', markdown: string(input.plan), ...(notes.length && { notes }), choices: PLAN_CHOICES };
    }
    const described = describeTool(tool, input, cwd);
    // Allowing workflows for longer would allow scripts that nobody has seen.
    const longer = tool === 'Workflow' ? undefined : sessionChoice(suggestions, described.kind);
    const choices = [{ id: 'allow', label: 'Allow' }];
    if (longer) choices.push({ id: 'allowSession', label: longer.label });
    choices.push({ id: 'deny', label: 'Deny' });
    const notes = [...(described.notes || []), ...(longer?.notes || [])];
    return { ...described, ...(notes.length && { notes }), ...(reason && { reason: String(reason) }), choices, updates: longer?.updates };
  }

  function onRequest({ request_id: id, request: body }) {
    if (body?.subtype !== 'can_use_tool') {
      respond({ subtype: 'error', request_id: id, error: 'Not supported' });
      return;
    }
    const input = body.input && typeof body.input === 'object' ? body.input : {};
    // A review is read-only, so nothing may end its plan mode.
    const question = !(isReview && body.tool_name === 'ExitPlanMode') && questionFor({ ...body, input });
    if (!question) {
      denied.add(body.tool_use_id);
      respond({ subtype: 'success', request_id: id, response: { behavior: 'deny', message: 'Agent Board cannot show this request.' } });
      return;
    }
    const { updates, ...shownToUser } = question;
    asks.set(id, { body: { ...body, input }, updates, ...shownToUser });
    emit({ type: 'ask', id, ...shownToUser });
  }

  function withdraw(id) {
    if (asks.delete(id)) emit({ type: 'asked', id, choice: 'none' });
  }

  function answer(id, choice, more) {
    const open = asks.get(id);
    if (closed || !open || !open.choices.some((one) => one.id === choice)) return;
    const { body, updates, kind, questions } = open;
    asks.delete(id);
    let response;
    if (choice === 'deny') {
      denied.add(body.tool_use_id);
      response = { behavior: 'deny', message: string(more?.text).trim() || (kind === 'plan' ? PLAN_DENIAL : DENIAL) };
    } else if (kind === 'question') {
      response = { behavior: 'allow', updatedInput: { ...body.input, answers: answersOf(questions, more?.answers) } };
    } else if (kind === 'plan') {
      // Permissions that would come with the plan are not asked for on the user's behalf.
      const { allowedPrompts, ...input } = body.input;
      response = { behavior: 'allow', updatedInput: input };
    } else {
      response = { behavior: 'allow', updatedInput: body.input };
      if (choice === 'allowSession') response.updatedPermissions = updates;
    }
    respond({ subtype: 'success', request_id: id, response });
    const reason = choice === 'deny' && string(more?.text).trim();
    emit({
      type: 'asked', id, choice,
      ...(kind === 'question' && choice !== 'deny' && { answers: chosenOf(questions, more?.answers) }),
      ...(reason && { text: reason }),
    });
    if (choice === 'planAsk' || choice === 'planEdits') {
      wanted.mode = choice === 'planAsk' ? 'ask' : 'edits';
      applied.mode = null; // Claude has left plan mode for one of its own choosing.
      apply();
    }
  }

  /** Ends the goal as part of the turn that is being stopped, so that it does not go on. */
  function clearStoppedGoal() {
    setGoalState(null);
    say('/goal clear', true);
  }

  function onResult({ subtype, is_error: isError, result }) {
    if (isSummed) showCompact('done');
    const isAway = helpers.isAway();
    // A tool that was interrupted may never report back. A helper that goes on keeps its own.
    endTools((parent) => parent == null || !isAway);
    denied.clear();
    streamed.clear();
    for (const [id, { body }] of [...asks]) if (!(isAway && body.agent_id)) withdraw(id);
    if (stopping && goal?.status === 'active') return clearStoppedGoal();
    const turn = stopping ? { status: 'stopped' }
      : isError || subtype !== 'success' ? { status: 'failed', error: result || subtype } : { status: 'done' };
    inTurn = false;
    stopping = false;
    compaction = undefined;
    isSummed = false;
    helpers.turnEnded(turn.status === 'stopped'); // First: the turn's end must not look like the end of all work.
    emit({ type: 'turn', ...turn });
    setBusy(false);
    askContext();
  }

  function onRateLimit(info) {
    const { status, resetsAt, isUsingOverage } = info || {};
    if (isUsingOverage === true && !overageTold) {
      overageTold = true;
      notice('warning', 'Claude is now using extra usage, which can cost money beyond your plan.');
    }
    const reset = resetsAt ? ` It resets ${new Date(resetsAt * 1000).toLocaleString()}.` : '';
    if (status === 'allowed_warning') notice('info', `You are close to your Claude usage limit.${reset}`);
    if (status === 'rejected') notice('error', `You have reached your Claude usage limit.${reset}`);
  }

  function onSystem(message) {
    const {
      subtype, session_id: id, model, permissionMode, status, compact_result: result, compact_error: error, compact_metadata: metadata,
    } = message;
    if (helpers.read(message)) return;
    if (subtype === 'init') {
      beginTurn();
      emit({ type: 'session', id, model });
      if (typeof model === 'string') report({ model: modelName(model) });
    }
    if (subtype === 'init' || subtype === 'status') programMode(permissionMode);
    if (subtype === 'status' && status === 'compacting') showCompact('running');
    if (result === 'success') isSummed = true; // The boundary should follow, and says more.
    if (subtype === 'compact_boundary') showCompact('done', metadata?.trigger === 'auto' && { auto: true });
    else if (result === 'failed') showCompact('failed', string(error) && { error: string(error).slice(0, 500) });
  }

  function onGoal(value) {
    if (!value || typeof value !== 'object') return setGoalState(null);
    const { condition, iterations, last_reason: reason } = value;
    if (typeof condition !== 'string') return;
    setGoalState({
      text: condition.slice(0, 2000), status: 'active',
      ...(Number.isSafeInteger(iterations) && iterations >= 0 && { rounds: iterations }),
      ...(typeof reason === 'string' && reason && { reason: reason.slice(0, 500) }),
    });
  }

  function onSuggestion(text) {
    if (suggestions && !busy && typeof text === 'string' && text.trim()) emit({ type: 'suggestion', text: text.slice(0, 1000) });
  }

  function onMessage(message) {
    if (closed) return;
    const own = message.parent_tool_use_id == null;
    if (own && (message.type === 'stream_event' || message.type === 'assistant')) beginTurn();
    switch (message.type) {
      case 'control_response': onReply(message.response); break;
      case 'control_request': onRequest(message); break;
      case 'control_cancel_request': withdraw(message.request_id); break;
      case 'system': onSystem(message); break;
      case 'stream_event': if (own && message.event) onStream(message.event); break;
      case 'assistant': if (Array.isArray(message.message?.content)) onAssistant(message); break;
      case 'user': if (message.message) onToolResults(message); break;
      case 'result': onResult(message); break;
      case 'rate_limit_event': onRateLimit(message.rate_limit_info); break;
      case 'active_goal': onGoal(message.value); break;
      case 'prompt_suggestion': onSuggestion(message.suggestion); break;
    }
  }

  // A program that never answers would hold every message for ever.
  const starting = setTimeout(() => {
    close('Claude Code did not answer in time, so nothing was sent.');
    child.stop();
  }, START_LIMIT);
  starting.unref?.();
  request({ subtype: 'initialize', ...(suggestions && !isReview && { promptSuggestions: true }) }, 'initialize');

  /** The message's content. Images are read now, when they are sent. */
  function contentFor(text, images) {
    if (!images?.length) return text;
    const blocks = checkImages(images).map(({ path: file, mime }) => ({
      type: 'image', source: { type: 'base64', media_type: mime, data: fs.readFileSync(file).toString('base64') },
    }));
    return [...blocks, ...(text ? [{ type: 'text', text }] : [])];
  }

  function send(text, images, { human = false } = {}) {
    if (closed) return;
    const message = { content: contentFor(text, images), human };
    const [, aim] = /^\/goal\s+([\s\S]*\S)/.exec(text) || [];
    if (aim && !isReview) setGoalState(GOAL_ENDS.test(aim) ? null : { text: aim.slice(0, 2000), status: 'active' });
    setBusy(true);
    if (ready) write(message);
    else queue.push(message);
  }

  function askTools({ resolve, reject }) {
    const late = setTimeout(() => reject(new Error('Claude did not say which tools are connected.')), TOOLS_LIMIT);
    late.unref?.();
    call({ subtype: 'mcp_status' }, (answer) => {
      clearTimeout(late);
      resolve(toolsOf(answer));
    }, (error) => {
      clearTimeout(late);
      reject(new Error(`Claude could not say which tools are connected: ${error}`));
    });
  }

  /** Tells every task in the background to stop, and ends the program if one does not. */
  function stopHelpers() {
    const ids = [...helpers.ids()];
    helpers.stop();
    for (const id of ids) request({ subtype: 'stop_task', task_id: id });
    if (!ids.length || stopTimer) return;
    stopTimer = setTimeout(() => {
      stopTimer = undefined;
      const left = helpers.ids();
      if (closed || !ids.some((id) => left.has(id))) return;
      notice('warning', 'Some helpers did not stop, so Claude was ended. Send a message to go on.');
      close();
      child.stop(true);
    }, STOP_LIMIT);
    stopTimer.unref?.();
  }

  function stop() {
    const isAway = helpers.isAway();
    const hasGoal = goal?.status === 'active';
    if (closed || (!busy && !isAway && !hasGoal)) return;
    quiet = true;
    if (busy && !inTurn) { // Still starting: the waiting messages are the current turn.
      queue.length = 0;
      if (hasGoal) setGoalState(null); // It was still waiting to be sent.
      emit({ type: 'turn', status: 'stopped' });
      setBusy(false);
    } else {
      stopping = inTurn;
      for (const id of [...asks.keys()]) answer(id, 'deny');
      if (inTurn) request({ subtype: 'interrupt' });
      else if (hasGoal) {
        inTurn = stopping = true;
        setBusy(true);
        clearStoppedGoal();
      } else emit({ type: 'turn', status: 'stopped' }); // Or a team would take the last turn's end for this one.
    }
    stopHelpers();
  }

  return {
    send,
    answer,
    refresh,
    stop,
    compact: () => send('/compact'),
    setGoal: (text) => send(`/goal ${text}`, undefined, { human: true }),
    clearGoal() {
      setGoalState(null);
      send('/goal clear', undefined, { human: true });
    },
    tools: () => new Promise((resolve, reject) => {
      if (closed) reject(new Error('Claude ended.'));
      else if (ready) askTools({ resolve, reject });
      else wantsTools.push({ resolve, reject });
    }),
    setOptions(next) {
      const checked = checkOptions('claude', next);
      if (closed) return false;
      wanted = { ...checked, mode: isReview ? 'plan' : checked.mode };
      apply();
      // A style goes in at the start, and so does the model's own effort.
      return (wanted.style ?? null) === startStyle && !(wanted.effort === null && applied.effort !== null);
    },
    dispose(now) {
      if (!closed) for (const id of helpers.ids()) request({ subtype: 'stop_task', task_id: id });
      closed = true;
      forget();
      return child.stop(now);
    },
  };
}

module.exports = { startClaudeSession };
