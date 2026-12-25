'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  AGENTS, agentFor, buildChatLaunch, buildLaunch, buildResume, programExists, programFor, taskPrompt, reviewPrompt, tabName,
  tabNamesOf, prefixOf, checkOptions, checkImages,
  modelName,
  ALLOW_ALL, forProgram,
} = require('../lib/agents');

test('exact arguments for each agent and action', () => {
  const args = (agent, action) => {
    const { program, args: list } = buildLaunch(agent, action, 'PROMPT');
    return [program, ...list];
  };
  assert.deepEqual(args('claude', 'new'), ['claude', 'PROMPT']);
  assert.deepEqual(args('claude', 'continue'), ['claude', '--continue']);
  assert.deepEqual(args('claude', 'review'), ['claude', '--permission-mode', 'plan', 'PROMPT']);
  assert.deepEqual(args('astra', 'new'), ['codex', 'PROMPT']);
  assert.deepEqual(args('astra', 'continue'), ['codex', 'resume', '--last']);
  assert.deepEqual(args('astra', 'review'), ['codex', '-s', 'read-only', 'PROMPT']);
});

test('settings change the programs and model; blank settings fall back', () => {
  const settings = { claudePath: '/x/claude', codexPath: ' ', astraModel: 'other' };
  assert.equal(buildLaunch('claude', 'continue', undefined, settings).program, '/x/claude');
  const codex = buildLaunch('astra', 'continue', undefined, settings);
  assert.deepEqual([codex.program, ...codex.args], ['codex', 'resume', '--last', '-m', 'other']);
});

test('every Claude tab drops the variables that would bill something other than the plan', () => {
  for (const action of ['new', 'continue', 'review']) {
    const { env } = buildLaunch('claude', action, 'x');
    assert.equal(env.ANTHROPIC_API_KEY, null);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, null);
    assert.ok(Object.values(env).every((value) => value === null));
  }
  assert.deepEqual(buildLaunch('astra', 'new', 'x').env, {});
});

test('the task prompt starts with fixed text and carries the rules', () => {
  const prompt = taskPrompt({ name: '-x', description: '--help', branch: 'claude/x', folder: '/p-x' });
  assert.ok(prompt.startsWith('Task: -x\n\n--help\n\n'));
  for (const part of ['AGENTS.md', '/p-x', 'claude/x', 'Commit your work locally', 'Never push', 'stop and ask']) {
    assert.ok(prompt.includes(part), part);
  }
  assert.match(taskPrompt({ name: 'x', description: '  ', branch: 'b', folder: 'f' }), /No description was given/);
});

test('the review prompt gives the starting commit and forbids edits', () => {
  const prompt = reviewPrompt({ branch: 'claude/x', commit: 'abc123' });
  assert.ok(prompt.startsWith('Review:'));
  for (const part of ['abc123', 'uncommitted', 'Do not edit', 'most severe first', 'file and line']) {
    assert.ok(prompt.includes(part), part);
  }
});

test('uses the stored agent, then the branch prefix, then nothing', () => {
  assert.equal(agentFor({ branch: 'claude/x', agent: 'astra' }), 'astra');
  assert.equal(agentFor({ branch: 'claude/x', agent: 'nonsense' }), 'claude');
  assert.equal(agentFor({ branch: 'codex/x' }), 'astra');
  assert.equal(agentFor({ branch: 'feature/x' }), null);
  assert.equal(agentFor({ branch: 'claude' }), null);
});

test('tab names differ per agent, folder and role', () => {
  assert.equal(tabName('claude', '/x/shop-fix'), 'Claude: shop-fix');
  const names = [tabName('claude', '/a'), tabName('claude', '/b'), tabName('astra', '/a'), tabName('astra', '/a', true)];
  assert.equal(new Set(names).size, 4);
});

test('finds programs by full path or on the PATH, and ignores folders and plain files', () => {
  assert.equal(programExists(process.execPath, ''), true);
  assert.equal(programExists('sh', '/nowhere:/bin'), true);
  assert.equal(programExists('sh', '/nowhere'), false);
  assert.equal(programExists('/bin', ''), false);
  assert.equal(programExists(__filename, ''), false);
});

test('exact arguments for the chat panel', () => {
  const base = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
  ];
  const tail = ['--verbose', '--permission-mode'];
  const claude = buildChatLaunch('claude');
  assert.deepEqual([claude.program, ...claude.args], ['claude', ...base, ...tail, 'manual']);
  assert.equal(claude.env.ANTHROPIC_API_KEY, null);
  assert.deepEqual(buildChatLaunch('claude', { resume: 'abc' }).args.slice(-2), ['--resume', 'abc']);
  assert.deepEqual(buildChatLaunch('claude', { resume: 'abc', fork: true }).args.slice(-3), ['--resume', 'abc', '--fork-session']);
  assert.deepEqual(buildChatLaunch('claude', { fork: true }).args.at(-1), 'manual');
  const review = [...base, '--disallowedTools', 'AskUserQuestion,ExitPlanMode,Edit,Write,NotebookEdit', ...tail, 'plan'];
  assert.deepEqual(buildChatLaunch('claude', { isReview: true }).args, review);
  assert.deepEqual(buildChatLaunch('claude', { isReview: true, options: { mode: 'auto' } }).args, review);
  assert.deepEqual(buildChatLaunch('astra'), { program: 'codex', args: ['app-server'], env: {}, model: undefined });
});

test('every way of starting Claude removes every billing variable', () => {
  const launches = [buildLaunch('claude', 'new', 'x'), buildChatLaunch('claude'), buildResume('claude', 'id', false)];
  for (const { env } of launches) {
    for (const name of ['API_KEY', 'AUTH_TOKEN'].map((end) => `ANTHROPIC_${end}`)
      .concat(['BEDROCK', 'VERTEX', 'ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'MANTLE', 'GATEWAY'].map((end) => `CLAUDE_CODE_USE_${end}`))) {
      assert.equal(env[name], null, name);
    }
  }
});

test('chat options become arguments, and each mode has its permission mode', () => {
  const args = (options) => buildChatLaunch('claude', { options }).args;
  for (const [mode, flag] of [['ask', 'manual'], ['plan', 'plan'], ['edits', 'acceptEdits'], ['auto', 'auto'], [null, 'manual']]) {
    assert.deepEqual(args({ mode }).slice(-2), ['--permission-mode', flag]);
  }
  assert.deepEqual(args({ model: 'claude-opus-5-6[1m]', effort: 'xhigh' }).slice(-4), ['--model', 'claude-opus-5-6[1m]', '--effort', 'xhigh']);
});

test('refused modes and unsafe values are errors the user can read', () => {
  for (const agent of ['claude', 'astra']) {
    for (const mode of ['bypassPermissions', 'dontAsk', 'manual', 'other', 'danger-full-access']) {
      assert.throws(() => buildChatLaunch(agent, { options: { mode } }), /cannot use the mode/);
    }
    for (const model of ['--dangerously-skip-permissions', 'a b', 'x;y', '', 5]) {
      assert.throws(() => buildChatLaunch(agent, { options: { model } }), /cannot use the model/);
    }
  }
  assert.throws(() => checkOptions('claude', { effort: 'extreme' }), /Claude cannot use the effort "extreme"/);
  assert.throws(() => checkOptions('astra', { effort: '-x' }), /cannot use the effort/);
  assert.throws(() => checkOptions('astra', { mode: 'edits' }), /cannot use the mode/);
  assert.deepEqual(checkOptions('astra'), { model: null, effort: null, mode: 'ask' });
});

test('refuses too many, too large and unknown images', (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'images-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'a.png');
  fs.writeFileSync(file, 'x');
  const image = { path: file, mime: 'image/png' };
  assert.equal(checkImages(Array(5).fill(image)).length, 5);
  assert.throws(() => checkImages(Array(6).fill(image)), /At most 5 images/);
  assert.throws(() => checkImages([{ ...image, mime: 'image/svg+xml' }]), /not a PNG/);
  assert.throws(() => checkImages([{ ...image, path: folder }]), /cannot be read/);
  fs.truncateSync(file, 5 * 1024 * 1024 + 1);
  assert.throws(() => checkImages([image]), /a\.png is larger than 5 MB/);
});

const ACP = ['gemini', 'grok', 'copilot', 'cursor', 'qwen', 'kimi', 'vibe'];

test('every agent has a kind and branch prefixes, and all but two ask to be connected', () => {
  assert.deepEqual(Object.keys(AGENTS), ['claude', 'astra', 'gemini', 'grok', 'local', ...ACP.slice(2)]);
  for (const [id, agent] of Object.entries(AGENTS)) {
    assert.equal(agent.kind, { claude: 'claude', astra: 'codex', local: 'codex' }[id] || 'acp', id);
    assert.deepEqual(agent.prefixes, id === 'astra' ? ['codex', 'astra'] : [id]);
    assert.equal(agent.asksFirst, !['claude', 'astra'].includes(id), id);
    assert.equal(agentFor({ branch: `${id}/x` }), id);
  }
});

test('the program of an agent: the user\'s setting, or its usual name', () => {
  assert.equal(programFor('gemini'), 'agy');
  assert.equal(programFor('cursor', { programs: {} }), 'cursor-agent');
  assert.equal(programFor('gemini', { programs: { gemini: ' /x/agy ' } }), '/x/agy');
  for (const given of [' ', 5, null]) assert.equal(programFor('grok', { programs: { grok: given } }), 'grok');
  assert.equal(programFor('local', { codexPath: '/x/codex', programs: { local: '/y' } }), '/x/codex');
});

test('agents without a terminal get no terminal', () => {
  for (const agent of [...ACP, 'local']) {
    assert.throws(() => buildLaunch(agent, 'new', 'x'), /can only be used in a chat/);
    assert.throws(() => buildResume(agent, 'id', false), /can only be used in a chat/);
  }
});

test('the chat of the other agents starts their server, and they cannot review', () => {
  for (const agent of ACP) {
    const { program, args } = buildChatLaunch(agent);
    assert.deepEqual([program, args], [AGENTS[agent].program, AGENTS[agent].args]);
    assert.throws(() => buildChatLaunch(agent, { isReview: true }), /cannot be held to reading only/);
  }
  assert.deepEqual(buildChatLaunch('local'), {
    program: 'codex',
    args: ['app-server', ...[
      'model_provider="ollama"', 'model_context_window=32768', 'web_search="disabled"',
      ...['apps', 'plugins', 'multi_agent', 'image_generation', 'goals', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser']
        .map((feature) => `features.${feature}=false`),
    ].flatMap((one) => ['-c', one])],
    env: { CODEX_OSS_BASE_URL: null, CODEX_OSS_PORT: null }, isLocal: true,
  });
});

test('the other agents start without anything that looks like a key', (t) => {
  const keys = [
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'OPENAI_API_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_GENAI_USE_VERTEXAI', 'CLOUDSDK_CONFIG',
    'ANTHROPIC_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'MISTRAL_APIKEY', 'CLAUDE_CODE_USE_VERTEX', 'MY_AUTH_TOKEN',
    'OPENROUTER_KEY', 'GH_PAT', 'COPILOT_GITHUB_TOKEN', 'GITHUB_TOKEN', 'AWS_SESSION_TOKEN', 'DB_PASSWORD',
  ];
  const others = ['PATH', 'HOME', 'GNOME_KEYRING_CONTROL', 'KEYBOARD_LAYOUT', 'PATTERN', 'KEYBOARD', 'MONKEY', 'TOKENIZERS_PARALLELISM', 'SECRETARY', 'LANG', 'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME'];
  const before = process.env;
  t.after(() => { process.env = before; });
  process.env = Object.fromEntries([...keys, ...others].map((name) => [name, 'x']));
  const { env } = buildChatLaunch('gemini');
  for (const name of keys) assert.equal(env[name], null, name);
  for (const name of others) assert.equal(name in env, false, name);
});

test('a local model is never the one that decides what is safe', () => {
  assert.throws(() => checkOptions('local', { mode: 'auto' }), /mode/i);
  assert.equal(checkOptions('local', { mode: 'plan' }).mode, 'plan');
  assert.equal(checkOptions('astra', { mode: 'auto' }).mode, 'auto');
});

test('new branches of Codex begin with codex, those of the others with their id', () => {
  assert.deepEqual(['claude', 'astra', 'gemini'].map(prefixOf), ['claude', 'codex', 'gemini']);
});

test('the model of Codex: the new setting wins over the old one, and blanks are ignored', () => {
  for (const [settings, model] of [
    [{ codexModel: 'new', astraModel: 'old' }, 'new'], [{ codexModel: ' new ' }, 'new'], [{ codexModel: '', astraModel: 'old' }, 'old'],
    [{ codexModel: '  ' }, undefined], [{ astraModel: '  ' }, undefined], [{}, undefined],
  ]) {
    assert.equal(buildChatLaunch('astra', {}, settings).model, model, JSON.stringify(settings));
    assert.deepEqual(buildResume('astra', 'id', false, settings).args, ['resume', 'id', ...(model ? ['-m', model] : [])]);
  }
});

test('all the names a tab of Codex can have include the one from when it was called Astra', () => {
  assert.deepEqual(tabNamesOf('astra', '/x/shop'), ['Codex: shop', 'Astra: shop']);
  assert.deepEqual(tabNamesOf('astra', '/x/shop', true), ['Codex review: shop', 'Astra review: shop']);
  assert.deepEqual(tabNamesOf('claude', '/x/shop'), ['Claude: shop']);
});

test('the id of a Claude model is shown as people say it, and any other as it is', () => {
  const names = { 'claude-opus-5-6': 'Opus 5.6', 'claude-opus-5-6[1m]': 'Opus 5.6', 'claude-haiku-5-5-20261001': 'Haiku 5.5', 'claude-sonnet-6': 'Sonnet 6', 'claude-sonnet-4-20250514': 'Sonnet 4', 'gpt-5.5-codex': 'gpt-5.5-codex', opus: 'opus', 'claude-x': 'claude-x' };
  for (const [id, name] of Object.entries(names)) assert.equal(modelName(id), name, id);
});

test('no program ever hears of "Allow all": for them it is the mode that asks', () => {
  assert.deepEqual(forProgram({ mode: ALLOW_ALL, model: 'x' }), { mode: 'ask', model: 'x' });
  assert.deepEqual(forProgram({ mode: 'plan' }), { mode: 'plan' });
  for (const agent of Object.keys(AGENTS)) assert.throws(() => checkOptions(agent, { mode: ALLOW_ALL }), /cannot use the mode/);
});
