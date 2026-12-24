'use strict';

// Talks to `codex app-server` and turns what it says into the chat panel's events.
// See docs/chat-panel.md. This is the only file that knows Codex's protocol.

const { placeOf, OUTSIDE, checkOptions, checkImages } = require('./agents');
const { startJsonProcess } = require('./json-process');
const ollama = require('./ollama');
const { version } = require('../package.json');

const MAX_OUTPUT = 20000;
const START_LIMIT = 60_000; // For a program to answer the first request.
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
const OTHER_PROVIDER = 'Codex is set to use a model provider other than OpenAI, so nothing was sent. '
  + 'Remove `model_provider` from your Codex settings, then try again.';
const NOT_LOCAL = 'Codex did not say that it uses the models on this computer, so nothing was sent.';

const SIGN_IN = [{ id: 'account', label: 'Sign in with ChatGPT' }];

const PLAN_ONLY = 'Plan only: do not change any files. Reply with a plan, then wait.';
const MODES = [
  { id: 'ask', label: 'Ask', detail: 'Your own Codex settings' },
  { id: 'plan', label: 'Plan', detail: 'Read-only, and asks for a plan' },
  { id: 'auto', label: 'Auto', detail: "Codex's own reviewer decides what is safe" },
];
const QUESTION_CHOICES = [{ id: 'submit', label: 'Submit' }, { id: 'deny', label: 'Skip' }];
const SANDBOXES = ['readOnly', 'workspaceWrite'];
const REVIEWERS = ['user', 'auto_review', 'guardian_subagent'];

const cut = (text) => String(text).slice(-MAX_OUTPUT);
const oneLine = (text) => String(text).trim().split('\n')[0].slice(0, 80);
const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const string = (value) => (typeof value === 'string' ? value : '');

/** Whether Codex's settings let it work without asking or without a sandbox. */
const unsafe = ({ approvalPolicy, sandbox }) => approvalPolicy === 'never'
  || (sandbox?.type !== undefined && !SANDBOXES.includes(sandbox.type));

/**
 * The settings of a turn in this mode. They stick to later turns, so `ask` sends back what Codex
 * reported at the start, except that "never ask" and "no sandbox" are never sent.
 */
function permissions(mode, { approvalPolicy, approvalsReviewer, sandbox }) {
  const known = approvalPolicy === 'untrusted' || approvalPolicy === 'on-request' || approvalPolicy?.granular;
  const policy = approvalPolicy && (known ? approvalPolicy : 'on-request');
  const reviewer = REVIEWERS.includes(approvalsReviewer) ? approvalsReviewer : undefined;
  const own = sandbox && (SANDBOXES.includes(sandbox.type) ? sandbox : { type: 'workspaceWrite' });
  const chosen = {
    ask: { approvalPolicy: policy, approvalsReviewer: reviewer, sandboxPolicy: own },
    // Nobody but the user may let a plan out of the read-only sandbox.
    plan: { approvalPolicy: policy || 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } },
    auto: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: own },
  }[mode];
  return Object.fromEntries(Object.entries(chosen).filter(([, value]) => value));
}

/**
 * Codex's own settings for a conversation in which another mode was used. That mode stuck to it, and
 * Codex may report it as the user's own, so what was saved at its start counts instead.
 */
function restored({ sandbox }, saved = {}) {
  const fallback = {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: sandbox && sandbox.type !== 'readOnly' ? sandbox : { type: 'workspaceWrite' },
  };
  return { ...fallback, ...Object.fromEntries(Object.entries(saved).filter(([, value]) => value)) };
}

/** "5 hours" or "7 days", from the length of a limit's window. */
function windowLabel(minutes) {
  const [length, unit] = minutes % 1440 === 0 ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${length} ${unit}${length === 1 ? '' : 's'}`;
}

/** A window of a limit with an update to it, in which a field that is null or missing has not changed. */
function mergeWindow(before, update) {
  if (!update || typeof update !== 'object') return before;
  const news = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined));
  const isOther = news.windowDurationMins && before?.windowDurationMins && news.windowDurationMins !== before.windowDurationMins;
  return isOther ? news : { ...before, ...news };
}

/** The windows that Codex gives both a length and a value for. */
function windowsOf({ primary, secondary }) {
  return [primary, secondary].flatMap((window) => {
    const { usedPercent, windowDurationMins: minutes, resetsAt } = window || {};
    if (!Number.isFinite(usedPercent) || !Number.isFinite(minutes) || minutes <= 0) return [];
    return [{ label: windowLabel(minutes), usedPercent, ...(Number.isFinite(resetsAt) && { resetsAt: resetsAt * 1000 }) }];
  });
}

function modelsOf(data) {
  return list(data).filter((model) => !model.hidden && typeof (model.model ?? model.id) === 'string').map((model) => ({
    id: model.model ?? model.id,
    label: string(model.displayName) || model.model || model.id,
    detail: string(model.description),
    efforts: list(model.supportedReasoningEfforts).map((one) => one.reasoningEffort).filter((effort) => typeof effort === 'string'),
    ...(string(model.defaultReasoningEffort) && { defaultEffort: model.defaultReasoningEffort }),
    images: !Array.isArray(model.inputModalities) || model.inputModalities.includes('image'),
  }));
}

const skillsOf = (data) => list(data).flatMap((entry) => list(entry.skills))
  .filter((skill) => skill.enabled !== false && typeof skill.name === 'string')
  .map((skill) => ({ name: `$${skill.name}`, detail: string(skill.shortDescription) || string(skill.description), hint: '' }));

function questionsOf(questions) {
  const given = list(questions);
  const usable = (q) => typeof q.id === 'string' && typeof q.question === 'string' && !q.isSecret;
  if (!given.length || given.length !== questions.length || !given.every(usable)) return undefined;
  return given.map((q) => ({
    id: q.id,
    header: string(q.header),
    text: q.question,
    options: list(q.options).map((option) => ({ label: string(option.label), detail: string(option.description) })),
    multi: false,
  }));
}

/** What the user answered, by the question's id. */
const chosenOf = (questions, given) => Object.fromEntries(questions.map(({ id }) =>
  [id, (Array.isArray(given?.[id]) ? given[id] : []).filter((one) => typeof one === 'string')]));

/** `/bin/zsh -lc 'npm test'` -> `npm test`, so the title says what really runs. */
function innerCommand(given) {
  const command = String(given);
  const wrapped = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]+)$/.exec(command);
  if (!wrapped) return command;
  const quoted = /^(['"])([\s\S]*)\1$/.exec(wrapped[1]);
  if (!quoted) return wrapped[1];
  return quoted[1] === "'" ? quoted[2].replaceAll("'\\''", "'") : quoted[2].replace(/\\(["\\$`])/g, '$1');
}

/** Codex gives the bare content of an added or deleted file; the page wants a diff. */
function unifiedDiff({ diff, kind }) {
  if (typeof diff !== 'string') return '';
  if (kind?.type === 'update' || diff.startsWith('@@') || !diff) return diff;
  const lines = diff.replace(/\n$/, '').split('\n');
  const added = kind?.type === 'add';
  const range = added ? `-0,0 +1,${lines.length}` : `-1,${lines.length} +0,0`;
  return [`@@ ${range} @@`, ...lines.map((line) => `${added ? '+' : '-'}${line}`)].join('\n');
}

/** The title, files and notes of a file change. A move also lists where the file goes. */
function describeChanges(cwd, given) {
  let outside = false;
  const place = (file) => {
    const found = placeOf(file, cwd);
    outside ||= found.outside;
    return found.path;
  };
  const files = [];
  const changes = list(given);
  let title = changes.length ? `Change ${changes.length} files` : 'Change files';
  for (const change of changes) {
    const file = place(change.path);
    const to = change.kind?.move_path && place(change.kind.move_path);
    files.push({ path: file, diff: unifiedDiff(change) }, ...(to ? [{ path: to, diff: '' }] : []));
    const verb = { add: 'Add', delete: 'Delete' }[change.kind?.type] || 'Edit';
    if (changes.length === 1) title = to ? `Move ${file} to ${to}` : `${verb} ${file}`;
  }
  return { title, files, ...(outside && { notes: [OUTSIDE] }) };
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
      return { kind: 'edit', ...describeChanges(cwd, item.changes) };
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
      const words = String(item.type).replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`);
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

/** `earlier` is given when a mode other than `ask` was used in the conversation to resume: `{ own? }`. */
function startCodexSession({ program, args, env, cwd, model, isLocal, isReview, resume, fork, options, earlier, onEvent }) {
  const agent = isLocal ? 'local' : 'astra';
  let wanted = checkOptions(agent, isReview ? { ...options, mode: null } : options);
  const calls = new Map(); // Our requests that wait for a reply.
  const asks = new Map(); // Questions for the user that are still open.
  const items = new Map(); // An approval for a file change names only the item.
  const queue = []; // Messages and compactions that wait for a turn of their own.
  const changed = {}; // Which settings a turn was given; they stick until they are sent back.
  let own = {}; // Codex's own settings, as it reported them for this conversation.
  let limits = {}; // The last known windows: updates only bring what changed.
  let usage; // The last usage event.
  let localModels; // What Ollama has, when the model runs on this computer.
  const roomy = new Set(); // Those of them that have been given room for Codex.
  let isMakingRoom = false;
  let lastCall = 0;
  let sent = 0;
  let steering = 0; // Messages handed to the running turn that Codex has not answered yet.
  let threadId;
  let turn = null; // The turn under way: {id?, stopping?, compact?}
  let busy = false;
  let warned = false;
  let creditsTold = false;
  let wantsRefresh = false;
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

  function end(error, signIn) {
    if (ended) return;
    clearTimeout(starting);
    withdrawAll();
    setBusy(false);
    emit({ type: 'end', ...(error && { error }), ...(signIn && { signIn }) });
    ended = true;
    proc.stop();
  }

  const giveUp = (what) => (error) => end(`${what}: ${error?.message}`);

  function connect() {
    const clientInfo = { name: 'agent_board', title: 'Agent Board', version };
    call('initialize', { clientInfo }, () => {
      clearTimeout(starting);
      proc.send({ method: 'initialized' });
      if (isLocal) checkLocal();
      else call('account/read', {}, checkPlan, giveUp('Codex could not check how you are signed in'));
    }, giveUp('Codex could not start'));
  }

  function checkPlan(result) {
    if (result?.account?.type !== 'chatgpt') return end(NOT_THE_PLAN, SIGN_IN);
    openThread({ model: wanted.model ?? model });
  }

  /** A model on this computer needs no account. Only what Ollama itself runs here may be used. */
  async function checkLocal() {
    try {
      localModels = await ollama.listModels();
      if (ended || disposed) return;
      // Nobody but the user may answer the questions: another reviewer may not be on this computer. With
      // "untrusted" Codex asks about nearly every command. A small model does not know that
      // it can ask by itself, so without this it only finds that it may not write.
      openThread({
        model: ollama.copyOf(localModel()), modelProvider: ollama.PROVIDER, approvalPolicy: 'untrusted', approvalsReviewer: 'user',
      });
    } catch (error) {
      end(error.message);
    }
  }

  function localModel(chosen = wanted.model) {
    if (chosen && !localModels.some((one) => one.id === chosen)) throw new Error(`The model "${chosen}" is not on this computer.`);
    return chosen ?? localModels[0].id;
  }

  function openThread(which) {
    // Without `sandbox` and `approvalPolicy` the user's own Codex settings apply, as in the terminal.
    const params = { cwd, ...which, ...(isReview && { sandbox: 'read-only' }) };
    const open = (method, extra, what) => call(method, { ...extra, ...params }, opened, giveUp(what));
    if (!resume) open('thread/start', {}, 'Codex could not start a conversation');
    else open(fork ? 'thread/fork' : 'thread/resume', { threadId: resume, excludeTurns: true }, 'Codex could not continue the earlier conversation');
  }

  /** Before the first turn of a model, so that nothing is made by just looking. */
  async function makeRoom(id) {
    isMakingRoom = true;
    setBusy(true);
    let problem;
    try {
      await ollama.makeRoom(id);
      roomy.add(id);
    } catch (error) {
      problem = error.message;
    }
    isMakingRoom = false;
    if (ended || disposed) return;
    if (problem && queue.length) {
      queue.shift();
      emit({ type: 'turn', status: 'failed', error: problem });
    }
    if (queue.length) next();
    else setBusy(false);
  }

  function opened(answer) {
    const result = isLocal && answer ? { ...answer, model: localModel() } : answer; // Not the name of the copy.
    // The account can be on the plan while the settings send the work somewhere that bills.
    if (isLocal && result?.modelProvider !== ollama.PROVIDER) return end(NOT_LOCAL);
    if (!isLocal && result?.modelProvider && result.modelProvider !== 'openai') return end(OTHER_PROVIDER);
    if (typeof result?.thread?.id !== 'string') return end('Codex could not start a conversation.');
    threadId = result.thread.id;
    own = result;
    if (resume && earlier) {
      own = { ...result, ...restored(result, earlier.own) };
      changed.mode = true; // So that the next turn says what is allowed, also for `ask`.
    }
    const { approvalPolicy, approvalsReviewer, sandbox } = result;
    // Only a new conversation reports what is surely the user's own.
    const started = !resume && { own: { approvalPolicy, approvalsReviewer, sandbox } };
    emit({ type: 'session', id: threadId, model: result.model || model, ...started });
    showOptions();
    next();
    askAbout();
    if (wantsRefresh) refresh();
  }

  function showOptions() {
    const asIs = !changed.model && !wanted.model;
    const chosen = wanted.model ?? (asIs ? own.model : model ?? own.model);
    let { mode } = wanted;
    if (isReview) mode = 'plan';
    else if (mode === 'ask' && !changed.mode && unsafe(own)) mode = 'other';
    emit({ type: 'options', model: chosen ?? null, effort: wanted.effort ?? own.reasoningEffort ?? null, mode });
  }

  /** What Codex offers, once both lists are in. A list it cannot give stays empty. */
  function askAbout() {
    const found = {};
    const got = (key, value) => {
      found[key] = value;
      if (found.models && found.commands) emit({ type: 'about', ...found, modes: isLocal ? MODES.filter(({ id }) => id !== 'auto') : MODES });
    };
    if (isLocal) got('models', localModels);
    else call('model/list', {}, (result) => got('models', modelsOf(result?.data)), () => got('models', []));
    call('skills/list', { cwds: [cwd] }, (result) => got('commands', skillsOf(result?.data)), () => got('commands', []));
  }

  /** Updates name only what changed. Some are about another limit than the plan's own. */
  function showLimits(update) {
    if (!update || typeof update !== 'object' || (update.limitId ?? 'codex') !== 'codex') return;
    limits = { primary: mergeWindow(limits.primary, update.primary), secondary: mergeWindow(limits.secondary, update.secondary) };
    emit({ type: 'limits', windows: windowsOf(limits) });
  }

  function refresh() {
    if (ended || disposed) return;
    if (!threadId) {
      wantsRefresh = true;
      return;
    }
    // A model on this computer uses nothing of the plan.
    if (!isLocal) call('account/rateLimits/read', {}, (result) => {
      limits = {}; // This is all of it, so nothing from before is kept.
      showLimits(result?.rateLimitsByLimitId?.codex || result?.rateLimits);
    }, () => {});
    if (usage) emit(usage); // Codex has no request for the context; it reports it by itself.
  }

  /** The settings the next turn is started with: only what differs, or has to be taken back. */
  function turnSettings() {
    // A local model is named every time: it has to be the one that was given room.
    const chosen = isLocal ? localModel() : wanted.model ?? (changed.model ? model ?? own.model : undefined);
    const effort = wanted.effort ?? (changed.effort ? own.reasoningEffort : undefined);
    const settings = { ...(chosen && { model: isLocal ? ollama.copyOf(chosen) : chosen }), ...(effort && { effort }) };
    changed.model ||= Boolean(chosen);
    changed.effort ||= Boolean(effort);
    if (!isReview && (wanted.mode !== 'ask' || changed.mode)) {
      Object.assign(settings, permissions(wanted.mode, own));
      changed.mode = true;
    }
    return settings;
  }

  const inputOf = ({ text, images }) => [
    { type: 'text', text: !isReview && wanted.mode === 'plan' ? `${PLAN_ONLY}\n\n${text}` : text },
    ...images.map((image) => ({ type: 'localImage', path: image.path })),
  ];

  function next() {
    if (!threadId || turn || steering || isMakingRoom || !queue.length) return;
    if (isLocal && !roomy.has(localModel())) return makeRoom(localModel());
    const entry = queue.shift();
    const current = { compact: entry.compact };
    turn = current;
    setBusy(true);
    const failed = (error) => { if (turn === current) finish('failed', error?.message); };
    if (entry.compact) call('thread/compact/start', { threadId }, () => {}, failed);
    else {
      call('turn/start', { threadId, input: inputOf(entry), ...turnSettings() },
        (result) => identify(current, result?.turn?.id), failed);
    }
  }

  /** Hands the waiting messages to the running turn. */
  function steer() {
    while (turn?.id && !turn.stopping && !turn.compact && queue.length && !queue[0].compact) {
      const entry = queue.shift();
      steering += 1;
      const settled = () => {
        steering -= 1;
        if (steering || turn) return;
        if (queue.length) next();
        else setBusy(false);
      };
      call('turn/steer', { threadId, expectedTurnId: turn.id, input: inputOf(entry) }, settled, () => {
        // Codex did not take it, usually because the turn had just ended: it gets the next turn.
        queue.push(entry);
        queue.sort((a, b) => a.order - b.order);
        settled();
      });
    }
  }

  function identify(current, id) {
    if (current.id) return;
    current.id = id;
    if (current.stopping) interrupt();
    else if (turn === current) steer();
  }

  // An error here means the turn had already ended.
  const interrupt = () => call('turn/interrupt', { threadId, turnId: turn.id }, () => {}, () => {});

  function finish(status, error) {
    turn = null;
    withdrawAll();
    items.clear();
    emit({ type: 'turn', status, ...(error && { error }) });
    if (queue.length) next();
    else if (!steering) setBusy(false);
  }

  function receive(message) {
    const { id, method } = message;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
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
    const respond = (choice, more) => proc.send({ id: requestId, result: result(choice, more) });
    if (turn?.stopping) return respond('deny');
    const id = `${params.itemId}#${requestId}`;
    const choices = question.choices || CHOICES;
    asks.set(id, { requestId, respond, choices, questions: question.questions });
    emit({ type: 'ask', id, ...question, ...(string(params.reason) && { reason: params.reason }), choices });
  }

  function answer(id, choice, more) {
    const open = asks.get(id);
    if (!open || !open.choices.some((one) => one.id === choice)) return;
    asks.delete(id);
    open.respond(choice, more);
    const reason = choice === 'deny' && string(more?.text).trim();
    emit({
      type: 'asked', id, choice,
      ...(open.questions && choice !== 'deny' && { answers: chosenOf(open.questions, more?.answers) }),
      ...(reason && { text: reason }),
    });
    // Codex's answers have no room for a reason, so it is said in the conversation.
    if (reason) send(reason);
  }

  /** The turn or program ended first: Codex still gets a "no", but the user did not say it. */
  function withdrawAll() {
    for (const [id, open] of asks) {
      asks.delete(id);
      open.respond('deny');
      emit({ type: 'asked', id, choice: 'none' });
    }
  }

  function withdraw(requestId) {
    for (const [id, open] of asks) {
      if (open.requestId !== requestId) continue;
      asks.delete(id);
      emit({ type: 'asked', id, choice: 'none' });
    }
  }

  const decision = (choice) => ({ decision: DECISIONS[choice] });

  /** Nobody can judge a request that does not say what it is for. */
  function refuse(id) {
    proc.send({ id, result: decision('deny') });
    emit({ type: 'notice', level: 'warning', text: 'A request was refused because Codex did not say what it wanted.' });
  }

  function serve(id, method, params) {
    const item = items.get(params.itemId);
    if (method === 'item/commandExecution/requestApproval') {
      const command = params.command || item?.command || '';
      const host = params.networkApprovalContext?.host;
      if (!command && !host) return refuse(id);
      const run = params.kind === 'writeStdin' ? `Terminal input: ${command}` : `Run ${innerCommand(command).trim()}`;
      const title = host ? `Allow network access to ${host}` : run;
      const detail = [command, params.cwd && `In: ${params.cwd}`].filter(Boolean).join('\n');
      ask(id, params, { kind: 'command', title: oneLine(title), detail }, decision);
    } else if (method === 'item/fileChange/requestApproval') {
      if (!item?.changes?.length) return refuse(id);
      ask(id, params, {
        kind: 'edit',
        ...describeChanges(cwd, item.changes),
        ...(params.grantRoot && { detail: `Also asks to write anywhere under ${params.grantRoot} for this conversation.` }),
      }, decision);
    } else if (method === 'item/tool/requestUserInput') {
      askUser(id, params);
    } else if (method === 'item/permissions/requestApproval') {
      const { network, fileSystem } = params.permissions || {};
      const granted = { ...(network && { network }), ...(fileSystem && { fileSystem }) };
      const question = { kind: 'other', title: 'Allow more access', detail: describePermissions(params.permissions, params.cwd) };
      ask(id, params, question, (choice) => (choice === 'deny'
        ? { permissions: {} }
        : { permissions: granted, scope: choice === 'allow' ? 'turn' : 'session' }));
    } else {
      proc.send({ id, error: { code: -32601, message: 'Not supported' } });
    }
  }

  function askUser(requestId, params) {
    const questions = questionsOf(params.questions);
    if (!questions) {
      const message = 'Agent Board cannot show this question. It never handles passwords or other secrets.';
      proc.send({ id: requestId, error: { code: -32602, message } });
      emit({ type: 'notice', level: 'warning', text: `A question from Codex was refused. ${message}` });
      return;
    }
    ask(requestId, params, { kind: 'question', title: 'Codex has a question', questions, choices: QUESTION_CHOICES }, (choice, more) => {
      if (choice === 'deny') return { answers: {} };
      const chosen = chosenOf(questions, more?.answers);
      return { answers: Object.fromEntries(questions.map((q) => [q.id, { answers: chosen[q.id] }])) };
    });
  }

  function showItem(item, completed) {
    if (!item) return;
    const { id, type } = item;
    if (type === 'userMessage') return;
    if (type === 'contextCompaction') {
      emit({ type: 'compact', status: completed ? 'done' : 'running', ...(!turn?.compact && { auto: true }) });
    } else if (type === 'agentMessage') {
      if (completed) emit({ type: 'text', id, text: item.text });
    } else if (type === 'reasoning') {
      const parts = item.summary?.length ? item.summary : item.content;
      if (completed && parts?.length) emit({ type: 'thinking', id, text: parts.join('\n\n') });
    } else {
      const status = ITEM_STATUS[item.status] || (completed ? 'done' : 'running');
      emit({ type: 'tool', id, ...describeItem(cwd, item), status });
    }
  }

  function warnAboutLimits({ primary, secondary, credits } = {}) {
    if (!creditsTold && credits?.hasCredits && [primary, secondary].some((limit) => limit?.usedPercent >= 100)) {
      creditsTold = true;
      const text = 'Codex is now using credits, which can cost money beyond your plan.';
      emit({ type: 'notice', level: 'warning', text });
    }
    const window = [primary, secondary].find((limit) => limit?.usedPercent > 90);
    if (warned || !window) return;
    warned = true;
    const reset = window.resetsAt ? ` It resets ${new Date(window.resetsAt * 1000).toLocaleString()}.` : '';
    emit({ type: 'notice', level: 'warning', text: `Codex has used ${window.usedPercent}% of your usage limit.${reset}` });
  }

  function notice(method, params) {
    if (method === 'serverRequest/resolved') return withdraw(params.requestId);
    if (method === 'account/rateLimits/updated') {
      if (isLocal) return;
      showLimits(params.rateLimits);
      return warnAboutLimits(params.rateLimits || {});
    }
    if (['commandExecution', 'fileChange'].includes(params.item?.type)) items.set(params.item.id, params.item);
    // Stored for helpers too: their approvals name only the item.
    if (method === 'item/fileChange/patchUpdated') {
      items.set(params.itemId, { id: params.itemId, type: 'fileChange', status: 'inProgress', changes: params.changes });
    }
    // Helpers that Codex starts have their own threads; their turns are not this conversation's.
    if (params.threadId && params.threadId !== threadId) return;
    const { itemId: id, delta } = params;
    switch (method) {
      case 'turn/started':
        turn ||= {};
        setBusy(true);
        return identify(turn, params.turn?.id);
      case 'turn/completed':
        if (turn) finish(TURN_STATUS[params.turn?.status] || 'failed', params.turn?.error?.message);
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
      case 'item/fileChange/patchUpdated':
        return showItem(items.get(id), false);
      case 'turn/plan/updated':
        return emit({ type: 'plan', steps: list(params.plan).map(({ step, status }) => ({ text: step, status: PLAN_STATUS[status] })) });
      case 'thread/tokenUsage/updated': {
        const { last, modelContextWindow: size } = params.tokenUsage || {};
        if (!Number.isFinite(last?.totalTokens)) return;
        usage = { type: 'usage', used: last.totalTokens, ...(Number.isFinite(size) && size > 0 && { size }) };
        return emit(usage);
      }
      case 'thread/settings/updated': {
        const { approvalPolicy, sandboxPolicy: sandbox, model: chosen = null, effort = null } = params.threadSettings || {};
        if (unsafe({ approvalPolicy, sandbox })) emit({ type: 'options', model: chosen, effort, mode: 'other' });
        return;
      }
      case 'error':
        return emit({ type: 'notice', level: params.willRetry ? 'info' : 'error', text: params.error?.message });
    }
  }

  // A program that never answers would hold every message for ever.
  const starting = setTimeout(() => end('Codex did not answer in time, so nothing was sent.'), START_LIMIT);
  starting.unref?.();
  connect();

  /** Images are checked here and read by Codex itself. */
  function send(text, images = []) {
    if (ended || disposed) return;
    queue.push({ text, images: checkImages(images), order: ++sent });
    setBusy(true);
    next();
    steer();
  }

  return {
    send,
    answer,
    refresh,
    compact() {
      if (ended || disposed) return;
      queue.push({ compact: true, order: ++sent });
      setBusy(true);
      next();
    },
    setOptions(given) {
      const checked = checkOptions(agent, isReview ? { ...given, mode: null } : given);
      if (ended || disposed) return false;
      if (localModels) localModel(checked.model);
      wanted = checked;
      if (threadId) showOptions();
      // Without knowing Codex's own effort, only a new start gets back to it.
      return !(!wanted.effort && changed.effort && !own.reasoningEffort);
    },
    stop() {
      if (ended || disposed) return;
      for (const id of [...asks.keys()]) answer(id, 'deny');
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
      clearTimeout(starting);
      return proc.stop(now);
    },
  };
}

module.exports = { startCodexSession };
