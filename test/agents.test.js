'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { agentFor, buildChatLaunch, buildLaunch, buildResume, programExists, taskPrompt, reviewPrompt, tabName } = require('../lib/agents');

test('exact arguments for each agent and action', () => {
  const args = (agent, action) => {
    const { program, args: list } = buildLaunch(agent, action, 'PROMPT');
    return [program, ...list];
  };
  assert.deepEqual(args('claude', 'new'), ['claude', 'PROMPT']);
  assert.deepEqual(args('claude', 'continue'), ['claude', '--continue']);
  assert.deepEqual(args('claude', 'review'), ['claude', '--permission-mode', 'plan', 'PROMPT']);
  assert.deepEqual(args('astra', 'new'), ['codex', '-m', 'gpt-6.3-astra', 'PROMPT']);
  assert.deepEqual(args('astra', 'continue'), ['codex', 'resume', '--last', '-m', 'gpt-6.3-astra']);
  assert.deepEqual(args('astra', 'review'), ['codex', '-m', 'gpt-6.3-astra', '-s', 'read-only', 'PROMPT']);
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
    '--permission-prompt-tool', 'stdio', '--disallowedTools',
  ];
  const claude = buildChatLaunch('claude');
  assert.deepEqual([claude.program, ...claude.args], ['claude', ...base, 'AskUserQuestion', '--verbose']);
  assert.equal(claude.env.ANTHROPIC_API_KEY, null);
  assert.deepEqual(buildChatLaunch('claude', { resume: 'abc' }).args.slice(-2), ['--resume', 'abc']);
  assert.deepEqual(buildChatLaunch('claude', { isReview: true }).args, [
    ...base, 'AskUserQuestion,ExitPlanMode,Edit,Write,NotebookEdit', '--verbose', '--permission-mode', 'plan',
  ]);
  assert.deepEqual(buildChatLaunch('astra'), { program: 'codex', args: ['app-server'], env: {}, model: 'gpt-6.3-astra' });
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
