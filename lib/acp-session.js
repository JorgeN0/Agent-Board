'use strict';

// Talks to any program that speaks the Agent Client Protocol, version 1, and turns what it says into
// the chat panel's events. See docs/chat-panel.md and https://agentclientprotocol.com.
// This is the only file that knows the protocol. What a program does differently is in AGENTS.

const fs = require('node:fs');
const { AGENTS, placeOf, OUTSIDE, checkOptions, checkImages } = require('./agents');
const { startJsonProcess } = require('./json-process');
const { lineDiff } = require('./line-diff');
const { version } = require('../package.json');

const PROTOCOL = 1;
const MAX_OUTPUT = 20000;
const MAX_DETAIL = 200; // Of a command's description: some are pages long.
const NEEDS_LOGIN = -32000;
const NOT_SUPPORTED = { code: -32601, message: 'Not supported' };

// This client offers no files and no terminals, so the program has to use, and ask about, its own.
const HELLO = {
  protocolVersion: PROTOCOL,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false } },
  clientInfo: { name: 'agent_board', title: 'Agent Board', version },
};

// The names programs give to the modes that Agent Board knows. One that is not here is never used:
// it may skip every question.
const MODE_NAMES = {
  ask: ['default', 'ask', 'manual'],
  plan: ['plan'],
  edits: ['acceptedits', 'autoedit'],
  auto: ['auto'],
};
const START_LIMIT = 60_000; // A program that never gets ready would hold every message for ever.
const MAX_LOOSENED = 3; // Times that a program may leave the user's mode before it is ended.
const FREEDOM = { plan: 0, ask: 1, edits: 2, auto: 3 };

// Without a prototype: the program picks the names that are looked up here.
const STATUS = { __proto__: null, pending: 'running', in_progress: 'running', completed: 'done', failed: 'failed' };
const STEP = { __proto__: null, pending: 'pending', in_progress: 'active', completed: 'done' };
const KIND = { __proto__: null, edit: 'edit', delete: 'edit', move: 'edit', execute: 'command' };
const VERB = {
  read: 'Read', edit: 'Edit', delete: 'Delete', move: 'Move', search: 'Search', fetch: 'Fetch', switch_mode: 'Change the mode',
};
const QUESTION_CHOICES = [{ id: 'submit', label: 'Submit' }, { id: 'deny', label: 'Skip' }];

const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const string = (value) => (typeof value === 'string' ? value : '');
const cut = (text) => String(text).slice(-MAX_OUTPUT);
const oneLine = (text) => String(text).trim().split('\n')[0].slice(0, 80);
const plain = (id) => string(id).toLowerCase().replace(/^.*#/, '').replace(/[^a-z]/g, '');

/** Signing in with an account. Never a way that takes a key, or that bills a project. */
const isAccount = ({ type, id, name, description }) => (type === undefined || type === 'agent') && typeof id === 'string'
  && !/key|token|credential|vertex|platform|gateway|billing/i.test(`${id} ${string(name)} ${string(description)}`);

function signInWays(agent, methods) {
  const { login, label } = AGENTS[agent];
  if (login) return [{ id: 'account', label: `Sign in to ${label}` }];
  return list(methods).filter(isAccount).map(({ id, name }) => ({ id, label: string(name) || 'Sign in' }));
}

/** The agent's mode for one of ours, or ours for one of the agent's. */
function modesOf(agent, available) {
  const own = AGENTS[agent].modes; // Then its other names mean something else.
  const found = {};
  for (const [mode, names] of Object.entries(MODE_NAMES)) {
    const match = list(available).find(({ id }) => (own ? [own[mode]] : names).includes(plain(id)));
    if (match) found[mode] = match;
  }
  return found;
}

const optionsOf = (config) => list(config?.options).flatMap((one) => (Array.isArray(one.options) ? list(one.options) : [one]))
  .filter((one) => typeof one.value === 'string');

/** The text of a message's part. What is not text is only named. */
function textOf(content) {
  if (content?.type === 'text') return string(content.text);
  if (content?.type === 'resource_link') return `[${string(content.name) || string(content.uri)}]`;
  if (content?.type === 'resource') return string(content.resource?.text);
  return content?.type ? `[${content.type}]` : '';
}

const outputOf = (tool) => list(tool.content).filter((one) => one.type === 'content').map((one) => textOf(one.content)).join('\n').trim();

function commandOf({ rawInput }) {
  const given = rawInput?.command ?? rawInput?.cmd;
  if (Array.isArray(given)) return given.map((one) => (typeof one === 'string' ? one : JSON.stringify(one))).join(' ');
  return string(given).trim();
}

/** Everything else the program was given, so that nothing it asks for stays hidden. */
function restOf(rawInput, shown) {
  if (rawInput === undefined || rawInput === null) return '';
  if (typeof rawInput !== 'object' || Array.isArray(rawInput)) return JSON.stringify(rawInput, null, 2);
  const rest = Object.fromEntries(Object.entries(rawInput).filter(([name]) => !shown.includes(name)));
  return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : '';
}

// What an input of an edit may be called to count as part of the change: only these words, so that
// `edit_command`, `delete_path` or `profile` do not. Letters only, in small.
const OF_A_CHANGE = /^(?:codecontent|absolute|target|file|path|old|new|original|updated|replacement|contents?|text|string|str|edits?|diff|patch)+$/;

/** The names of an edit's input that its shown change already says. All others may be more than an edit. */
function saidByChange({ content, rawInput }) {
  // Only the diffs that the question shows.
  const diffs = list(content).filter((one) => one.type === 'diff' && typeof one.path === 'string');
  const texts = diffs.flatMap((one) => [string(one.oldText), string(one.newText)]);
  const isSaid = (name, value) => {
    const word = name.toLowerCase().replace(/[^a-z]/g, '');
    if (!OF_A_CHANGE.test(word)) return false;
    if (value && typeof value === 'object') return Object.entries(value).every(([key, one]) => isSaid(Array.isArray(value) ? name : key, one));
    if (typeof value !== 'string') return false;
    // A file has to be one of those shown; a part of its name would be another one.
    if (/path|file/.test(word) && !/content|text|str|diff|patch/.test(word)) return diffs.some((one) => one.path === value);
    return texts.some((text) => text.includes(value));
  };
  return Object.entries(rawInput || {}).filter(([name, value]) => isSaid(name, value)).map(([name]) => name);
}

/** The fields of a `tool` event, and most of those of an `ask`. */
function describeTool(cwd, tool) {
  let outside = false;
  const place = (file) => {
    const found = placeOf(file, cwd);
    outside ||= found.outside;
    return found.path;
  };
  const kind = KIND[string(tool.kind)] || 'other';
  const files = list(tool.content).filter((one) => one.type === 'diff' && typeof one.path === 'string').map((one) => ({
    path: place(one.path), diff: lineDiff(string(one.oldText), string(one.newText)) || '',
  }));
  const places = list(tool.locations).filter((one) => typeof one.path === 'string').map((one) => place(one.path));
  const command = kind === 'command' ? commandOf(tool) : '';
  const said = oneLine(string(tool.title));
  const named = [...new Set([...files.map((one) => one.path), ...places])];
  let title = said || oneLine(string(tool.name)) || 'Use a tool';
  if (command) title = `Run ${oneLine(command)}`;
  else if (kind === 'edit' && named.length === 1) title = `${VERB[string(tool.kind)]} ${named[0]}`;
  else if (kind === 'edit' && named.length) title = `Change ${named.length} files`;
  const where = string(tool.rawInput?.cwd) || string(tool.rawInput?.directory) || string(tool.rawInput?.dir_path);
  if (command && where) place(where);
  return {
    kind,
    title,
    ...(command && { detail: [command, where && `In: ${where}`].filter(Boolean).join('\n') }),
    ...(files.length && { files }),
    ...(outside && { notes: [OUTSIDE] }),
    said,
    named,
  };
}

const forPage = ({ said, named, ...shown }) => shown;

/** Starts the program, asks for one thing, and ends it. Its output is not kept: it may be about a login. */
function signIn({ program, args, env, cwd, method }) {
  let proc;
  const done = new Promise((resolve, reject) => {
    proc = startJsonProcess({
      program, args, cwd, env,
      onMessage({ id, error, method: asked }) {
        if (asked !== undefined) {
          if (id !== undefined) proc.send({ jsonrpc: '2.0', id, error: NOT_SUPPORTED });
        } else if (error) reject(new Error(string(error.message) || 'It was refused.'));
        else if (id === 1) proc.send({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: method } });
        else if (id === 2) resolve();
      },
      onExit: () => reject(new Error('The program ended before you were signed in.')),
    });
    proc.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: HELLO });
  }).finally(() => proc.stop());
  return { done, cancel: () => proc.stop(true) };
}

function startAcpSession({ agent, program, args, env, cwd, isReview, resume, fork, options, onEvent }) {
  const { label, tool: toolName, accountMethod, plan: planOf } = AGENTS[agent];
  if (isReview) throw new Error(`${label} cannot be held to reading only, so it cannot review.`);
  if (fork) throw new Error(`${label} cannot go on in a copy of a conversation.`);
  let wanted = checkOptions(agent, options);
  const calls = new Map(); // Our requests that wait for a reply.
  const asks = new Map(); // Questions for the user that are still open.
  const tools = new Map(); // What is known of each tool: an update only brings what changed.
  const queue = []; // Messages that wait for a turn of their own.
  let ways = []; // How the user can sign in.
  let canSee = false; // Whether images may be sent.
  let config = []; // The program's own settings for this conversation: model, effort, mode.
  let modes = {}; // Our modes that this program has.
  let modeNow; // What the program calls its mode.
  let own = {}; // The model and effort it started with.
  let plan; // The name of the user's plan, if the program says it.
  let commands = [];
  let part; // The message or thought that is being written: { type, id, given }
  let parts = 0;
  let usage;
  let lastCall = 0;
  let sessionId;
  let isReady = false; // Its mode is right, so messages may go.
  let turn; // The turn under way: { stopping? }
  let busy = false;
  let applying; // While settings are being changed: what to do when they are.
  let again = false; // Something was chosen meanwhile.
  let costTold = false;
  let loosened = 0; // Times that the program went to a mode that asks less.
  let ended = false;
  let disposed = false;

  const emit = (event) => { if (!disposed && !ended) onEvent(event); };
  const setBusy = (value) => {
    if (busy === value) return;
    busy = value;
    emit({ type: 'busy', busy });
  };

  const proc = startJsonProcess({
    program, args, cwd, env,
    onMessage: receive,
    onExit: ({ code, error }) => end(error || (code === 0 ? undefined : `${toolName} ended unexpectedly (code ${code}).`)),
  });

  const respond = (id, result) => proc.send({ jsonrpc: '2.0', id, result });

  function call(method, params, done, failed) {
    lastCall += 1;
    calls.set(lastCall, { done, failed });
    proc.send({ jsonrpc: '2.0', id: lastCall, method, params });
  }

  function end(error, signInWith) {
    if (ended) return;
    clearTimeout(starting);
    withdrawAll();
    setBusy(false);
    emit({ type: 'end', ...(error && { error }), ...(signInWith?.length && { signIn: signInWith }) });
    ended = true;
    proc.stop();
  }

  const giveUp = (what) => (error) => (error?.code === NEEDS_LOGIN
    ? end(`${toolName} is not signed in, so nothing was sent.`, ways)
    : end(`${what}: ${string(error?.message) || 'no reason was given'}`));

  // ---------------------------------------------------------------- Starting

  function connect() {
    call('initialize', HELLO, (result) => {
      if (result?.protocolVersion !== PROTOCOL) return end(`Agent Board does not know the way this version of ${toolName} talks.`);
      ways = signInWays(agent, result.authMethods);
      const can = result.agentCapabilities || {};
      canSee = can.promptCapabilities?.image === true;
      const start = () => open(can);
      if (!accountMethod) return start();
      // This program has to be told to use the account, and not a key it finds.
      if (!list(result.authMethods).some(({ id }) => id === accountMethod)) return end(`${toolName} is not signed in, so nothing was sent.`, ways);
      call('authenticate', { methodId: accountMethod }, start, () => end(`${toolName} is not signed in, so nothing was sent.`, ways));
    }, giveUp(`${toolName} could not start`));
  }

  function open(can) {
    const where = { cwd, mcpServers: [] };
    const failed = giveUp(`${toolName} could not ${resume ? 'continue the earlier' : 'start a'} conversation`);
    if (!resume) return call('session/new', where, (result) => opened(result?.sessionId, result), failed);
    const method = can.sessionCapabilities?.resume ? 'session/resume' : can.loadSession === true && 'session/load';
    if (!method) return end(`${toolName} cannot continue an earlier conversation. Start a new one.`);
    // What `load` replays is already on the page: updates only count once `sessionId` is set.
    call(method, { ...where, sessionId: resume }, (result) => opened(resume, result), failed);
  }

  function opened(id, result) {
    if (typeof id !== 'string') return end(`${toolName} could not start a conversation.`);
    plan = planOf && string(planOf(result));
    if (planOf && !plan) return end(`${toolName} did not say that it uses your plan, so nothing was sent.`, ways);
    sessionId = id;
    learnConfig(result?.configOptions);
    if (!setting('mode')) learnModes(result?.modes?.availableModes, result?.modes?.currentModeId);
    own = { model: setting('model')?.currentValue, effort: setting('thought_level')?.currentValue };
    if (setting('mode') || list(result?.modes?.availableModes).length) {
      if (!modes.ask) return end(`Agent Board does not know which mode of ${toolName} asks before it does something, so nothing was sent.`);
    } else {
      emit({ type: 'notice', level: 'warning', text: `${toolName} does not say which mode it is in. Its own settings decide when it asks you.` });
    }
    if (wanted.mode !== 'ask' && !modes[wanted.mode]) refuseChoice('mode', 'ask');
    if (wanted.model && !offers('model', wanted.model)) refuseChoice('model', null);
    if (wanted.effort && !offers('thought_level', wanted.effort)) refuseChoice('effort', null);
    const failed = (error) => end(`${toolName} could not be put in the mode that was chosen, so nothing was sent: ${string(error?.message)}`);
    const ready = () => {
      isReady = true;
      clearTimeout(starting);
      emit({ type: 'session', id: sessionId, model: setting('model')?.currentValue || label });
      showOptions();
      showAbout();
      next();
    };
    apply(ready, failed);
  }

  // ---------------------------------------------------------------- Model, effort and mode

  const setting = (category) => config.find((one) => one.category === category && one.type === 'select');
  const offers = (category, value) => optionsOf(setting(category)).some((one) => one.value === value);
  const ourMode = (id) => Object.keys(modes).find((mode) => modes[mode].id === id);

  function learnModes(available, current) {
    modes = modesOf(agent, available);
    modeNow = current;
  }

  function learnConfig(given) {
    if (!Array.isArray(given)) return;
    config = list(given);
    const mode = setting('mode');
    if (mode) learnModes(optionsOf(mode).map(({ value, name }) => ({ id: value, name })), mode.currentValue);
  }

  function refuseChoice(name, instead) {
    emit({ type: 'notice', level: 'warning', text: `${label} does not offer the ${name} "${wanted[name]}" here.` });
    wanted = { ...wanted, [name]: instead };
    emit({ type: 'options', model: null, effort: null, mode: wanted.mode, revert: { [name]: instead } });
  }

  /**
   * Changes what is not yet as the user wants it, one after the other. One run at a time: what is chosen
   * while the program has not answered would be compared with what it no longer has.
   */
  function apply(done, failed) {
    if (applying) {
      applying.push(done);
      again = true;
      return;
    }
    applying = [done];
    const change = (category, value, then) => {
      const now = setting(category);
      if (!now || !value || now.currentValue === value) return then();
      call('session/set_config_option', { sessionId, configId: now.id, value }, (result) => {
        learnConfig(result?.configOptions);
        then();
      }, failed);
    };
    const setMode = (then) => {
      const mode = modes[wanted.mode];
      if (!mode || modeNow === mode.id) return then();
      if (setting('mode')) return change('mode', mode.id, then);
      call('session/set_mode', { sessionId, modeId: mode.id }, () => {
        modeNow = mode.id;
        then();
      }, failed);
    };
    let tries = 0;
    const pass = () => {
      again = false;
      setMode(() => change('model', wanted.model ?? own.model, () => change('thought_level', wanted.effort ?? own.effort, () => {
        if (again) return pass();
        // It may have said yes without doing it, or have changed back meanwhile. It gets one more try.
        const mode = modes[wanted.mode];
        if (mode && modeNow !== mode.id) {
          tries += 1;
          return tries > 1 ? failed({ message: 'it is still in another one.' }) : pass();
        }
        const waiting = applying;
        applying = undefined;
        waiting.forEach((one) => one());
        next();
      })));
    };
    pass();
  }

  function showOptions() {
    const mode = list(Object.values(modes)).length ? ourMode(modeNow) || 'other' : 'other';
    emit({
      type: 'options', mode,
      model: setting('model')?.currentValue ?? null, effort: setting('thought_level')?.currentValue ?? null,
    });
  }

  function showAbout() {
    const efforts = optionsOf(setting('thought_level')).map((one) => one.value);
    emit({
      type: 'about',
      models: optionsOf(setting('model')).map(({ value, name, description }) => ({
        id: value, label: string(name) || value, detail: string(description), efforts, images: canSee,
        ...(own.effort && { defaultEffort: own.effort }),
      })),
      modes: Object.keys(modes).map((id) => ({ id })),
      commands,
      ...(!canSee && { images: false }), // Also said without a list of models.
      ...(plan && { plan }),
    });
  }

  /** The program changed its mode. Only the user may give it more freedom. */
  function modeChanged() {
    const now = ourMode(modeNow);
    const isLooser = now === undefined || FREEDOM[now] > Math.max(FREEDOM[wanted.mode], FREEDOM.ask);
    if (isLooser && (now !== undefined || Object.keys(modes).length)) {
      if (!isReady) return; // Put right before anything is sent.
      loosened += 1;
      if (!modes[wanted.mode] || loosened > MAX_LOOSENED) return end(`${toolName} left the mode that you chose, so it was ended.`);
      if (loosened === 1) emit({ type: 'notice', level: 'warning', text: `${label} tried to change to a mode that asks you less. It was put back.` });
      return apply(showOptions, (error) => end(`${toolName} left the mode that you chose: ${string(error?.message)}`));
    }
    // From a plan to work, for example, which the user has just agreed to.
    if (now) wanted = { ...wanted, mode: now };
    if (isReady) showOptions();
  }

  // ---------------------------------------------------------------- Turns

  function promptOf({ text, images }) {
    return [
      { type: 'text', text },
      ...images.map(({ path, mime }) => ({ type: 'image', mimeType: mime, data: fs.readFileSync(path).toString('base64') })),
    ];
  }

  function next() {
    if (!isReady || applying || turn || !queue.length) return;
    const current = {};
    turn = current;
    part = undefined;
    setBusy(true);
    const over = (...how) => { if (turn === current) finish(...how); };
    let prompt;
    try {
      const message = queue.shift();
      current.compact = message.compact;
      // It may have been written before the program said that it cannot.
      if (message.images.length && !canSee) return over('failed', `${label} cannot look at images.`);
      prompt = promptOf(message);
    } catch (error) {
      return over('failed', `An image could not be read: ${error.message}`);
    }
    call('session/prompt', { sessionId, prompt }, (result) => {
      const problem = {
        __proto__: null,
        max_tokens: `${label} reached the most it can write in one turn. Say "go on" to continue.`,
        max_turn_requests: `${label} reached the most it can do in one turn. Say "go on" to continue.`,
        refusal: `${label} did not want to answer this.`,
      }[result?.stopReason];
      if (result?.stopReason === 'cancelled' || current.stopping) over('stopped');
      else over(problem ? 'failed' : 'done', problem);
    }, (error) => {
      if (error?.code === NEEDS_LOGIN) return giveUp('')(error);
      over(current.stopping ? 'stopped' : 'failed', current.stopping ? undefined : string(error?.message) || 'The program gave no reason.');
    });
  }

  function finish(status, error) {
    if (turn?.compact && status === 'done') emit({ type: 'compact', status }); // The protocol has no word for it.
    turn = undefined;
    part = undefined;
    withdrawAll();
    tools.clear();
    emit({ type: 'turn', status, ...(error && { error }) });
    if (queue.length) next();
    else setBusy(false);
  }

  // ---------------------------------------------------------------- What the program says

  function receive(message) {
    const { id, method } = message;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    if (ended || disposed) return;
    if (method === undefined) return reply(message);
    if (method === '$/cancel_request') return withdraw(params.requestId);
    if (id === undefined) return method === 'session/update' && params.sessionId === sessionId ? update(params.update || {}) : undefined;
    if (method === 'session/request_permission' && params.sessionId === sessionId) return ask(id, params);
    proc.send({ jsonrpc: '2.0', id, error: NOT_SUPPORTED });
  }

  function reply({ id, result, error }) {
    const waiting = calls.get(id);
    if (!waiting) return;
    calls.delete(id);
    if (error) waiting.failed(error);
    else waiting.done(result);
  }

  function write(type, { content, messageId }) {
    const delta = textOf(content);
    if (!delta) return;
    const given = string(messageId);
    if (part?.type !== type || part.given !== given) {
      parts += 1;
      part = { type, given, id: `${sessionId}-${Date.now()}-${parts}` };
    }
    emit({ type, id: part.id, delta });
  }

  function know(given) {
    const known = tools.get(given.toolCallId) || {};
    const told = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== null && value !== undefined));
    const tool = { ...known, ...told };
    tools.set(given.toolCallId, tool);
    return tool;
  }

  function update(given) {
    switch (given.sessionUpdate) {
      case 'agent_message_chunk':
        return write('text', given);
      case 'agent_thought_chunk':
        return write('thinking', given);
      case 'tool_call':
      case 'tool_call_update': {
        if (typeof given.toolCallId !== 'string') return;
        part = undefined; // What is said after a tool is a new message.
        const tool = know(given);
        const output = outputOf(tool);
        const shown = forPage(describeTool(cwd, tool));
        return emit({ type: 'tool', id: tool.toolCallId, ...shown, ...(output && { output: cut(output) }), status: STATUS[string(tool.status)] || 'running' });
      }
      case 'plan':
        return emit({ type: 'plan', steps: list(given.entries).map(({ content, status }) => ({ text: string(content), status: STEP[string(status)] || 'pending' })) });
      case 'available_commands_update':
        commands = list(given.availableCommands).filter(({ name }) => typeof name === 'string').map(({ name, description, input }) => ({
          name: `/${name}`, detail: string(description).slice(0, MAX_DETAIL), hint: string(input?.hint),
        }));
        return isReady ? showAbout() : undefined;
      case 'current_mode_update':
        if (given.currentModeId === modeNow) return;
        modeNow = given.currentModeId;
        // Or putting it back would seem to have nothing to do.
        if (setting('mode')) setting('mode').currentValue = modeNow;
        return modeChanged();
      case 'config_option_update': {
        const before = modeNow;
        learnConfig(given.configOptions);
        if (modeNow !== before) return modeChanged();
        return isReady ? showOptions() : undefined;
      }
      case 'usage_update':
        return showUsage(given);
    }
  }

  function showUsage({ used, size, cost }) {
    if (!Number.isFinite(used)) return;
    usage = { type: 'usage', used, ...(Number.isFinite(size) && size > 0 && { size }) };
    emit(usage);
    if (costTold || !(Number.isFinite(cost?.amount) && cost.amount > 0)) return;
    costTold = true;
    const amount = `${cost.amount.toFixed(2)} ${oneLine(string(cost.currency))}`.trim();
    emit({ type: 'notice', level: 'warning', text: `${toolName} says that this conversation has cost ${amount} so far. Look at your account there if you did not expect that.` });
  }

  // ---------------------------------------------------------------- Questions

  /** What the user has to know before saying yes. Undefined if the program does not say what it wants. */
  function questionAbout(tool) {
    const { said, named, ...shown } = describeTool(cwd, tool);
    const full = string(tool.title).trim(); // The title has only the start of a long one.
    const isSaid = full && !shown.title.includes(full) && !shown.detail?.includes(full);
    const unseen = named.filter((one) => !` ${shown.title}`.endsWith(` ${one}`) && !shown.files?.some(({ path }) => path === one));
    // Only what the detail really shows is left out of the rest.
    const command = ['command', 'cmd'].find((name) => tool.rawInput?.[name]);
    const where = ['cwd', 'directory', 'dir_path'].find((name) => string(tool.rawInput?.[name])); // As describeTool reads it.
    const flags = shown.files ? Object.entries(tool.rawInput || {}).filter(([, value]) => value === true).map(([name]) => name) : [];
    const isChange = shown.files && shown.kind === 'edit';
    const rest = restOf(tool.rawInput, isChange ? [...saidByChange(tool), ...flags] : shown.detail ? [command, where] : []);
    const output = outputOf(tool);
    if (!said && !shown.detail && !shown.files && !rest && !output && !named.length) return undefined;
    const detail = [
      shown.detail,
      isSaid && `${label} says: ${full}`,
      unseen.length > 0 && `About: ${unseen.join(', ')}`,
      output,
      rest,
    ].filter(Boolean).join('\n\n');
    const notes = [
      ...(shown.notes || []),
      ...flags.map((name) => `${name}: true`),
      ...(shown.kind === 'command' && !shown.detail ? [`${label} did not say which command exactly`] : []),
      ...(shown.kind === 'edit' && !shown.files ? [`${label} did not show the change itself`] : []),
    ];
    return { ...shown, ...(detail && { detail }), ...(notes.length ? { notes } : { notes: undefined }) };
  }

  function ask(requestId, params) {
    const given = params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
    const tool = typeof given.toolCallId === 'string' ? know(given) : given;
    const offered = list(params.options).filter((one) => typeof one.optionId === 'string');
    const settle = (option) => respond(requestId, { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
    const no = offered.find((one) => one.kind === 'reject_once');
    if (!turn || turn.stopping) return settle();
    const question = questionAbout(tool);
    // A way out of the plan may also lead to a mode that asks nothing.
    const isMode = tool.kind === 'switch_mode';
    const yes = offered.filter((one) => one.kind === 'allow_once' && !(isMode && /yolo|bypass|auto|always|(?<![a-z])all(?![a-z])|allowall/i.test(`${one.optionId} ${string(one.name)}`)));
    if (!question || !yes.length) {
      settle(no);
      const why = question ? 'it could not be allowed for one time only' : 'it did not say what it wanted';
      emit({ type: 'notice', level: 'warning', text: `A request of ${label} was refused, because ${why}.` });
      return;
    }
    const id = `${string(given.toolCallId)}#${requestId}`;
    if (yes.length > 1) return askWhich(id, requestId, question, yes, no, settle);
    // Only one that says it ends with this conversation, as far as the program's own words can be trusted.
    const lasting = isMode ? undefined : offered.find((one) => one.kind === 'allow_always'
      && /session|conversation|chat/i.test(string(one.name)) && !/future|permanent|every|project|workspace|all sessions/i.test(string(one.name)));
    const choices = [
      { id: 'allow', label: 'Allow' },
      ...(lasting ? [{ id: 'allowSession', label: 'Allow for this conversation' }] : []),
      { id: 'deny', label: 'Deny' },
    ];
    const notes = [...(question.notes || []), ...(lasting ? [`"For this conversation" is what ${label} calls "${oneLine(lasting.name)}"`] : [])];
    asks.set(id, { requestId, choices, settle, pick: { allow: yes[0], allowSession: lasting, deny: no } });
    emit({ type: 'ask', id, ...question, ...(notes.length ? { notes } : {}), choices });
  }

  /** More than one way to say yes: the user picks one, in the program's own words. */
  function askWhich(id, requestId, { title, detail, files = [], notes = [] }, yes, no, settle) {
    // A question has only its text, so the changes and the notes go in there.
    const changes = files.map(({ path, diff }) => `${path}\n${diff}`);
    const names = yes.map((one) => string(one.name) || one.optionId);
    const isOnly = (name) => names.indexOf(name) === names.lastIndexOf(name);
    const questions = [{
      id: 'choice', header: '', text: [title, detail, ...changes, ...notes].filter(Boolean).join('\n\n'), multi: false,
      options: yes.map((one, i) => ({ label: isOnly(names[i]) ? names[i] : `${names[i]} (${one.optionId})`, detail: '' })),
    }];
    asks.set(id, { requestId, choices: QUESTION_CHOICES, settle, questions, yes, pick: { deny: no } });
    emit({ type: 'ask', id, kind: 'question', title: `${label} has a question`, questions, choices: QUESTION_CHOICES });
  }

  function answer(id, choice, more) {
    const open = asks.get(id);
    if (!open || !open.choices.some((one) => one.id === choice)) return;
    let option = open.pick[choice];
    let answers;
    if (open.questions && choice === 'submit') {
      const given = Array.isArray(more?.answers?.choice) ? more.answers.choice[0] : undefined;
      option = open.yes[open.questions[0].options.findIndex((one) => one.label === given)];
      if (!option) return; // Its own words are not an answer here: the question stays open.
      answers = { choice: [given] };
    }
    asks.delete(id);
    open.settle(option);
    const reason = choice === 'deny' && string(more?.text).trim();
    emit({ type: 'asked', id, choice, ...(answers && { answers }), ...(reason && { text: reason }) });
    // The protocol has no room for a reason, so it is said in the conversation.
    if (reason) send(reason);
  }

  /** The program does not wait for these any more, or it is about to end. The user did not say no. */
  function withdraw(requestId, all = false) {
    for (const [id, open] of asks) {
      if (!all && open.requestId !== requestId) continue;
      asks.delete(id);
      open.settle();
      emit({ type: 'asked', id, choice: 'none' });
    }
  }

  function withdrawAll() {
    withdraw(undefined, true);
  }

  function send(text, images = [], compact = false) {
    if (ended || disposed) return;
    const checked = checkImages(images);
    if (checked.length && isReady && !canSee) throw new Error(`${label} cannot look at images.`);
    queue.push({ text, images: checked, compact });
    setBusy(true);
    next();
  }

  const starting = setTimeout(() => end(`${toolName} did not answer in time, so nothing was sent.`), START_LIMIT);
  starting.unref?.();
  connect();

  return {
    send,
    answer,
    refresh() { if (usage) emit(usage); }, // The protocol has no word for how much of a plan is used.
    compact() {
      if (ended || disposed) return false;
      if (commands.some((one) => one.name === '/compact') || !isReady) {
        send('/compact', [], true);
        return true;
      }
      emit({ type: 'notice', level: 'info', text: `${label} shortens its conversations by itself.` });
      return false;
    },
    setOptions(given) {
      const checked = checkOptions(agent, given);
      if (ended || disposed) return false;
      if (isReady) {
        const refuse = (what, value) => { throw new Error(`${label} does not offer the ${what} "${value}" here.`); };
        if (!modes[checked.mode] && (checked.mode !== 'ask' || Object.keys(modes).length)) refuse('mode', checked.mode);
        if (checked.model && !offers('model', checked.model)) refuse('model', checked.model);
        if (checked.effort && !offers('thought_level', checked.effort)) refuse('effort', checked.effort);
      }
      wanted = checked;
      again = true;
      loosened = 0;
      if (isReady) apply(showOptions, (error) => end(`${toolName} did not accept the change: ${string(error?.message)}`));
      return true;
    },
    stop() {
      if (ended || disposed) return;
      if (turn) {
        if (turn.stopping) return;
        turn.stopping = true;
        withdrawAll();
        proc.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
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

module.exports = { startAcpSession, signIn };
