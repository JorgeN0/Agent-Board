'use strict';

// Commits what a task has not committed, only after the user saw it and pressed the button. Nothing
// is amended, forced or pushed. What goes in is exactly the files that were shown.

const fs = require('node:fs');
const path = require('node:path');
const { git, gitOrNull, GitError, splitNul, withIndexCopy } = require('./git-run');
const { filesTree, filesBetween } = require('./checkpoints');
const { isBusy, branchOf, unwatchedFile } = require('./finish');

const HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
// Files that often hold a password or a key. Only a warning: the user decides.
const PRIVATE = /^(\.env(\..*)?|.*\.pem|id_.*|.*\.key|credentials.*)$/i;
const UNMERGED = /^(DD|AU|UD|UA|DU|AA|UU) /;
const CHANGED = 'The files changed since you looked. Nothing was committed. This is how they are now.';

const refuse = (code, reason) => ({ ok: false, code, reason });
const headOf = async (folder) => (await git(folder, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
const headTree = async (folder) => (await git(folder, ['rev-parse', '--verify', 'HEAD^{tree}'])).trim();

/** The branch, commit and files of a folder, as one thing that can be compared later. */
async function commitState(folder) {
  const [branch, head] = [await branchOf(folder), await headOf(folder)];
  return { branch, head, tree: await filesTree(folder) };
}

const isSame = (a, b) => a.branch === b.branch && a.head === b.head && a.tree === b.tree;

async function hooksOf(folder) {
  const found = [];
  for (const name of HOOKS) {
    const file = path.resolve(folder, (await git(folder, ['rev-parse', '--git-path', `hooks/${name}`])).replace(/\n$/, ''));
    try {
      fs.accessSync(file, fs.constants.X_OK);
      found.push(name);
    } catch { /* There is none. */ }
  }
  return found;
}

/** Git may guess a name from the computer. Only what the user set counts. */
async function hasIdentity(folder) {
  for (const [key, ...names] of [['user.name', 'GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME'], ['user.email', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']]) {
    if (names.every((name) => process.env[name])) continue;
    if (!(await gitOrNull(folder, ['config', '--get', key]))?.trim()) return false;
  }
  return true;
}

async function obstacle(main, task) {
  if (path.resolve(main.path) === path.resolve(task.folder)) return refuse('main', 'This is the main folder of the project. Agent Board only commits in a task.');
  const branch = await branchOf(task.folder);
  if (branch === 'HEAD') return refuse('detached', 'The task folder is not on a branch (detached HEAD). Switch it back to its branch first.');
  if (branch !== task.branch) return refuse('changed', `This task is no longer on the branch "${task.branch}". Open Changes again.`);
  if (branch === (task.base || main.branch) || branch === main.branch) {
    return refuse('base', `The task folder is on "${branch}", the branch tasks start from. Agent Board only commits on the task's own branch.`);
  }
  if (await isBusy(task.folder)) return refuse('busy', 'A merge, rebase or similar is not finished in this task. Finish it first.');
  const status = splitNul(await git(task.folder, ['status', '--porcelain', '--untracked-files=normal', '-z']));
  if (status.some((line) => UNMERGED.test(line))) return refuse('unmerged', 'Some files still have a conflict. Solve it first.');
  const unwatched = await unwatchedFile(task.folder);
  if (unwatched) return refuse('unwatched', `Git was told not to look at "${unwatched}", so it cannot be shown what a commit would hold. Commit in a terminal.`);
  // `git add -A` would put it in as a link to a repository nobody else has.
  const nested = splitNul(await git(task.folder, ['ls-files', '--others', '--exclude-standard', '-z'])).find((name) => name.endsWith('/'));
  if (nested) return refuse('nested', `"${nested}" is another Git repository inside the task folder. Move it away, or add it to .gitignore, first.`);
  if (!await hasIdentity(task.folder)) {
    return refuse('identity', 'Git does not know your name and email yet. Set them once in a terminal:\ngit config --global user.name "Your Name"\ngit config --global user.email "you@example.com"');
  }
  return null;
}

/** Whether the task can be committed as `shown`, and what to say about it. Changes nothing. */
async function commitCheck(main, task, shown) {
  const found = await obstacle(main, task);
  if (found) return found;
  if (!isSame(await commitState(task.folder), shown)) return refuse('stale', CHANGED);
  const files = await filesBetween(task.folder, shown.head, shown.tree);
  if (!files.length) return refuse('nothing', 'There is nothing to commit. Changes inside a submodule are committed there.');
  return {
    ok: true,
    files: files.length,
    privates: files.filter((file) => file.status === 'A' && PRIVATE.test(path.posix.basename(file.path))).map((file) => file.path),
    hooks: await hooksOf(task.folder),
    isSigned: (await gitOrNull(task.folder, ['config', '--bool', '--get', 'commit.gpgsign']))?.trim() === 'true',
  };
}

/**
 * Commits everything, if it is still what the user saw. The work is done on a copy of the index while
 * Git's own lock is held on the real one, so a failure leaves what was staged as it was.
 * @returns {Promise<{files: number, hooks: string[], byHook: boolean}>}
 */
async function commit(main, task, shown, message) {
  const check = await commitCheck(main, task, shown);
  if (!check.ok) throw new GitError(check.reason);
  const { folder } = task;
  const index = path.resolve(folder, (await git(folder, ['rev-parse', '--git-path', 'index'])).replace(/\n$/, ''));
  const lock = `${index}.lock`;
  try {
    fs.closeSync(fs.openSync(lock, 'wx'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new GitError('Something else is using Git in this folder right now. Nothing was committed. Try again in a moment.');
  }
  try {
    await withIndexCopy(folder, async (options) => {
      await git(folder, ['add', '-A'], options);
      const tree = (await git(folder, ['write-tree'], options)).trim();
      // With the lock held, nothing else can switch the branch or commit from here on.
      if (tree !== shown.tree || await branchOf(folder) !== shown.branch || await headOf(folder) !== shown.head) throw new GitError(CHANGED);
      let failure;
      try {
        await git(folder, ['commit', '--quiet', `--message=${message}`], options);
      } catch (error) {
        failure = error;
      }
      // HEAD says whether a commit was made, whatever Git answered.
      if (await headOf(folder) === shown.head) {
        const changed = await filesTree(folder) !== shown.tree;
        const why = (failure?.message || 'No commit was made.').slice(-800);
        throw new GitError(`Nothing was committed, and what you had staged is as before.${changed ? ' A hook changed files in the folder.' : ''} Git says: ${why}`);
      }
      const made = options.env.GIT_INDEX_FILE;
      const { atime, mtime } = fs.statSync(made);
      fs.copyFileSync(made, lock);
      fs.utimesSync(lock, atime, mtime); // Git compares this date with the files'.
      fs.renameSync(lock, index);
    });
  } finally {
    fs.rmSync(lock, { force: true });
  }
  return { files: check.files, hooks: check.hooks, byHook: await headTree(folder) !== shown.tree };
}

module.exports = { commitState, commitCheck, commit };
