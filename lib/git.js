'use strict';

// All Git access lives here. Nothing in this file imports `vscode`, so it can be tested alone.

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The only Git commands Agent Board may run, in the exact forms it uses. Anything that could push,
// merge, delete or overwrite work is refused here, whatever the calling code asks for.
const ANY = /^/;
const ALLOWED = [
  ['worktree', 'list', '--porcelain'],
  ['worktree', 'add', '--no-track', '-b', ANY, '--'],
  ['config', '--local', '-z', '--get-regexp'],
  ['config', '--local', /^branch\..+\.agentBoard(Agent|Base)$/],
  ['merge-base'],
  ['diff', '--name-status'],
  ['ls-files', '--others'],
  ['show', '--no-ext-diff'],
  ['status', '--porcelain'],
  ['rev-parse'],
];

function isAllowed(args) {
  // --output, which Git also accepts shortened, writes to a file.
  if (args.some((arg) => arg.startsWith('--o') && arg !== '--others')) return false;
  return ALLOWED.some((form) => form.every((want, i) =>
    (want instanceof RegExp ? want.test(args[i] ?? '') : want === args[i])));
}

class GitError extends Error {
  constructor(message, { exitCode, notARepo = false } = {}) {
    super(message);
    this.name = 'GitError';
    this.exitCode = exitCode;
    this.notARepo = notARepo;
  }
}

function gitEnv() {
  // GIT_OPTIONAL_LOCKS=0: a background read must not hold a lock an agent's commit needs. This
  // covers `git status`; see withIndexCopy() for `git diff`.
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  // Set when VS Code was started by Git itself (as the commit editor). They would point every
  // command below at the wrong repository.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  return env;
}

/** Turns a failed run into an error that says what happened. */
function toGitError(error, stderr, cwd, args) {
  if (error.code === 'ENOENT') {
    return new GitError(fs.existsSync(cwd) ? 'Git was not found on this computer.' : `Folder not found: ${cwd}`);
  }
  const reason = stderr.replace(/^Preparing worktree.*\n?/gm, '').trim();
  return new GitError(reason || `"git ${args[0]}" stopped with an error (${error.code}).`, {
    exitCode: error.code,
    notARepo: /not a git repository/i.test(stderr),
  });
}

/** Runs one allowed Git command in `cwd`, without a shell, and resolves with its stdout. */
function git(cwd, args, extraEnv = {}) {
  if (!isAllowed(args)) {
    return Promise.reject(new GitError(`Agent Board does not run "git ${args[0]}".`));
  }
  const options = { cwd, env: { ...gitEnv(), ...extraEnv }, maxBuffer: 64 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    execFile('git', args, options, (error, stdout, stderr) => {
      if (error) reject(toGitError(error, stderr, cwd, args));
      else resolve(stdout);
    });
  });
}

/** Like git(), but returns null when the command answers "no" (exit code 1). */
async function gitOrNull(cwd, args) {
  try {
    return await git(cwd, args);
  } catch (error) {
    if (error.exitCode === 1) return null;
    throw error;
  }
}

const splitNul = (text) => text.split('\0').filter(Boolean);

/** Parses `git worktree list --porcelain -z`: fields end in NUL, entries end in an extra NUL. */
function parseWorktrees(output) {
  return output.split('\0\0').filter(Boolean).map((record) => {
    const entry = { path: '', branch: null, bare: false, detached: false, prunable: false };
    for (const field of splitNul(record)) {
      const space = field.indexOf(' ');
      const key = space === -1 ? field : field.slice(0, space);
      const value = space === -1 ? '' : field.slice(space + 1);
      if (key === 'worktree') entry.path = value;
      else if (key === 'branch') entry.branch = value.replace(/^refs\/heads\//, '');
      else if (key === 'bare' || key === 'detached' || key === 'prunable') entry[key] = true;
    }
    return entry;
  });
}

const listWorktrees = async (cwd) => parseWorktrees(await git(cwd, ['worktree', 'list', '--porcelain', '-z']));

/** Whether the branch exists and has at least one commit. */
const hasCommits = async (cwd, branch) =>
  (await gitOrNull(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])) !== null;

// ---------------------------------------------------------------------------------------------
// Tasks

/** Reads the agent and base branch stored for every branch, as Map<branch, {agent, base}>. */
async function readStored(cwd) {
  const output = await gitOrNull(cwd, [
    'config', '--local', '-z', '--get-regexp', '^branch\\..*\\.agentboard(agent|base)$',
  ]);
  const stored = new Map();
  for (const item of splitNul(output || '')) {
    const newline = item.indexOf('\n');
    // Git lowercases the last part of the key but keeps the branch name exactly as written.
    const match = /^branch\.(.*)\.agentboard(agent|base)$/s.exec(item.slice(0, newline));
    if (!match) continue;
    const entry = stored.get(match[1]) || {};
    entry[match[2]] = item.slice(newline + 1);
    stored.set(match[1], entry);
  }
  return stored;
}

/**
 * Returns the main folder and every task. `cwd` may be the main folder or any task folder.
 * @returns {Promise<{main: object, tasks: {folder: string, branch: string, agent?: string, base?: string}[]}>}
 */
async function listTasks(cwd) {
  const [main, ...others] = await listWorktrees(cwd);
  const stored = await readStored(cwd);
  const tasks = others
    .filter((w) => w.branch && !w.bare && !w.detached && !w.prunable)
    .map((w) => ({ folder: w.path, branch: w.branch, ...stored.get(w.branch) }));
  return { main, tasks };
}

/** `name` is 'Agent' or 'Base'. */
const storeForBranch = (cwd, branch, name, value) =>
  git(cwd, ['config', '--local', `branch.${branch}.agentBoard${name}`, value]);

const storeAgent = (cwd, branch, agent) => storeForBranch(cwd, branch, 'Agent', agent);

// ---------------------------------------------------------------------------------------------
// Creating a task

/** Turns a task name into something safe for both a branch and a folder name. May return ''. */
function slugify(name) {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 50)
    .replace(/^-+|-+$/g, '');
}

async function hasUncommitted(folder) {
  // The option matters: a user can set Git up to leave new files out of `git status`.
  return (await git(folder, ['status', '--porcelain', '--untracked-files=normal', '-z'])) !== '';
}

/** Whether anything is at this path, including a link that leads nowhere. */
const isTaken = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** The branch new tasks start from: the one checked out in the main folder. */
async function startingBranch(main) {
  if (main.bare) throw new GitError('This repository is bare: it has no main folder to start a task from.');
  if (!main.branch) throw new GitError('The main folder is not on a branch. Switch it to one first.');
  if (!(await hasCommits(main.path, main.branch))) {
    throw new GitError(`The branch "${main.branch}" has no commits yet. Make a first commit, then try again.`);
  }
  return main.branch;
}

/** The branch and folder a new task would get. Changes nothing; throws if either is taken. */
async function planTask(main, agent, name) {
  const base = await startingBranch(main);
  const slug = slugify(name);
  if (!slug) throw new GitError('Use at least one letter (a-z) or number in the task name.');
  const branch = `${agent}/${slug}`;
  const folder = path.join(path.dirname(main.path), `${path.basename(main.path)}-${slug}`);
  if (await hasCommits(main.path, branch)) {
    throw new GitError(`The branch "${branch}" already exists. Choose another task name.`);
  }
  if (await hasCommits(main.path, agent)) {
    throw new GitError(`A branch called "${agent}" exists, so Git cannot create "${branch}". Rename that branch first.`);
  }
  if (isTaken(folder)) {
    throw new GitError(`The folder "${folder}" already exists. Choose another task name.`);
  }
  const known = await listWorktrees(main.path);
  if (known.some((w) => w.path === folder)) {
    throw new GitError(`Git still remembers a deleted task at "${folder}". Choose another name, or run "git worktree prune" first.`);
  }
  return { branch, folder, base };
}

/** Creates the branch and folder for a new task, and remembers its agent and base branch. */
async function createTask(main, agent, name) {
  const { branch, folder, base } = await planTask(main, agent, name);
  try {
    // --no-track: the task must not be set up to push to wherever the base branch pushes.
    await git(main.path, ['worktree', 'add', '--no-track', '-b', branch, '--', folder, `refs/heads/${base}`]);
    await storeAgent(main.path, branch, agent);
    await storeForBranch(main.path, branch, 'Base', base);
  } catch (error) {
    error.message += await describeLeftovers(main, branch, folder);
    throw error;
  }
  return { folder, branch, agent, base };
}

/** What a failed createTask() left behind, as a sentence to add to its error, or ''. */
async function describeLeftovers(main, branch, folder) {
  const left = [
    (await hasCommits(main.path, branch)) && `the branch "${branch}"`,
    isTaken(folder) && `the folder "${folder}"`,
  ].filter(Boolean);
  if (!left.length) return '';
  return ` The task was only partly created. Agent Board never deletes anything, so this is still there: ${left.join(' and ')}.`;
}

// ---------------------------------------------------------------------------------------------
// What a task changed

/**
 * Finds the commit a task started from. Worktrees made by hand have no stored base, so the main
 * folder's current branch is used for them.
 */
async function startCommit(task, main) {
  const base = task.base || main.branch;
  if (!base) throw new GitError('Cannot tell which branch this task started from.');
  if (!(await hasCommits(task.folder, base))) {
    throw new GitError(`The branch this task started from ("${base}") no longer exists.`);
  }
  const commit = await gitOrNull(task.folder, ['merge-base', `refs/heads/${base}`, 'HEAD']);
  if (!commit) throw new GitError(`This task shares no history with "${base}".`);
  return commit.trim();
}

/**
 * Lets `read` use a temporary copy of the folder's index. `git diff` ignores GIT_OPTIONAL_LOCKS
 * (seen in Git 2.56.1): it can lock and rewrite the index, which would make an agent's commit fail
 * if both happened at once. With a copy, the agent's index is never locked.
 */
async function withIndexCopy(folder, read) {
  const index = (await git(folder, ['rev-parse', '--git-path', 'index'])).replace(/\n$/, '');
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agent-board-index-'));
  try {
    const copy = path.join(temp, 'index');
    try {
      const original = path.resolve(folder, index);
      const { atime, mtime } = await fs.promises.stat(original);
      await fs.promises.copyFile(original, copy);
      // Git compares this date with each file's to spot edits made just after the index was
      // written. With a newer date on the copy, such an edit would be missed.
      await fs.promises.utimes(copy, atime, mtime);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error; // No index yet is the same as an empty one.
    }
    return await read({ GIT_INDEX_FILE: copy });
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

/**
 * Combines the NUL-separated output of `diff --name-status` and of `ls-files --others` into one
 * sorted list.
 */
function toFileList(diff, untracked) {
  const files = new Map();
  const fields = splitNul(diff);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i];
    // Anything that is not a plain add or delete (type change, conflict) has two sides to compare.
    files.set(fields[i + 1], status === 'A' || status === 'D' ? status : 'M');
  }
  for (const file of splitNul(untracked)) {
    if (file.endsWith('/')) continue; // Another Git repository inside the folder, not this task's work.
    // Removed from Git but still on disk: Git reports it as deleted and untracked. It has two sides.
    files.set(file, files.get(file) === 'D' ? 'M' : 'A');
  }
  return [...files].map(([file, status]) => ({ path: file, status })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/**
 * Everything the task changed since it started: committed, uncommitted and untracked.
 * @returns {Promise<{commit: string, files: {path: string, status: 'A'|'M'|'D'}[]}>}
 */
async function listChanges(task, main) {
  const commit = await startCommit(task, main);
  const diffArgs = ['diff', '--name-status', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', commit, '--'];
  const [diff, untracked] = await Promise.all([
    withIndexCopy(task.folder, (env) => git(task.folder, diffArgs, env)),
    git(task.folder, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return { commit, files: toFileList(diff, untracked) };
}

/** A file's content as it was in `commit`. */
function readOriginal(folder, commit, file) {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return Promise.reject(new GitError('Not a commit id.'));
  return git(folder, ['show', '--no-ext-diff', '--no-textconv', `${commit}:${file}`]);
}

module.exports = {
  git, parseWorktrees, listTasks, storeAgent, slugify, startingBranch, planTask, createTask, hasUncommitted,
  listChanges, readOriginal,
};
