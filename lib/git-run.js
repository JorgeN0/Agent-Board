'use strict';

// Runs Git. Every Git command of Agent Board goes through git() below. Nothing here imports `vscode`.

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ANY = /^/;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const CHECKPOINTS = /^refs\/agent-board\/[a-z0-9-]+\/$/;
const CHECKPOINT = /^refs\/agent-board\/[a-z0-9-]+\/[0-9a-f-]+$/;
const END = Symbol('end'); // Nothing may follow. Without it, more arguments are allowed.

// The only Git commands Agent Board may run, in the exact forms it uses. Anything else is refused,
// whatever the calling code asks for. Nothing here can push, and nothing here can force.
const ALLOWED = [
  ['worktree', 'list', '--porcelain'],
  ['worktree', 'add', '--no-track', '-b', ANY, '--'],
  ['config', '--local', '-z', '--get-regexp'],
  ['config', '--local', /^branch\..+\.agentBoard(Agent|Base)$/],
  ['merge-base'],
  ['diff', '--raw'],
  ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', COMMIT, COMMIT, '--', END],
  ['ls-files', '--others'],
  ['ls-files', '-v', '-z', END],
  ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z', END],
  ['show', '--no-ext-diff'],
  ['cat-file', '-s'],
  ['status', '--porcelain'],
  ['rev-parse'],
  ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads/', END],
  ['rev-list', '--count', ANY, END],
  ['rev-list', '--left-right', '--count', ANY, END],

  // Checkpoints: see lib/checkpoints.js.
  ['add', '--update', END],
  ['update-index', '--add', '--remove', '-z', '--stdin', END],
  ['update-index', '--force-remove', '-z', '--stdin', END],
  ['check-ignore', '--no-index', '-z', '--stdin', END],
  ['write-tree', END],
  ['read-tree', '-m', '-u', COMMIT, COMMIT, END],
  ['commit-tree', COMMIT, '-m', ANY, END],
  ['for-each-ref', '--format=%(refname) %(objectname)', CHECKPOINTS, END],
  ['update-ref', CHECKPOINT, COMMIT, END],
  ['update-ref', '-d', CHECKPOINT, END],

  // Committing a task, only after the user confirmed it: see lib/commit.js. Never amended.
  ['config', '--get', /^user\.(name|email)$/, END],
  ['config', '--bool', '--get', 'commit.gpgsign', END],
  ['add', '-A', END],
  ['commit', '--quiet', /^--message=/, END],

  // Finishing a task, only after the user confirmed it: see lib/finish.js.
  ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', COMMIT, COMMIT, END],
  ['merge', '--no-ff', '--commit', '--no-squash', '--no-autostash', '-m', ANY, COMMIT, END],
  ['merge', '--abort', END],
  ['worktree', 'remove', '--', ANY, END],
  ['branch', '-d', '--', ANY, END],
];

// These read or write an index, and `read-tree` also files. They only ever get a copy of the
// agent's index, which withIndexCopy() makes.
const NEEDS_INDEX_COPY = ['add', 'update-index', 'write-tree', 'read-tree', 'commit'];

function isAllowed(args, env = {}) {
  // --output, which Git also accepts shortened, writes to a file.
  if (args.some((arg) => arg.startsWith('--o') && arg !== '--others')) return false;
  if (NEEDS_INDEX_COPY.includes(args[0]) && !env.GIT_INDEX_FILE) return false;
  return ALLOWED.some((form) => form.every((want, i) => {
    if (want === END) return args.length === i;
    return want instanceof RegExp ? want.test(args[i] ?? '') : want === args[i];
  }));
}

class GitError extends Error {
  constructor(message, { exitCode, notARepo = false, output = '' } = {}) {
    super(message);
    this.name = 'GitError';
    this.exitCode = exitCode;
    this.notARepo = notARepo;
    this.output = output;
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
function toGitError(error, { stdout, stderr }, cwd, args) {
  if (error.code === 'ENOENT') {
    return new GitError(fs.existsSync(cwd) ? 'Git was not found on this computer.' : `Folder not found: ${cwd}`);
  }
  const reason = stderr.replace(/^Preparing worktree.*\n?/gm, '').trim();
  return new GitError(reason || `"git ${args[0]}" stopped with an error (${error.code}).`, {
    exitCode: error.code,
    notARepo: /not a git repository/i.test(stderr),
    output: stdout,
  });
}

// Loading a long task list needs many Git commands. Running them all at once would slow down the
// whole computer, so the rest wait for their turn.
const MAX_RUNNING = 4;
const waiting = [];
let running = 0;

async function takeTurn(work) {
  if (running < MAX_RUNNING) running += 1;
  else await new Promise((resolve) => { waiting.push(resolve); });
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next(); // Hands over the turn, so `running` stays the same.
    else running -= 1;
  }
}

/** Runs one allowed Git command in `cwd`, without a shell, and resolves with its stdout. */
function git(cwd, args, { env = {}, encoding = 'utf8', input = '' } = {}) {
  if (!isAllowed(args, env)) {
    return Promise.reject(new GitError(`Agent Board does not run "git ${args[0]}".`));
  }
  const options = { cwd, encoding, env: { ...gitEnv(), ...env }, maxBuffer: 64 * 1024 * 1024 };
  return takeTurn(() => new Promise((resolve, reject) => {
    const child = execFile('git', args, options, (error, stdout, stderr) => {
      if (error) reject(toGitError(error, { stdout: String(stdout), stderr: String(stderr) }, cwd, args));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {}); // Git stopped before it read everything. Its exit code says why.
    child.stdin.end(input, encoding === 'buffer' ? undefined : encoding);
  }));
}

/** Like git(), but returns null when the command answers "no" (exit code 1). */
async function gitOrNull(cwd, args, options) {
  try {
    return await git(cwd, args, options);
  } catch (error) {
    if (error.exitCode === 1) return null;
    throw error;
  }
}

// Compares files without running a program that the project may have set up for it.
const DIFF = ['diff', '--raw', '--no-renames', '--no-ext-diff', '--no-textconv', '-z'];

const splitNul = (text) => text.split('\0').filter(Boolean);

async function hasUncommitted(folder) {
  // The option matters: a user can set Git up to leave new files out of `git status`.
  return (await git(folder, ['status', '--porcelain', '--untracked-files=normal', '-z'])) !== '';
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
    return await read({ env: { GIT_INDEX_FILE: copy } });
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
}

const SUBMODULE = '160000'; // The file mode Git uses for one.

/**
 * Combines the NUL-separated output of `diff --raw` and of `ls-files --others` into one list:
 * first what changed in files Git knows, then new files, each in Git's order (by path).
 */
function toFileList(diff, untracked) {
  const files = new Map();
  const fields = splitNul(diff);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , letter] = fields[i].slice(1).split(' ');
    // Anything that is not a plain add or delete (type change, conflict) has two sides to compare.
    const status = letter === 'A' || letter === 'D' ? letter : 'M';
    files.set(fields[i + 1], { status, isSubmodule: oldMode === SUBMODULE || newMode === SUBMODULE });
  }
  for (const file of splitNul(untracked)) {
    if (file.endsWith('/')) continue; // Another Git repository inside the folder, not this task's work.
    // Removed from Git but still on disk: Git reports it as deleted and untracked. It has two sides.
    files.set(file, { status: files.get(file)?.status === 'D' ? 'M' : 'A' });
  }
  return [...files].map(([file, { status, isSubmodule }]) => {
    // U+FFFD stands for bytes that are not UTF-8: the real name is lost, so the file cannot be opened.
    const noDiff = isSubmodule || file.includes('\uFFFD');
    return { path: file, status, ...(noDiff && { noDiff }) };
  });
}

module.exports = { git, gitOrNull, GitError, COMMIT, DIFF, splitNul, hasUncommitted, withIndexCopy, toFileList };
