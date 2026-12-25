'use strict';

// Merging a finished task and removing it. The caller asks the user first. Everything is checked
// here again right before it happens, and nothing uses force: if Git refuses, the work stays.

const fs = require('node:fs');
const path = require('node:path');
const { git, gitOrNull, GitError, DIFF, splitNul, hasUncommitted, toFileList } = require('./git-run');
const { forget, ignoredInTheWay } = require('./checkpoints');

const refuse = (code, reason) => ({ ok: false, code, reason });

// The files Git keeps while one of these is not finished.
const UNDER_WAY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];

async function isBusy(folder) {
  const output = await git(folder, ['rev-parse', ...UNDER_WAY.flatMap((name) => ['--git-path', name])]);
  return output.split('\n').filter(Boolean).some((file) => fs.existsSync(path.resolve(folder, file)));
}

const commitOf = async (folder, name) => (await git(folder, ['rev-parse', '--verify', `${name}^{commit}`])).trim();

/** The branch a folder is on now. What the caller knows may be out of date. */
const branchOf = async (folder) =>
  (await git(folder, ['rev-parse', '--symbolic-full-name', 'HEAD'])).trim().replace(/^refs\/heads\//, '');

/** What stands in the way of both merging and removing, or null. */
async function obstacle(main, task, base) {
  if (path.resolve(main.path) === path.resolve(task.folder)) {
    return refuse('main', 'This is the main folder of the project, not a task.');
  }
  if (await branchOf(task.folder) !== task.branch) {
    return refuse('changed', `This task is no longer on the branch "${task.branch}". Refresh the list and look again.`);
  }
  if (await branchOf(main.path) !== base) {
    // A task can start from any branch, so "switch to it" is not always possible.
    if (await gitOrNull(main.path, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]) === null) {
      return refuse('baseGone', `The branch this task started from ("${base}") no longer exists, so Agent Board cannot tell where the task belongs. Merge or remove it yourself, in a terminal.`);
    }
    return refuse('mainElsewhere', `The task started from "${base}", but the main folder is not on that branch now. Switch it to "${base}" first.`);
  }
  if (await isBusy(task.folder) || await isBusy(main.path)) {
    return refuse('busy', 'A merge, rebase or similar is not finished yet in the task folder or the main folder. Finish it first.');
  }
  if (await hasUncommitted(task.folder)) {
    return refuse('uncommitted', 'The task has changes that are not committed yet.');
  }
  return null;
}

/** Tries a merge without touching a file: its result, and the files Git cannot combine. */
async function tryMerge(folder, ours, theirs) {
  try {
    const output = await git(folder, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]);
    return { tree: splitNul(output)[0], conflicts: [] };
  } catch (error) {
    if (error.exitCode === 1) return { conflicts: splitNul(error.output).slice(1) };
    if (error.exitCode === 129) throw new GitError('Merging from Agent Board needs Git 2.38 or newer.');
    throw error;
  }
}

function nameSome(files) {
  const shown = files.slice(0, 5).join(', ');
  return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown;
}

/** Whether a task can be merged into the branch it started from. Changes nothing. */
async function mergeCheck(main, task) {
  const base = task.base || main.branch;
  const found = await obstacle(main, task, base);
  if (found) return found;
  if (await hasUncommitted(main.path)) {
    return refuse('mainDirty', 'The main folder has changes that are not committed yet. Commit them first, so that nothing gets mixed up.');
  }
  const ours = await commitOf(main.path, 'HEAD');
  const commit = await commitOf(task.folder, 'HEAD');
  const commits = Number(await git(main.path, ['rev-list', '--count', `${ours}..${commit}`]));
  if (!commits) return refuse('nothing', `Everything in this task is already in "${base}".`);
  const { tree, conflicts } = await tryMerge(main.path, ours, commit);
  if (conflicts.length) {
    return refuse('conflict', `"${base}" and this task changed the same lines in ${nameSome(conflicts)}. Ask the agent to merge "${base}" into its branch and solve this first.`);
  }
  const files = toFileList(await git(main.path, [...DIFF, ours, tree, '--']), '');
  const lost = await ignoredInTheWay(main.path, files.filter((file) => file.status === 'A').map((file) => file.path));
  if (lost) {
    return refuse('overwrites', `The merge would overwrite "${lost}" in the main folder. Git ignores that file there, so what is in it now is saved nowhere else. Move or rename it first.`);
  }
  return { ok: true, base, commit, commits, files: files.length };
}

/** Merges the task's commit that the user agreed to into the main folder. */
async function merge(main, task, commit) {
  const check = await mergeCheck(main, task);
  if (!check.ok) throw new GitError(check.reason);
  if (check.commit !== commit) throw new GitError('The task got a new commit in the meantime. Nothing was merged. Look at the changes again first.');
  const before = await commitOf(main.path, 'HEAD');
  const message = `Merge branch '${task.branch}'`;
  try {
    await git(main.path, ['merge', '--no-ff', '--commit', '--no-squash', '--no-autostash', '-m', message, commit]);
  } catch (error) {
    throw new GitError(`${await stepBack(main, before)} Git says: ${error.message}`);
  }
}

/** Ends a merge that failed half-way. Says how the main folder is afterwards. */
async function stepBack(main, before) {
  try {
    if (await isBusy(main.path)) await git(main.path, ['merge', '--abort']);
    if (await commitOf(main.path, 'HEAD') === before && !(await hasUncommitted(main.path))) {
      return 'The merge did not work. The main folder is as it was before.';
    }
  } catch { /* The sentence below is right for this too. */ }
  return 'The merge did not work, and the main folder is not as it was before. Look at it in Source Control.';
}

/**
 * A file that Git was told not to look at ("assume unchanged" or "skip worktree"), or undefined.
 * Changes in it show up nowhere. In a sparse checkout such files are not on disk, which is fine.
 */
async function unwatchedFile(folder) {
  const entries = splitNul(await git(folder, ['ls-files', '-v', '-z']));
  return entries.filter((entry) => /^[a-zS] /.test(entry)).map((entry) => entry.slice(2))
    .find((file) => fs.existsSync(path.join(folder, file)));
}

/** Whether a task can be removed without losing anything but ignored files. Changes nothing. */
async function removalCheck(main, task) {
  const base = task.base || main.branch;
  const found = await obstacle(main, task, base);
  if (found) return found;
  const commit = await commitOf(task.folder, 'HEAD');
  if ((await gitOrNull(main.path, ['merge-base', '--is-ancestor', commit, `refs/heads/${base}`])) === null) {
    return refuse('unmerged', `This task has commits that are not in "${base}" yet.`);
  }
  const unwatched = await unwatchedFile(task.folder);
  if (unwatched) {
    return refuse('unwatched', `Git was told not to look at "${unwatched}" in this task, so nobody can tell whether it holds work that would be lost. Look at it yourself, then remove the task in a terminal.`);
  }
  const ignored = await git(task.folder, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  return { ok: true, base, commit, ignored: splitNul(ignored) };
}

/** Removes a task's folder, branch and checkpoints. `shown` is what the user saw and agreed to. */
async function removeTask(main, task, shown) {
  const check = await removalCheck(main, task);
  if (!check.ok) throw new GitError(check.reason);
  if (check.commit !== shown.commit || check.ignored.join('\0') !== shown.ignored.join('\0')) {
    throw new GitError('The task folder changed in the meantime. Nothing was removed. Try again to see what is in it now.');
  }
  await git(main.path, ['worktree', 'remove', '--', task.folder]);
  try {
    await git(main.path, ['branch', '-d', '--', task.branch]);
  } catch (error) {
    throw new GitError(`The folder is removed, but the branch "${task.branch}" is still there. Git says: ${error.message}`);
  }
  await forget(main.path, task.folder);
}

/**
 * How a task stands next to the branch it started from. `uncommitted` counts files, also each one in
 * a new folder. `ahead` and `behind` are null if unknown.
 */
async function health(task) {
  const status = await git(task.folder, ['status', '--porcelain', '--untracked-files=all']);
  const uncommitted = status.split('\n').filter(Boolean).length;
  if (!task.base) return { uncommitted, ahead: null, behind: null };
  try {
    const counts = await git(task.folder, ['rev-list', '--left-right', '--count', `refs/heads/${task.base}...HEAD`]);
    const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
    return { uncommitted, ahead, behind };
  } catch {
    return { uncommitted, ahead: null, behind: null }; // The base branch is gone.
  }
}

module.exports = { health, mergeCheck, merge, removalCheck, removeTask, isBusy, branchOf, unwatchedFile };
