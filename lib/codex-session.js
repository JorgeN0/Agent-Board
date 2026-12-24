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

// Helpers are the other agents that Codex starts, each in a thread of its own.
const HELPER_PACE = 500; // Their list is shown at most this often.
const HELPER_STOP_LIMIT = 5000; // For them to stop, before the program is ended.
const MOST_HELPERS = 100;
const HELPER_END = { completed: 'done', interrupted: 'stopped', failed: 'failed' };
const AGENT_END = { completed: 'done', errored: 'failed', interrupted: 'stopped', shutdown: 'stopped' };
// The items whose title says what a helper does.
const HELPER_WORK = ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageView', 'imageGeneration'];
const FAST_TIER = 'priority';
const GOAL_STATUS = {
  active: 'active', paused: 'paused', blocked: 'blocked', usageLimited: 'limited', budgetLimited: 'limited', complete: 'done',
};
const GOAL_WAIT = 1500; // For Codex to begin on a new goal by itself.
const MAX_GOAL = 4000;
const SERVER_STATUS = {
  connected: 'ready', starting: 'starting', authenticationRequired: 'signIn', failed: 'failed',
  notStarted: 'off', cancelled: 'off', disabled: 'off',
};
const CAN = ['goal', 'review', 'tools'];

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
const idOf = (value) => (typeof value === 'string' && value && value.length <= 200 ? value : undefined);
/** `Helper "Robie"`, or `Helper 2` for one without a name. */
const whichHelper = ({ name, unnamed }) => (name === unnamed ? name : `Helper "${name}"`);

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
    ...fastOf(model),
  }));
}

/** The fast speed of a model, in the program's own words. */
function fastOf({ serviceTiers }) {
  const tier = list(serviceTiers).find((one) => one.id === FAST_TIER);
  if (!tier) return {};
  const said = string(tier.description).slice(0, 200).trim().replace(/\.$/, '');
  return { fast: { label: oneLine(string(tier.name)) || 'Fast', detail: `${said ? `${said}. ` : ''}Uses more of your plan.` } };
}

function goalOf(goal) {
  const status = GOAL_STATUS[goal?.status];
  if (!status || typeof goal.objective !== 'string') return undefined;
  const { timeUsedSeconds: seconds, tokensUsed: tokens } = goal;
  return {
    text: goal.objective.slice(0, MAX_GOAL), status,
    ...(Number.isFinite(seconds) && { seconds }), ...(Number.isFinite(tokens) && { tokens }),
  };
}

/** What `/review` looks at, as Codex wants it, or nothing if it cannot be asked for. */
function reviewTarget(target) {
  if (target === 'uncommitted') return { type: 'uncommittedChanges' };
  const branch = string(target?.branch);
  return branch && branch.length <= 200 && !branch.startsWith('-') ? { type: 'baseBranch', branch } : undefined;
}

/** Of a connected server only this is passed on: its settings can hold secrets. */
function serverOf(server) {
  const tools = server.tools && typeof server.tools === 'object' ? Object.keys(server.tools).length : 0;
  const status = SERVER_STATUS[server.runtimeStatus]
    || (server.authStatus === 'notLoggedIn' ? 'signIn' : tools ? 'ready' : 'off');
  return { name: oneLine(string(server.name)) || 'Unnamed', status, tools };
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
    case 'imageGeneration':
    case 'imageView': {
      // Never the picture itself, only where it is.
      const file = string(item.savedPath || item.path).slice(0, 1000);
      const title = item.type === 'imageView' ? 'Look at an image' : 'Make an image';
      return { kind: 'other', title, ...(file && { detail: placeOf(file, cwd).path }) };
    }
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
  // A model without a fast speed is no reason to refuse the rest, so `fast` is read here and left out later.
  const readOptions = (given) => ({
    ...checkOptions(agent, { ...given, fast: false, ...(isReview && { mode: null }) }),
    fast: given?.fast === true,
  });
  let wanted = readOptions(options);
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
  const helpers = new Map(); // By thread id, also those that have finished: a request may name them again.
  let helpersShown = '[]';
  let helpersShownAt = 0;
  let wasBehind = false; // Whether the list last shown had helpers at work without a turn.
  let helperTimer;
  let halting = false; // The user pressed Stop, and has asked for nothing since.
  let stopTimer;
  let sentMode; // The mode of the last turn that was given its permissions.
  let fastModels; // The models that have a fast speed, once Codex has listed them.
  let goalStatus;
  let goalWanted; // A goal that waits for the program to be ready.
  let goalWait; // A goal Codex was just given: {timer?}
  let turnsBegun = 0;
  const toolAsks = new Set(); // Waiting calls of tools().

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

  function clearTimers() {
    for (const timer of [starting, helperTimer, stopTimer, goalWait?.timer]) clearTimeout(timer);
    for (const ask of toolAsks) ask.reject(new Error('Codex has ended.'));
    toolAsks.clear();
  }

  function end(error, signIn) {
    if (ended) return;
    clearTimers();
    withdrawAll();
    if (helpersShown !== '[]') emit({ type: 'helpers', helpers: [] });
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
    if (goalWanted) startGoal();
    next();
    askAbout();
    for (const ask of toolAsks) listTools(ask);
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
      if (!found.models || !found.commands) return;
      const modes = isLocal ? MODES.filter(({ id }) => id !== 'auto') : MODES;
      emit({ type: 'about', ...found, modes, can: isLocal ? [] : CAN });
    };
    const listed = (models) => {
      fastModels = new Set(models.filter((one) => one.fast).map((one) => one.id));
      got('models', models);
      next(); // A turn with the fast speed waits for this list.
    };
    if (isLocal) got('models', localModels);
    else call('model/list', {}, (result) => listed(modelsOf(result?.data)), () => listed([]));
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
    // For this turn only, so that nothing has to be taken back.
    if (!isLocal && wanted.fast && fastModels?.has(chosen ?? own.model)) settings.serviceTierForTurn = FAST_TIER;
    if (!isReview && (wanted.mode !== 'ask' || changed.mode)) {
      Object.assign(settings, permissions(wanted.mode, own));
      changed.mode = true;
      sentMode = wanted.mode;
    }
    return settings;
  }

  /**
   * A review, and a turn Codex begins for a goal, cannot be given permissions: they get those of the
   * last turn. So they wait until a message has carried the chosen mode there.
   */
  function isModeBehind(what) {
    if (isReview || wanted.mode === sentMode || (wanted.mode === 'ask' && !changed.mode)) return false;
    emit({ type: 'notice', level: 'warning', text: `Send a message first, so that Codex takes on the chosen mode. Then ${what}.` });
    return true;
  }

  const inputOf = ({ text, images }) => [
    { type: 'text', text: !isReview && wanted.mode === 'plan' ? `${PLAN_ONLY}\n\n${text}` : text },
    ...images.map((image) => ({ type: 'localImage', path: image.path })),
  ];

  function next() {
    if (!threadId || turn || steering || isMakingRoom || !queue.length) return;
    if (isLocal && !roomy.has(localModel())) return makeRoom(localModel());
    if (!isLocal && wanted.fast && !fastModels && !queue[0].compact && !queue[0].review) return;
    const entry = queue.shift();
    if (entry.review && isModeBehind('ask for the review again')) return queue.length ? next() : settleBusy();
    const current = { compact: entry.compact, review: entry.review };
    turn = current;
    turnsBegun += 1;
    setBusy(true);
    newActivity();
    const failed = (error) => { if (turn === current) finish('failed', error?.message); };
    const started = (result) => identify(current, result?.turn?.id);
    if (entry.compact) call('thread/compact/start', { threadId }, () => {}, failed);
    else if (entry.review) call('review/start', { threadId, target: entry.review }, started, failed);
    else {
      call('turn/start', { threadId, input: inputOf(entry), ...turnSettings() },
        started, failed);
    }
  }

  /** Hands the waiting messages to the running turn. */
  function steer() {
    while (turn?.id && !turn.stopping && !turn.compact && !turn.review && queue.length && !queue[0].compact && !queue[0].review) {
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
    // Helpers may go on: their questions and items stay.
    withdraw((open) => !open.helper);
    forgetItems('');
    showHelpers(true); // Before the turn ends, so that the task is never idle while they work.
    emit({ type: 'turn', status, ...(error && { error }) });
    if (queue.length) next();
    else settleBusy();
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

  function ask(requestId, params, question, result, helper) {
    const respond = (choice, more) => proc.send({ id: requestId, result: result(choice, more) });
    if (turn?.stopping || halting) return respond('deny');
    const id = `${params.itemId}#${requestId}`;
    const choices = question.choices || CHOICES;
    asks.set(id, { requestId, respond, choices, questions: question.questions, helper });
    // Nobody may take it for a question of Codex itself.
    const title = helper && (question.kind === 'question'
      ? `${whichHelper(helper)} has a question` : `${whichHelper(helper)}: ${question.title}`);
    emit({ type: 'ask', id, ...question, ...(title && { title }), ...(string(params.reason) && { reason: params.reason }), choices });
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
    if (reason) send(open.helper ? `About what ${whichHelper(open.helper)} asked: ${reason}` : reason);
  }

  /** A turn, a helper or the program ended first: Codex still gets a "no", but the user did not say it. */
  function withdraw(which) {
    for (const [id, open] of asks) {
      if (!which(open)) continue;
      asks.delete(id);
      open.respond('deny');
      emit({ type: 'asked', id, choice: 'none' });
    }
  }

  const withdrawAll = () => withdraw(() => true);

  /** Codex no longer wants an answer. */
  function resolved(requestId) {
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

  const isOtherThread = (id) => Boolean(threadId && id && id !== threadId);
  const itemKey = (thread, id) => `${isOtherThread(thread) ? thread : ''}\n${id}`;

  function forgetItems(thread) {
    for (const key of items.keys()) if (key.startsWith(`${thread}\n`)) items.delete(key);
  }

  function helperOf(id) {
    let found = helpers.get(id);
    if (found) return found;
    if (helpers.size >= 5 * MOST_HELPERS) {
      const old = [...helpers.values()].find((one) => one.status !== 'running');
      if (old) helpers.delete(old.id);
    }
    const name = `Helper ${helpers.size + 1}`;
    found = { id, name, unnamed: name, tools: 0 };
    helpers.set(id, found);
    return found;
  }

  function nameByPath(helper, agentPath) {
    const last = oneLine(string(agentPath).split('/').filter(Boolean).at(-1) ?? '');
    if (last && helper.name === helper.unnamed) helper.name = last;
  }

  const anyHelper = (which) => [...helpers.values()].some(which);

  function snapshot() {
    const listed = [...helpers.values()].filter((one) => one.listed);
    listed.sort((a, b) => (b.status === 'running') - (a.status === 'running'));
    return listed.slice(0, MOST_HELPERS).map(({ id, name, status, detail, tokens, tools, began, finished }) => ({
      id, name, kind: 'agent', status,
      ...(detail && { detail }),
      ...(tokens !== undefined && { tokens }),
      ...(tools && { tools }),
      ...(began && { seconds: Math.round(((finished ?? Date.now()) - began) / 1000) }),
      ...(status === 'running' && !turn && { background: true }),
    }));
  }

  /** The whole list, not more often than the page needs. Work without a turn appears and ends at once. */
  function showHelpers(now) {
    const found = snapshot();
    const isBehind = found.some((one) => one.background);
    const wait = helpersShownAt + HELPER_PACE - Date.now();
    if (!now && isBehind === wasBehind && wait > 0) {
      helperTimer ??= setTimeout(() => showHelpers(true), wait);
      helperTimer.unref?.();
      return;
    }
    clearTimeout(helperTimer);
    helperTimer = undefined;
    const key = JSON.stringify(found.map(({ seconds, ...rest }) => rest));
    if (key === helpersShown) return;
    helpersShown = key;
    helpersShownAt = Date.now();
    wasBehind = isBehind;
    emit({ type: 'helpers', helpers: found });
  }

  /** A new turn: those that have finished leave the list. */
  function newActivity() {
    for (const helper of helpers.values()) if (helper.status !== 'running') helper.listed = false;
    showHelpers();
  }

  function running(helper) {
    if (helper.status !== 'running') {
      Object.assign(helper, { status: 'running', listed: true, stopping: false, began: Date.now(), finished: undefined });
    }
    if (halting) halt(helper);
    showHelpers();
  }

  function finished(helper, status, error) {
    if (helper.status === 'running') helper.finished = Date.now();
    helper.status = status;
    helper.turnId = undefined;
    if (string(error)) helper.detail = error.slice(0, 200);
    withdraw((open) => open.helper === helper);
    forgetItems(helper.id);
    if (!anyHelper((one) => one.stopping && one.status === 'running')) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
    showHelpers();
  }

  /** Interrupts a helper. If it cannot be, or does not stop, the program is ended. */
  function halt(helper) {
    helper.stopping = true;
    if (helper.turnId && helper.interrupted !== helper.turnId) {
      helper.interrupted = helper.turnId;
      // An error here means the turn had already ended; if not, the timer sees to it.
      call('turn/interrupt', { threadId: helper.id, turnId: helper.turnId }, () => {}, () => {});
    }
    stopTimer ??= setTimeout(() => {
      stopTimer = undefined;
      if (!anyHelper((one) => one.stopping && one.status === 'running')) return;
      emit({ type: 'notice', level: 'warning', text: 'A helper did not stop, so Codex was ended. Your next message starts it again.' });
      end();
    }, HELPER_STOP_LIMIT);
    stopTimer.unref?.();
  }

  /** What Codex says about its helpers in the items of a thread. Its own reports of a helper count for more. */
  function collab(item) {
    const isChild = (id) => idOf(id) && id !== threadId;
    const over = (helper, status) => { if (!helper.turnId && helper.status === 'running') finished(helper, status); };
    if (item.type === 'subAgentActivity') {
      if (!isChild(item.agentThreadId)) return;
      const helper = helperOf(item.agentThreadId);
      nameByPath(helper, item.agentPath);
      if (item.kind === 'started' && !helper.heard) running(helper);
      else if (item.kind === 'completed') over(helper, 'done');
      else if (item.kind === 'interrupted') over(helper, 'stopped');
      return showHelpers();
    }
    const states = item.agentsStates && typeof item.agentsStates === 'object' ? item.agentsStates : {};
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
    for (const id of [...new Set([...receivers, ...Object.keys(states)])].filter(isChild).slice(0, MOST_HELPERS)) {
      const helper = helperOf(id);
      const status = states[id]?.status;
      if ((status === 'running' || status === 'pendingInit') && !helper.heard) running(helper);
      else if (AGENT_END[status]) over(helper, AGENT_END[status]);
    }
  }

  function threadStarted(thread) {
    const spawned = thread?.parentThreadId || thread?.source?.subAgent;
    if (!spawned || !idOf(thread.id) || thread.id === threadId) return;
    const helper = helperOf(thread.id);
    const name = oneLine(string(thread.agentNickname) || string(thread.agentRole));
    if (name) helper.name = name;
    if (thread.status?.type === 'active') {
      helper.heard = true;
      running(helper);
    }
  }

  function helperItem(helper, item, completed) {
    if (!item || typeof item !== 'object') return;
    if (item.type === 'collabAgentToolCall' || item.type === 'subAgentActivity') collab(item);
    // What it writes is not an answer of Codex, so only what it does is shown, in its line.
    if (HELPER_WORK.includes(item.type)) {
      helper.detail = describeItem(cwd, item).title.slice(0, 200);
      if (completed) helper.tools += 1;
    }
    if (completed) return showHelpers();
    helper.heard = true;
    running(helper);
  }

  /** Everything that names another thread than this conversation's. */
  function fromHelper(id, method, params) {
    if (!idOf(id)) return;
    if (method === 'turn/started') {
      const helper = helperOf(id);
      Object.assign(helper, { heard: true, turnId: idOf(params.turn?.id) });
      return running(helper);
    }
    if (method === 'item/started') return helperItem(helperOf(id), params.item, false);
    if (method === 'item/completed') return helperItem(helperOf(id), params.item, true);
    if (method === 'thread/status/changed' && params.status?.type === 'active') {
      const helper = helperOf(id);
      helper.heard = true;
      return running(helper);
    }
    const helper = helpers.get(id);
    if (!helper) return;
    const isRunning = helper.status === 'running';
    switch (method) {
      case 'turn/completed':
        helper.heard = true;
        return finished(helper, HELPER_END[params.turn?.status] || 'failed', params.turn?.error?.message);
      case 'thread/status/changed': {
        helper.heard = true;
        const status = { idle: 'done', systemError: 'failed', notLoaded: 'stopped' }[params.status?.type];
        if (isRunning && status) finished(helper, status);
        return;
      }
      case 'thread/closed':
        if (isRunning) finished(helper, 'stopped');
        return;
      case 'thread/tokenUsage/updated':
        if (!Number.isFinite(params.tokenUsage?.total?.totalTokens)) return;
        helper.tokens = params.tokenUsage.total.totalTokens;
        return showHelpers();
      case 'item/fileChange/patchUpdated':
        helper.detail = describeChanges(cwd, params.changes).title.slice(0, 200);
        return showHelpers();
      case 'error':
        if (params.willRetry) return;
        helper.detail = string(params.error?.message).slice(0, 200);
        return showHelpers();
    }
  }

  const APPROVALS = [
    'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
    'item/tool/requestUserInput', 'item/permissions/requestApproval',
  ];

  /** A helper that asks something is at work. */
  function asking(params) {
    if (!isOtherThread(params.threadId)) return undefined;
    // Also an id that makes no sense is not Codex itself.
    const helper = helperOf(String(params.threadId).slice(0, 200));
    helper.turnId ||= idOf(params.turnId);
    helper.heard = true;
    running(helper);
    return helper;
  }

  function serve(id, method, params) {
    const item = items.get(itemKey(params.threadId, params.itemId));
    const helper = APPROVALS.includes(method) ? asking(params) : undefined;
    if (method === 'item/commandExecution/requestApproval') {
      const command = params.command || item?.command || '';
      const host = params.networkApprovalContext?.host;
      if (!command && !host) return refuse(id);
      const run = params.kind === 'writeStdin' ? `Terminal input: ${command}` : `Run ${innerCommand(command).trim()}`;
      const title = host ? `Allow network access to ${host}` : run;
      const detail = [command, params.cwd && `In: ${params.cwd}`].filter(Boolean).join('\n');
      ask(id, params, { kind: 'command', title: oneLine(title), detail }, decision, helper);
    } else if (method === 'item/fileChange/requestApproval') {
      if (!item?.changes?.length) return refuse(id);
      ask(id, params, {
        kind: 'edit',
        ...describeChanges(cwd, item.changes),
        ...(params.grantRoot && { detail: `Also asks to write anywhere under ${params.grantRoot} for this conversation.` }),
      }, decision, helper);
    } else if (method === 'item/tool/requestUserInput') {
      askUser(id, params, helper);
    } else if (method === 'item/permissions/requestApproval') {
      const { network, fileSystem } = params.permissions || {};
      const granted = { ...(network && { network }), ...(fileSystem && { fileSystem }) };
      const question = { kind: 'other', title: 'Allow more access', detail: describePermissions(params.permissions, params.cwd) };
      ask(id, params, question, (choice) => (choice === 'deny'
        ? { permissions: {} }
        : { permissions: granted, scope: choice === 'allow' ? 'turn' : 'session' }), helper);
    } else {
      proc.send({ id, error: { code: -32601, message: 'Not supported' } });
    }
  }

  function askUser(requestId, params, helper) {
    const questions = questionsOf(params.questions);
    if (!questions) {
      const message = 'Agent Board cannot show this question. It never handles passwords or other secrets.';
      proc.send({ id: requestId, error: { code: -32602, message } });
      const from = helper ? whichHelper(helper) : 'Codex';
      emit({ type: 'notice', level: 'warning', text: `A question from ${from} was refused. ${message}` });
      return;
    }
    ask(requestId, params, { kind: 'question', title: 'Codex has a question', questions, choices: QUESTION_CHOICES }, (choice, more) => {
      if (choice === 'deny') return { answers: {} };
      const chosen = chosenOf(questions, more?.answers);
      return { answers: Object.fromEntries(questions.map((q) => [q.id, { answers: chosen[q.id] }])) };
    }, helper);
  }

  function showItem(item, completed) {
    if (!item) return;
    const { id, type } = item;
    if (type === 'userMessage') return;
    if (type === 'collabAgentToolCall' || type === 'subAgentActivity') {
      collab(item);
      // The card of helpers says the rest. The conversation keeps what each was asked to do.
      if (item.tool !== 'spawnAgent') return;
      const status = ITEM_STATUS[item.status] || (completed ? 'done' : 'running');
      return emit({ type: 'tool', id, kind: 'other', title: 'Start a helper', detail: cut(string(item.prompt)), status });
    }
    if (type === 'exitedReviewMode') {
      if (completed && string(item.review)) emit({ type: 'text', id, text: cut(item.review) });
      return;
    }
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
    if (method === 'serverRequest/resolved') return resolved(params.requestId);
    if (method === 'thread/started') return threadStarted(params.thread);
    if (method === 'account/rateLimits/updated') {
      if (isLocal) return;
      showLimits(params.rateLimits);
      return warnAboutLimits(params.rateLimits || {});
    }
    if (['commandExecution', 'fileChange'].includes(params.item?.type)) items.set(itemKey(params.threadId, params.item.id), params.item);
    // Stored for helpers too: their approvals name only the item.
    if (method === 'item/fileChange/patchUpdated') {
      const patched = { id: params.itemId, type: 'fileChange', status: 'inProgress', changes: params.changes };
      items.set(itemKey(params.threadId, params.itemId), patched);
    }
    // Helpers that Codex starts have their own threads; their turns are not this conversation's.
    if (params.threadId && params.threadId !== threadId) {
      // Before the conversation has an id, nothing can be told apart, and nothing has begun.
      return threadId && fromHelper(params.threadId, method, params);
    }
    const { itemId: id, delta } = params;
    switch (method) {
      case 'turn/started':
        turnsBegun += 1;
        if (!turn) {
          turn = { stopping: halting }; // Codex began it by itself; after Stop it may not.
          newActivity();
        }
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
      case 'thread/goal/updated':
        return showGoal(params.goal);
      case 'thread/goal/cleared':
        goalStatus = undefined;
        return emit({ type: 'goal', goal: null });
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        return emit({ type: 'thinking', id, delta });
      case 'item/commandExecution/outputDelta':
        return emit({ type: 'output', id, delta: cut(delta) });
      case 'item/fileChange/patchUpdated':
        return showItem(items.get(itemKey(threadId, id)), false);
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

  function showGoal(given) {
    const goal = goalOf(given);
    if (!goal) return;
    goalStatus = goal.status;
    emit({ type: 'goal', goal });
  }

  const settleBusy = () => { if (!turn && !queue.length && !steering && !goalWait && !goalWanted) setBusy(false); };

  function dropGoalWait() {
    clearTimeout(goalWait?.timer);
    goalWait = undefined;
    goalWanted = undefined;
  }

  /** Codex may begin on a goal by itself. If it does not, the goal is sent as a message. */
  function startGoal() {
    const text = goalWanted;
    goalWanted = undefined;
    if (isModeBehind('set the goal again')) return settleBusy();
    const wait = {};
    goalWait = wait;
    goalStatus = 'active';
    const before = turnsBegun;
    const isIdle = () => turnsBegun === before && !turn && !queue.length;
    const over = () => {
      goalWait = undefined;
      settleBusy();
    };
    call('thread/goal/set', { threadId, objective: text, status: 'active', origin: 'user' }, (result) => {
      if (goalWait !== wait) return;
      showGoal(result?.goal);
      if (!isIdle()) return over();
      wait.timer = setTimeout(() => {
        goalWait = undefined;
        if (isIdle()) send(text);
        else settleBusy();
      }, GOAL_WAIT);
    }, (error) => {
      if (goalWait !== wait) return;
      goalStatus = undefined;
      emit({ type: 'notice', level: 'error', text: `Codex could not set the goal: ${error?.message}` });
      over();
    });
  }

  function setGoal(given) {
    if (ended || disposed) return;
    const text = string(given).trim();
    const refused = (isLocal && 'A model on this computer cannot have a goal.')
      || (isReview && 'A review cannot have a goal.')
      || (text.length > MAX_GOAL && `A goal can have at most ${MAX_GOAL} characters.`);
    if (refused) return emit({ type: 'notice', level: 'warning', text: refused });
    if (!text) return;
    dropGoalWait();
    halting = false;
    goalWanted = text;
    setBusy(true);
    if (threadId) startGoal();
  }

  const changeGoal = (method, more, done) => call(method, { threadId, ...more }, done,
    (error) => emit({ type: 'notice', level: 'error', text: `Codex could not change the goal: ${error?.message}` }));

  function clearGoal() {
    if (ended || disposed) return;
    dropGoalWait();
    if (threadId) {
      changeGoal('thread/goal/clear', {}, () => {
        goalStatus = undefined;
        emit({ type: 'goal', goal: null });
      });
    }
    settleBusy();
  }

  function review(target) {
    if (ended || disposed || isLocal) return;
    const checked = reviewTarget(target);
    if (!checked) return emit({ type: 'notice', level: 'warning', text: 'Codex cannot review that.' });
    halting = false;
    queue.push({ review: checked, order: ++sent });
    setBusy(true);
    next();
  }

  function listTools(ask) {
    const found = [];
    const page = (cursor, pages) => {
      const params = { threadId, detail: 'toolsAndAuthOnly', ...(cursor && { cursor }) };
      call('mcpServerStatus/list', params, (result) => {
        found.push(...list(result?.data).slice(0, MOST_HELPERS).map(serverOf));
        const more = string(result?.nextCursor);
        if (more && pages < 20) return page(more, pages + 1);
        toolAsks.delete(ask);
        ask.resolve(found);
      }, () => {
        toolAsks.delete(ask);
        ask.reject(new Error('Codex could not list the connected tools.'));
      });
    };
    page(undefined, 1);
  }

  function tools() {
    if (ended || disposed) return Promise.reject(new Error('Codex has ended.'));
    if (isLocal) return Promise.reject(new Error('A model on this computer has no connected tools.'));
    return new Promise((resolve, reject) => {
      const ask = { resolve, reject };
      toolAsks.add(ask);
      if (threadId) listTools(ask);
    });
  }

  // A program that never answers would hold every message for ever.
  const starting = setTimeout(() => end('Codex did not answer in time, so nothing was sent.'), START_LIMIT);
  starting.unref?.();
  connect();

  /** Images are checked here and read by Codex itself. */
  function send(text, images = []) {
    if (ended || disposed) return;
    queue.push({ text, images: checkImages(images), order: ++sent });
    halting = false;
    setBusy(true);
    next();
    steer();
  }

  return {
    send,
    answer,
    refresh,
    setGoal,
    clearGoal,
    review,
    tools,
    compact() {
      if (ended || disposed) return;
      halting = false;
      queue.push({ compact: true, order: ++sent });
      setBusy(true);
      next();
    },
    setOptions(given) {
      const checked = readOptions(given);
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
      halting = true;
      // Paused before the turn is interrupted, or Codex would go on with the goal.
      if (goalStatus === 'active' && threadId) {
        changeGoal('thread/goal/set', { status: 'paused', origin: 'user' }, (result) => showGoal(result?.goal));
      }
      const wasWaiting = goalWait || goalWanted;
      dropGoalWait();
      if (wasWaiting) settleBusy();
      for (const helper of helpers.values()) if (helper.status === 'running') halt(helper);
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
      clearTimers();
      return proc.stop(now);
    },
  };
}

module.exports = { startCodexSession };
