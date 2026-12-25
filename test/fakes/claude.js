#!/usr/bin/env node
'use strict';

// Stands in for `claude` in stream-json mode. What it does depends on words in the message.
// AGENT_BOARD_TEST_OUT: a folder to record how it was started. FAKE_CLAUDE_LOG: a file that gets
// every line it receives. FAKE_CLAUDE_USAGE: the reply to get_usage, as JSON. FAKE_CLAUDE_CONTEXT: fields
// that replace those of the reply to get_context_usage, as JSON. FAKE_CLAUDE_COMPACT: `fail` or `slow`.
// FAKE_CLAUDE_XHIGH: the usual model has `xhigh` too. FAKE_CLAUDE_NO_ULTRA: it says it cannot do ultracode.
//
// `background` leaves a task running when the turn ends. It ends once a file `release` is in the folder,
// and then a turn begins by itself, unless the file says `quiet`; with `crash` in it the program dies.
// With `stubborn` in the message the task ignores being told to stop, with `wakes` a turn follows even
// then, and with `asking` it asks for permission after the turn. `helpers` runs a helper within a turn.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const script = require('./script');

const args = process.argv.slice(2);
const resume = args.indexOf('--resume');
const sessionId = resume < 0 ? crypto.randomUUID() : args[resume + 1];
const waiting = new Map(); // request id -> what to do with the answer
let timer;
let count = 0;
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
let permissionMode = flag('--permission-mode') === 'manual' ? 'default' : flag('--permission-mode') || 'default';
const RESOLVED = { default: 'claude-fake-1', opus: 'claude-fake-1', small: 'claude-fake-2' };
const MODELS = [
  { value: 'default', resolvedModel: 'claude-fake-1', displayName: 'Default', description: 'The usual one', supportedEffortLevels: ['low', 'high'] },
  { value: 'small', resolvedModel: 'claude-fake-2', displayName: 'Small', description: 'The small one' },
];
let isSummed = false; // The conversation is shorter from then on.
let window = 1000;
const part = (name, tokens, kind = 'used') => ({ id: name, name, tokens, color: 'blue', kind });
const context = () => ({
  totalTokens: isSummed ? 50 : 300,
  maxTokens: window,
  percentage: isSummed ? 5 : 30,
  autoCompactThreshold: 800,
  isAutoCompactEnabled: true,
  categories: [part('System prompt', 40), part('Messages', isSummed ? 10 : 260), part('Tools', 500, 'deferred'),
    part('Autocompact buffer', 200, 'buffer'), part('Free space', 500, 'free')],
  ...JSON.parse(process.env.FAKE_CLAUDE_CONTEXT || '{}'),
});
const COMMANDS = [{ name: 'compact', description: 'Make room', argumentHint: '<what to keep>' }];
const USAGE = {
  subscription_type: 'pro',
  rate_limits: {
    five_hour: { utilization: 61, resets_at: '2026-12-23T07:00:00+00:00' },
    seven_day: { utilization: 24, resets_at: null },
    seven_day_opus: null,
  },
};

const out = process.env.AGENT_BOARD_TEST_OUT;
if (out) {
  const file = path.join(out, crypto.randomUUID());
  const record = { args, cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
  fs.renameSync(`${file}.tmp`, `${file}.json`);
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const system = (subtype, more) => send({ type: 'system', subtype, session_id: sessionId, ...more });
const init = () => system('init', { model: 'fake-model', permissionMode });
const goal = (value) => send({ type: 'active_goal', value, session_id: sessionId });
const tasks = new Map(); // id -> { stubborn, wakes, poll }
let suggests = false;
let effort = flag('--effort') === 'ultracode' ? 'xhigh' : flag('--effort') || 'high';
let ultracode = flag('--effort') === 'ultracode';
const stream = (event, parent = null) => send({ type: 'stream_event', parent_tool_use_id: parent, event });
const usage = { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 };
const assistant = (id, block, parent = null) =>
  send({ type: 'assistant', parent_tool_use_id: parent, message: { id, content: [block], usage } });

function finish(subtype = 'success') {
  send({ type: 'result', subtype, is_error: subtype !== 'success', result: '', session_id: sessionId, usage });
  if (suggests && subtype === 'success') send({ type: 'prompt_suggestion', suggestion: 'Run the tests', session_id: sessionId });
}

const running = () => system('background_tasks_changed', {
  tasks: [...tasks.keys()].map((id) => ({ task_id: id, task_type: 'local_agent', description: 'Look around' })),
});

/** A turn that begins without a message. */
function wake(text) {
  init();
  say([['text', text]]);
  finish();
}

function endTask(id, status) {
  clearInterval(tasks.get(id).poll);
  tasks.delete(id);
  system('task_updated', { task_id: id, patch: { status: status === 'stopped' ? 'killed' : status } });
  system('task_notification', { task_id: id, status, summary: 'Looked', output_file: '' });
  running();
}

function background(text) {
  const id = `task_${++count}`;
  const release = path.join(process.cwd(), 'release');
  const task = { stubborn: text.includes('stubborn'), wakes: text.includes('wakes') };
  tasks.set(id, task);
  system('task_started', { task_id: id, task_type: 'local_agent', description: 'Look around', is_backgrounded: true });
  running();
  system('task_progress', { task_id: id, description: 'Reading a.txt', usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 4000 } });
  say([['text', 'Started.']]);
  finish();
  if (text.includes('asking')) {
    const input = { command: 'echo from the helper' };
    ask({ subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: 'toolu_helper', agent_id: id }, () => {});
  }
  task.poll = setInterval(() => {
    if (!fs.existsSync(release)) return;
    const how = fs.readFileSync(release, 'utf8');
    fs.rmSync(release);
    if (how === 'crash') {
      process.stderr.write('The fake claude crashed.\n', () => process.exit(1));
      return;
    }
    fs.writeFileSync(path.join(process.cwd(), 'helper.txt'), 'written by the helper\n');
    endTask(id, 'completed');
    if (how !== 'quiet') wake('The helper is done.');
  }, 20);
}

/** A helper that the turn waits for. */
function helpers() {
  system('task_started', { task_id: 'fg', task_type: 'local_agent', description: 'Count the files', is_backgrounded: false });
  system('task_started', { task_id: 'mine', task_type: 'local_bash', description: 'Housekeeping', ambient: true });
  system('task_progress', { task_id: 'fg', description: 'Counting', usage: { total_tokens: 5, tool_uses: 1, duration_ms: 1000 } });
  system('task_notification', { task_id: 'fg', status: 'completed', summary: 'Counted', output_file: '' });
  say([['text', 'There are two.']]);
  finish();
}

function aim(text) {
  const condition = text.slice('/goal '.length).trim();
  if (condition === 'clear') {
    goal(null);
    say([['text', 'Goal cleared.']]);
    finish();
  } else if (condition.includes('forever')) {
    goal({ condition, iterations: 1, set_at: 0, tokens_at_start: 0, last_reason: 'Not yet' });
    slow();
  } else {
    goal({ condition, iterations: 1, set_at: 0, tokens_at_start: 0, last_reason: 'Not yet' });
    say([['text', 'Reached.']]);
    goal(null);
    finish();
  }
}

/** Streams each block, then sends it finished, alone in its message, as the real program does. */
function say(blocks, parent = null) {
  const id = `msg_${++count}`;
  stream({ type: 'message_start', message: { id } }, parent);
  blocks.forEach(([type, ...pieces], index) => {
    stream({ type: 'content_block_start', index, content_block: { type } }, parent);
    for (const piece of pieces) {
      stream({ type: 'content_block_delta', index, delta: { type: `${type}_delta`, [type]: piece } }, parent);
    }
    assistant(id, { type, [type]: pieces.join('') }, parent);
    stream({ type: 'content_block_stop', index }, parent);
  });
  stream({ type: 'message_stop' }, parent);
}

function ask(body, onAnswer) {
  const id = `req_${++count}`;
  waiting.set(id, onAnswer);
  send({ type: 'control_request', request_id: id, request: body });
  return id;
}

/** Uses a tool: asks first, runs `work` if allowed, and reports the result. */
function useTool(name, input, work, suggestions) {
  const id = `toolu_${++count}`;
  assistant(`msg_${++count}`, { type: 'tool_use', id, name, input });
  const suggestion = { type: 'addRules', rules: [{ toolName: name }], behavior: 'allow', destination: 'localSettings' };
  const body = { subtype: 'can_use_tool', tool_name: name, input, tool_use_id: id, permission_suggestions: suggestions || [suggestion] };
  return ask(body, ({ behavior, message }) => {
    const allowed = behavior === 'allow';
    const content = allowed ? work() : message;
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: !allowed }] } });
    say([['text', allowed ? 'Done.' : 'I did not do it.']]);
    finish();
  });
}

const runEcho = () => useTool('Bash', { command: 'echo hello' }, () => 'hello\n');

function editFile() {
  const file = path.join(process.cwd(), 'a.txt');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const after = `${before}edited by the fake claude\n`;
  useTool('Edit', { file_path: file, old_string: before, new_string: after }, () => {
    fs.writeFileSync(file, after);
    return [{ type: 'text', text: 'The file was updated.' }];
  });
}

function slow() {
  const id = `msg_${++count}`;
  stream({ type: 'message_start', message: { id } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
  const word = () => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'word ' } });
  word();
  timer = setInterval(word, 100);
}

const limit = (info) => send({ type: 'rate_limit_event', rate_limit_info: info });

/** Uses one of the tools whose answer is the interesting part, and says what it was given. */
function consult(name, input) {
  const id = `toolu_${++count}`;
  assistant(`msg_${++count}`, { type: 'tool_use', id, name, input });
  ask({ subtype: 'can_use_tool', tool_name: name, input, tool_use_id: id }, (answer) => {
    const content = answer.behavior === 'allow' ? 'ok' : answer.message;
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: answer.behavior !== 'allow' }] } });
    say([['text', JSON.stringify(answer)]]);
    finish();
  });
}

const status = () => send({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: sessionId });

const compacting = () => send({ type: 'system', subtype: 'status', status: 'compacting', session_id: sessionId });

/** Sums up the conversation, and says how it went in the ways the real program does. */
function compact(trigger, how = process.env.FAKE_CLAUDE_COMPACT) {
  compacting();
  if (how === 'slow') return false;
  const failed = how === 'fail';
  send({
    type: 'system', subtype: 'status', status: null, session_id: sessionId,
    compact_result: failed ? 'failed' : 'success', ...(failed && { compact_error: 'Not enough messages to compact.' }),
  });
  if (!failed) {
    isSummed = true;
    send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 300 }, session_id: sessionId });
  }
  return true;
}

function reply(content) {
  const text = Array.isArray(content) ? content.find((part) => part.type === 'text')?.text ?? '' : content;
  init();
  const step = script('claude');
  if (step) {
    if (step.ask) runEcho();
    else if (step.slow) slow();
    else {
      for (const one of step.say || []) say([['text', one]]);
      finish(step.fail ? 'error_during_execution' : 'success');
    }
  } else if (text.startsWith('/goal ')) {
    aim(text);
  } else if (text === '/compact') {
    if (compact('manual')) finish();
    else timer = setInterval(() => {}, 1000); // Until it is interrupted.
  } else if (text.includes('autocompact')) {
    say([['text', 'Before.']]);
    compact('auto');
    if (text.includes('twice')) compact('auto', 'fail');
    say([['text', 'After.']]);
    finish();
  } else if (text.startsWith('ask ')) { // Exactly the question the test describes.
    const { name, input, suggestions } = JSON.parse(text.slice(4));
    useTool(name, input, () => 'ok', suggestions);
  } else if (text.includes('background')) {
    background(text);
  } else if (text.includes('helpers')) {
    helpers();
  } else if (text.includes('question')) {
    const options = [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cold' }];
    consult('AskUserQuestion', { questions: [
      { question: 'Which colour?', header: 'Colour', options, multiSelect: false },
      { question: 'Which others?', header: 'More', options, multiSelect: true },
    ] });
  } else if (permissionMode === 'plan' && text.includes('plan')) {
    consult('ExitPlanMode', { plan: '# The plan\n\nDo it.', allowedPrompts: [{ tool: 'Bash', prompt: 'run tests' }] });
  } else if (text.includes('bypass')) {
    permissionMode = 'bypassPermissions';
    status();
    finish();
  } else if (text.includes('crash')) {
    process.stderr.write('The fake claude crashed.\n', () => process.exit(1));
  } else if (text.includes('slow')) {
    slow();
  } else if (text.includes('withdraw')) {
    const id = runEcho();
    waiting.delete(id);
    send({ type: 'control_cancel_request', request_id: id });
    finish();
  } else if (text.includes('strange')) {
    ask({ subtype: 'something_new' }, () => finish());
  } else if (text.includes('overage')) {
    limit({ status: 'allowed_warning', isUsingOverage: true });
    limit({ status: 'rejected', resetsAt: 2000000000, isUsingOverage: true });
    finish();
  } else if (text.includes('helper')) {
    say([['thinking', 'Secret.'], ['text', 'From the helper.']], 'toolu_parent');
    assistant('msg_helper', { type: 'text', text: 'Whole from the helper.' }, 'toolu_parent');
    say([['text', 'From the main agent.']]);
    finish();
  } else if (text.includes('wonder')) {
    say([['text', 'Both work.\n\n', '**Which one, `a` or "b"?**']]);
    finish();
  } else if (text.includes('run')) {
    runEcho();
  } else if (text.includes('edit')) {
    editFile();
  } else {
    say([['thinking', 'Let me ', 'think.'], ['text', '# Hello\n\n', 'This is **Markdown**.']]);
    finish();
  }
}

function receive(message) {
  // A message that arrives during a slow turn becomes part of it.
  if (message.type === 'user' && !timer) reply(message.message.content);
  if (message.type === 'control_response') {
    const { request_id: id, response } = message.response;
    const onAnswer = waiting.get(id);
    waiting.delete(id);
    onAnswer?.(response);
  }
  if (message.type !== 'control_request') return;
  const answer = { subtype: 'success', request_id: message.request_id, response: {} };
  if (message.request.subtype === 'initialize' && process.env.FAKE_CLAUDE_MUTE) return;
  if (message.request.subtype === 'initialize') {
    suggests = message.request.promptSuggestions === true;
    const account = process.env.ANTHROPIC_API_KEY
      ? { apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }
      : { subscriptionType: 'Claude Pro', apiProvider: 'firstParty' };
    const models = MODELS.map((model) => (process.env.FAKE_CLAUDE_XHIGH && model.value === 'default'
      ? { ...model, supportedEffortLevels: ['low', 'high', 'xhigh'] } : model));
    answer.response = {
      account: { ...account, email: 'someone@example.com' }, models, commands: COMMANDS,
      output_style: 'default', available_output_styles: ['default', 'Concise', '--not a style', 7],
    };
  }
  if (message.request.subtype === 'apply_flag_settings') {
    ({ effortLevel: effort, ultracode } = message.request.settings);
  }
  if (message.request.subtype === 'get_settings') {
    answer.response = {
      applied: { effort, ultracode, ultracodeAvailable: !process.env.FAKE_CLAUDE_NO_ULTRA },
      effective: { env: { TOKEN: 'settings-secret' } },
    };
  }
  if (message.request.subtype === 'mcp_status') {
    const config = { url: 'https://example.test/?key=config-secret' };
    answer.response = {
      mcpServers: [
        { name: 'files', status: 'connected', tools: [{ name: 'a' }, { name: 'b' }], config },
        { name: 'web', status: 'failed', error: `No answer from https://example.test/?key=config-secret ${'x'.repeat(300)}`, config },
        { name: 'mail', status: 'needs-auth', config },
      ],
    };
  }
  const { subtype, model, mode } = message.request;
  if (subtype === 'set_model') {
    answer.response = { model: RESOLVED[model] || model };
    window = model === 'small' ? 2000 : 1000;
  }
  if (subtype === 'set_permission_mode') {
    permissionMode = mode;
    answer.response = { mode };
  }
  if (subtype === 'get_usage') answer.response = process.env.FAKE_CLAUDE_USAGE ? JSON.parse(process.env.FAKE_CLAUDE_USAGE) : USAGE;
  if (subtype === 'get_context_usage') answer.response = context();
  send({ type: 'control_response', response: answer });
  if (subtype === 'set_permission_mode') status();
  if (message.request.subtype === 'stop_task') {
    const task = tasks.get(message.request.task_id);
    if (task && !task.stubborn) {
      endTask(message.request.task_id, 'stopped');
      if (task.wakes) {
        init();
        slow();
      }
    }
  }
  if (message.request.subtype === 'interrupt' && timer) {
    clearInterval(timer);
    timer = undefined;
    finish('error_during_execution');
  }
}

let rest = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  const lines = (rest + chunk).split('\n');
  rest = lines.pop();
  for (const line of lines) {
    if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${line}\n`);
    receive(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
