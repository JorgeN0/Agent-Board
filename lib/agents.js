'use strict';

// Decides which program to start, with which arguments. Nothing here imports `vscode` or starts
// anything, so the exact arguments can be tested.

const fs = require('node:fs');
const path = require('node:path');

const AGENTS = {
  claude: { label: 'Claude', tool: 'Claude Code', prefixes: ['claude'], pathSetting: 'claudePath' },
  astra: { label: 'Astra', tool: 'Codex', prefixes: ['astra', 'codex'], pathSetting: 'codexPath' },
};

// Each of these makes Claude Code bill something other than the signed-in subscription.
// See "authentication precedence" at https://code.claude.com/docs/en/authentication
const BILLING_VARIABLES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
];

const DEFAULTS = { claudePath: 'claude', codexPath: 'codex', astraModel: 'gpt-6.3-astra' };

const isAgent = (id) => Object.hasOwn(AGENTS, id);
const otherAgent = (id) => (id === 'claude' ? 'astra' : 'claude');

/** The stored agent, or a guess from the branch prefix, or null when there is nothing to go on. */
function agentFor(task) {
  if (isAgent(task.agent)) return task.agent;
  const prefix = task.branch.includes('/') ? task.branch.split('/')[0].toLowerCase() : '';
  return Object.keys(AGENTS).find((id) => AGENTS[id].prefixes.includes(prefix)) || null;
}

/** "claude/fix-login" -> "fix-login". Branches made by hand keep their full name. */
function shortName({ branch }) {
  const [prefix, ...rest] = branch.split('/');
  const known = Object.values(AGENTS).some((a) => a.prefixes.includes(prefix));
  return known && rest.length ? rest.join('/') : branch;
}

// Both prompts start with a fixed word, so a description that begins with "-" can never be read
// as an option by the program.
function taskPrompt({ name, description, branch, folder }) {
  const details = (description || '').trim();
  return [
    `Task: ${name}`,
    details || 'No description was given. Ask what is wanted before you change anything.',
    [
      'Rules:',
      '- Read AGENTS.md first if there is one.',
      `- Work only in this folder (${folder}) and on this branch (${branch}).`,
      '- Commit your work locally. Never push.',
      // After a full restart VS Code starts saved terminals again with their original arguments, so
      // the agent can receive this same prompt twice.
      '- If this task already looks done or under way in this folder, stop and ask before you continue: VS Code may have reopened this tab and sent this message again.',
    ].join('\n'),
  ].join('\n\n');
}

function reviewPrompt({ branch, commit }) {
  return [
    `Review: the work on branch ${branch}, in this folder.`,
    [
      `The work started from commit ${commit}. Review everything that changed since then:`,
      `- committed and uncommitted changes: git diff ${commit}`,
      '- new files Git does not track yet: git status --short --untracked-files=all',
    ].join('\n'),
    [
      'Rules:',
      '- Read AGENTS.md first if there is one.',
      '- This is a review only. Do not edit, create or delete files, do not commit, and never push.',
      '- List the problems you find, most severe first, each with its file and line.',
      '- If you find no problems, say so.',
    ].join('\n'),
  ].join('\n\n');
}

const withoutBilling = () => Object.fromEntries(BILLING_VARIABLES.map((name) => [name, null]));

const setting = (settings, key) => (settings[key] || '').trim() || DEFAULTS[key];

/** The program to start for an agent: the user's setting, or its usual name. */
const programFor = (agent, settings = {}) => setting(settings, AGENTS[agent].pathSetting);

/**
 * Builds the program, arguments and environment changes for one tab.
 * @param {'claude'|'astra'} agent
 * @param {'new'|'continue'|'review'} action
 * @param {string} [prompt] not used by 'continue'
 * @returns {{program: string, args: string[], env: Record<string, null>}} a null in env means "remove"
 */
function buildLaunch(agent, action, prompt, settings = {}) {
  const program = programFor(agent, settings);
  if (agent === 'claude') {
    const args = {
      new: [prompt],
      continue: ['--continue'],
      review: ['--permission-mode', 'plan', prompt],
    }[action];
    return { program, args, env: withoutBilling() };
  }
  const model = ['-m', setting(settings, 'astraModel')];
  const args = {
    new: [...model, prompt],
    continue: ['resume', '--last', ...model],
    review: [...model, '-s', 'read-only', prompt],
  }[action];
  return { program, args, env: {} };
}

// In the chat panel Claude asks its questions as normal text, because the panel has no form for them.
const CHAT_DENIED = ['AskUserQuestion'];
const REVIEW_DENIED = [...CHAT_DENIED, 'ExitPlanMode', 'Edit', 'Write', 'NotebookEdit'];

/**
 * Builds the program, arguments and environment changes for the chat panel, where the program talks
 * JSON instead of drawing a terminal screen. Codex gets its model, folder and limits as messages.
 * @param {{isReview?: boolean, resume?: string}} options `resume` is the id of an earlier conversation
 */
function buildChatLaunch(agent, { isReview = false, resume } = {}, settings = {}) {
  const program = programFor(agent, settings);
  if (agent === 'astra') return { program, args: ['app-server'], env: {}, model: setting(settings, 'astraModel') };
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--disallowedTools', (isReview ? REVIEW_DENIED : CHAT_DENIED).join(','),
    '--verbose',
    ...(isReview ? ['--permission-mode', 'plan'] : []),
    ...(resume ? ['--resume', resume] : []),
  ];
  return { program, args, env: withoutBilling() };
}

/** Continues one particular conversation in a terminal, where the chat panel left it. */
function buildResume(agent, id, isReview, settings = {}) {
  const program = programFor(agent, settings);
  if (agent === 'claude') {
    return { program, args: [...(isReview ? ['--permission-mode', 'plan'] : []), '--resume', id], env: withoutBilling() };
  }
  const model = ['-m', setting(settings, 'astraModel')];
  return { program, args: ['resume', id, ...model, ...(isReview ? ['-s', 'read-only'] : [])], env: {} };
}

/** Where a path really leads, also when its end does not exist yet. */
function realPath(file, links = 0) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    const parent = path.dirname(file);
    if (parent === file) return file;
    try { // A link to something that does not exist yet still decides where a write goes.
      if (links < 40) return realPath(path.resolve(realPath(parent), fs.readlinkSync(file)), links + 1);
    } catch {} // Not a link.
    return path.join(realPath(parent, links), path.basename(file));
  }
}

/** How to show a path an agent names: relative inside the task folder, the whole real path outside. */
function placeOf(file, folder) {
  const name = String(file ?? '');
  // Not path.resolve: it would drop a ".." before the link in front of it is followed.
  const real = realPath(path.isAbsolute(name) ? name : `${folder}${path.sep}${name}`);
  const relative = path.relative(realPath(folder), real);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return { path: outside ? real : relative || '.', outside };
}

const OUTSIDE = 'Outside the task folder';

/** Whether a program can be started: a full path, or a name found in one of the PATH folders. */
function programExists(program, searchPath = process.env.PATH || '') {
  if (process.platform === 'win32') return true; // Different rules there; leave it to VS Code.
  const candidates = program.includes('/')
    ? [program]
    : searchPath.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, program));
  return candidates.some((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * The name of a task's tab, also used to find the tab again after a window reload. It uses the
 * folder and not the branch, because an agent may switch branches while it works.
 */
function tabName(agent, folder, isReview = false) {
  return `${AGENTS[agent].label}${isReview ? ' review' : ''}: ${path.basename(folder)}`;
}

module.exports = {
  AGENTS, otherAgent, agentFor, shortName, taskPrompt, reviewPrompt, programFor, buildLaunch,
  buildChatLaunch, buildResume, programExists, tabName, placeOf, OUTSIDE,
};
