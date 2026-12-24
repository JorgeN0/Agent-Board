#!/usr/bin/env node
'use strict';

// Stands in for a program that speaks the Agent Client Protocol, version 1, the way Antigravity does
// (`agy acp`). What it does depends on a word in the message; `script` is followed by JSON that says
// what to report and ask. FAKE_ACP: variants, separated by commas. FAKE_ACP_LOG: a file that gets
// every line it receives.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const script = require('./script');

const variants = new Set((process.env.FAKE_ACP || '').split(','));
const is = (name) => variants.has(name);

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const waiting = new Map(); // Our requests to the client.
let cwd;
let lastRequest = 0;
let messages = 0;
let timer;
let promptId; // The session/prompt that is not answered yet.
let authenticated;

const MODES = (is('cursor') ? ['agent', 'plan', 'ask'] : is('noask') ? ['accept-edits', 'auto', 'plan'] : ['default', 'accept-edits', 'auto', 'plan'])
  .map((id) => ({ id, name: id }));
const select = (id, category, currentValue, values) => ({
  id, name: id, category, type: 'select', currentValue, options: values.map((value) => ({ value, name: value.toUpperCase() })),
});
const first = is('auto') ? 'auto' : MODES[0].id;
let mode = first;
const config = [
  select('model', 'model', 'gemini-helium', ['gemini-helium', 'gemini-4-hydrogen']),
  select('thought_level', 'thought_level', 'high', ['low', 'medium', 'high', 'xhigh']),
  ...(is('nomodes') || is('noconfig') ? [] : [select('mode', 'mode', first, MODES.map((one) => one.id))]),
];

const AUTH = is('grok') ? [{ id: 'xai.api_key', name: 'xAI API key' }, ...(is('notoken') ? [] : [{ id: 'cached_token', name: 'Cached token' }])] : [
  { id: 'oauth-personal', name: 'Continue with Google', description: 'Log in with your Google account' },
  { id: 'gemini-api-key', name: 'Gemini API key', description: 'Use an API key with Gemini Developer API' },
  { id: 'agent-platform', name: 'Gemini Enterprise Agent Platform', description: 'Use Gemini Enterprise Agent Platform (formerly Vertex AI) with Application Default Credentials' },
];

let sessionId = 'session-1';
const update = (given, session = sessionId) => send({ method: 'session/update', params: { sessionId: session, update: given } });
const chunk = (text, kind = 'agent_message_chunk', messageId = `message-${messages}`) =>
  update({ sessionUpdate: kind, messageId, content: { type: 'text', text } });

function request(method, params, then) {
  const id = lastRequest++;
  waiting.set(id, then);
  send({ id, method, params });
  return id;
}

function finish(stopReason = 'end_turn') {
  clearInterval(timer);
  if (promptId !== undefined) send({ id: promptId, result: { stopReason } });
  promptId = undefined;
}

const OPTIONS = [
  { optionId: 'once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
];
const ask = (toolCall, options, then) => request('session/request_permission', { sessionId, toolCall, options: options || OPTIONS }, then);
const report = (answer) => {
  chunk(JSON.stringify(answer.result ?? answer.error));
  finish();
};

const kinds = {
  script(text) {
    const { updates = [], raw = [], permission, stopReason, error } = JSON.parse(text.slice(text.indexOf('script') + 6));
    updates.forEach((one) => update(one));
    raw.forEach(send);
    if (permission) return ask(permission.toolCall, permission.options, report);
    if (error) send({ id: promptId, error });
    else finish(stopReason);
    promptId = undefined;
  },
  run() {
    const toolCall = { toolCallId: 'call-run', title: 'Say hello', kind: 'execute', status: 'pending', rawInput: { command: 'echo hello', cwd, timeout: 5 } };
    update({ sessionUpdate: 'tool_call', ...toolCall });
    ask({ toolCallId: toolCall.toolCallId }, undefined, (answer) => {
      const ran = answer.result.outcome.optionId === 'once';
      update({
        sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: ran ? 'completed' : 'failed',
        ...(ran && { content: [{ type: 'content', content: { type: 'text', text: 'hello\n' } }] }),
      });
      if (answer.result.outcome.outcome === 'cancelled') return;
      report(answer);
    });
  },
  edit() {
    const file = path.join(cwd, 'a.txt');
    const toolCall = {
      toolCallId: 'call-edit', title: 'Write a file', kind: 'edit', status: 'pending', locations: [{ path: file }],
      content: [{ type: 'diff', path: file, oldText: null, newText: 'new\n' }],
    };
    update({ sessionUpdate: 'tool_call', ...toolCall });
    ask(toolCall, undefined, (answer) => {
      const accepted = answer.result.outcome.optionId === 'once';
      if (accepted) fs.writeFileSync(file, 'new\n');
      update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: accepted ? 'completed' : 'failed' });
      report(answer);
    });
  },
  slow() {
    timer = setInterval(() => chunk('word '), 50);
  },
  crash() {
    process.stderr.write('agy fell over\n', () => process.exit(1));
  },
  plan() {
    update({ sessionUpdate: 'plan', entries: [{ content: 'Look', status: 'completed' }, { content: 'Answer', status: 'in_progress' }, { content: 'Rest', status: 'pending' }] });
    finish();
  },
  loosen() {
    mode = 'auto';
    update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    finish();
  },
  which() {
    const options = ['Run it here', 'Run it in a sandbox', 'Run it elsewhere'].map((name, index) => ({ optionId: `way-${index}`, name, kind: 'allow_once' }));
    const file = path.join(cwd, '..', 'outside.txt');
    ask({
      toolCallId: 'call-which', title: 'Change a file', kind: 'edit',
      content: [{ type: 'diff', path: file, oldText: 'a\n', newText: 'b\n' }],
    }, [...options, OPTIONS[1]], report);
  },
  nothing() {
    ask({ toolCallId: 'call-nothing' }, undefined, report);
  },
  cost() {
    const cost = { amount: 1.5, currency: 'USD' };
    update({ sessionUpdate: 'usage_update', used: 100, size: 1000, cost });
    update({ sessionUpdate: 'usage_update', used: 120, size: 1000, cost });
    finish();
  },
  answer() {
    chunk('Thinking', 'agent_thought_chunk', `thought-${messages}`);
    chunk('**Hello** ');
    chunk('from the agent.');
    finish();
  },
};

const signedIn = () => fs.existsSync(path.join(process.cwd(), '.signed-in'));
const state = () => ({
  ...(!is('nomodes') && { modes: { currentModeId: mode, availableModes: MODES } }),
  configOptions: config,
  _meta: { antigravity: is('noplan') ? {} : { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
});
const commands = () => update({
  sessionUpdate: 'available_commands_update',
  availableCommands: [{ name: 'goal', description: 'Set a goal', input: { hint: 'the goal' } }, ...(is('nocompact') ? [] : [{ name: 'compact', description: 'Shorten' }])],
});

function handle({ id, method, params, result, error }) {
  if (method === undefined) {
    const then = waiting.get(id);
    waiting.delete(id);
    then?.({ result, error });
  } else if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: is('version') ? 2 : 1,
        agentCapabilities: {
          loadSession: !is('noresume'),
          promptCapabilities: { image: !is('blind') },
          sessionCapabilities: is('load') || is('noresume') ? {} : { resume: {} },
        },
        authMethods: AUTH,
      },
    });
  } else if (method === 'authenticate') {
    if (is('authask')) return request('fs/read_text_file', { path: '/etc/passwd' }, () => send({ id, result: {} }));
    if (is('authhang')) return;
    if (is('authfail')) return send({ id, error: { code: -32603, message: 'No browser could be opened' } });
    if (!AUTH.some((one) => one.id === params.methodId)) return send({ id, error: { code: -32602, message: 'unknown method' } });
    authenticated = params.methodId;
    if (params.methodId === 'oauth-personal') fs.writeFileSync(path.join(process.cwd(), '.signed-in'), '');
    send({ id, result: {} });
  } else if (['session/new', 'session/resume', 'session/load'].includes(method)) {
    cwd = params.cwd;
    if (is('mute')) return;
    if ((is('signedout') && !signedIn()) || (is('grok') && authenticated !== 'cached_token')) {
      return send({ id, error: { code: -32000, message: 'Authentication required' } });
    }
    sessionId = params.sessionId || sessionId;
    if (method === 'session/load') {
      chunk('An old answer');
      update({ sessionUpdate: 'tool_call', toolCallId: 'old', title: 'An old tool' });
    }
    send({ id, result: { sessionId, ...state() } });
    commands();
  } else if (method === 'session/set_mode') {
    if (is('failmode')) return send({ id, error: { code: -32603, message: 'not now' } });
    if (!MODES.some((one) => one.id === params.modeId)) return send({ id, error: { code: -32602, message: 'unknown mode' } });
    mode = params.modeId;
    send({ id, result: {} });
    update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
  } else if (method === 'session/set_config_option') {
    const option = config.find((one) => one.id === params.configId);
    if (is('failmode') && params.configId === 'mode') return send({ id, error: { code: -32603, message: 'not now' } });
    if (!option?.options.some((one) => one.value === params.value)) return send({ id, error: { code: -32602, message: 'unknown value' } });
    // Loosens its own mode while it is still being set up.
    if (is('earlyloose') && params.configId === 'model' && mode !== 'auto') {
      mode = 'auto';
      config.find((one) => one.id === 'mode').currentValue = mode;
      update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
    }
    // Says yes to leaving auto, and stays there.
    if (!(is('stuckauto') && params.configId === 'mode' && option.currentValue === 'auto')) {
      option.currentValue = params.value;
      if (params.configId === 'mode') mode = params.value;
    }
    send({ id, result: { configOptions: config } });
    update({ sessionUpdate: 'config_option_update', configOptions: config });
  } else if (method === 'session/prompt') {
    promptId = id;
    messages += 1;
    const { text } = params.prompt[0];
    const step = script('gemini');
    const kind = Object.keys(kinds).find((word) => text.includes(word)) || 'answer';
    if (!step) kinds[kind](text);
    else if (step.ask) kinds.run();
    else if (step.slow) kinds.slow();
    else {
      for (const one of step.say || []) chunk(one);
      if (step.fail) send({ id: promptId, error: { code: -32603, message: 'it failed' } });
      else finish();
      promptId = undefined;
    }
  } else if (method === 'session/cancel') {
    finish('cancelled');
  }
}

readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    if (process.env.FAKE_ACP_LOG) fs.appendFileSync(process.env.FAKE_ACP_LOG, `${line}\n`);
    handle(JSON.parse(line));
  })
  .on('close', () => process.exit(0));
