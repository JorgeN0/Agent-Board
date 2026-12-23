'use strict';

// Copies of a task's files, so that the user can go back to how they were before a message.
//
// A checkpoint is a commit that belongs to no branch. A ref under refs/agent-board/ keeps Git from
// throwing it away. Nothing the agent can see changes: not its index, not HEAD, not a branch.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, GitError, DIFF, splitNul, withIndexCopy, toFileList } = require('./git-run');

const MAX_NEW_BYTES = 200 * 1024 * 1024;
const KEEP = 50;

const AUTHOR = {
  GIT_AUTHOR_NAME: 'Agent Board', GIT_AUTHOR_EMAIL: 'agent-board@localhost',
  GIT_COMMITTER_NAME: 'Agent Board', GIT_COMMITTER_EMAIL: 'agent-board@localhost',
};

/** Settings for one command: run none of the project's hooks, and leave submodules alone. */
function quietly() {
  const count = Number(process.env.GIT_CONFIG_COUNT) || 0;
  const settings = [['core.hooksPath', os.devNull], ['submodule.recurse', 'false']];
  const env = { GIT_CONFIG_COUNT: String(count + settings.length) };
  settings.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${count + i}`] = key;
    env[`GIT_CONFIG_VALUE_${count + i}`] = value;
  });
  return env;
}

/** Where the checkpoints of a folder are kept. The folder's path decides, as it does for a task. */
function refsOf(folder) {
  const name = path.basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
  return `refs/agent-board/${name}-${crypto.createHash('sha256').update(folder).digest('hex').slice(0, 12)}/`;
}

/** The checkpoints of a folder, oldest first. `cwd` may be any folder of the repository. */
async function list(cwd, folder) {
  const output = await git(cwd, ['for-each-ref', '--format=%(refname) %(objectname)', refsOf(folder)]);
  return output.split('\n').filter(Boolean).map((line) => {
    const [ref, id] = line.split(' ');
    return { ref, id };
  });
}

/**
 * New files that Git does not ignore. The names are kept as raw bytes (latin1), because a name does
 * not have to be UTF-8. Other Git repositories inside the folder end in a slash and are left out.
 */
async function newFiles(folder) {
  const output = await git(folder, ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'latin1' });
  return splitNul(output).filter((name) => !name.endsWith('/'));
}

async function isTooBig(folder, names) {
  const sizes = await Promise.all(names.map(async (name) => {
    const file = Buffer.concat([Buffer.from(`${folder}${path.sep}`), Buffer.from(name, 'latin1')]);
    try {
      return (await fs.promises.lstat(file)).size;
    } catch {
      return 0; // Gone again already.
    }
  }));
  return sizes.reduce((sum, size) => sum + size, 0) > MAX_NEW_BYTES;
}

const TOO_BIG = 'The new files in this folder are together over 200 MB.';

/** Stores all files as they are now, and lets `use` work with the result and the index made for it. */
async function snapshot(folder, use) {
  const names = await newFiles(folder);
  if (await isTooBig(folder, names)) throw Object.assign(new GitError(TOO_BIG), { tooBig: true });
  return withIndexCopy(folder, async ({ env }) => {
    const options = { env: { ...quietly(), ...env } };
    await git(folder, ['add', '--update'], options);
    if (names.length) {
      const input = names.map((name) => `${name}\0`).join('');
      await git(folder, ['update-index', '--add', '--remove', '-z', '--stdin'], { ...options, input, encoding: 'latin1' });
    }
    return use((await git(folder, ['write-tree'], options)).trim(), options);
  });
}

async function save(folder, tree) {
  const env = { ...quietly(), ...AUTHOR };
  const id = (await git(folder, ['commit-tree', tree, '-m', 'Agent Board checkpoint'], { env })).trim();
  await git(folder, ['update-ref', `${refsOf(folder)}${Date.now()}-${id.slice(0, 8)}`, id], { env });
  await drop(folder, (await list(folder, folder)).slice(0, -KEEP));
  return id;
}

async function drop(cwd, checkpoints) {
  for (const { ref } of checkpoints) await git(cwd, ['update-ref', '-d', ref], { env: quietly() });
}

/** Saves the files as they are now. @returns {Promise<{id: string} | {skipped: string}>} */
async function checkpoint(folder) {
  try {
    return { id: await snapshot(folder, (tree) => save(folder, tree)) };
  } catch (error) {
    if (error.tooBig) return { skipped: error.message };
    throw error;
  }
}

/** Every folder above a path: 'a/b/c' gives 'a' and 'a/b'. */
const foldersAbove = (file) => file.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/** Whether nothing is at this path, and no file is where one of its folders must go. */
function isFree(file) {
  try {
    fs.lstatSync(file);
    return false;
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

/** The first ignored file that would be lost if `wanted` came back, or undefined. Git would overwrite it. */
async function ignoredInTheWay(folder, wanted) {
  if (!wanted.length) return undefined;
  const output = await git(folder, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  const folders = new Set(); // Ignored folders, and every folder with something ignored in it.
  const taken = new Set(); // Ignored files.
  for (const entry of splitNul(output)) {
    const name = entry.replace(/\/$/, '');
    (name === entry ? taken : folders).add(name);
    for (const above of foldersAbove(name)) folders.add(above);
  }
  return wanted.find((file) => {
    if (taken.has(file) || folders.has(file)) return true;
    const above = foldersAbove(file);
    if (above.some((name) => taken.has(name))) return true;
    return above.some((name) => folders.has(name)) && !isFree(path.join(folder, file));
  });
}

const compare = async (folder, from, to) => toFileList(await git(folder, [...DIFF, from, to, '--']), '');

/**
 * Makes the files equal to a checkpoint, after saving them as they are now. Commits stay, and so
 * does everything Git ignores.
 * @returns {Promise<{saved: string, files: string[]}>} the checkpoint made first, and what changed
 */
async function restore(folder, id) {
  if (!(await list(folder, folder)).some((known) => known.id === id)) {
    throw new GitError(`This copy of the files is gone. Agent Board keeps the last ${KEEP} of each task.`);
  }
  return snapshot(folder, async (tree, options) => {
    const changes = await compare(folder, tree, id);
    const blocked = await ignoredInTheWay(folder, changes.filter((file) => file.status === 'A').map((file) => file.path));
    if (blocked) throw new GitError(`Nothing was undone. "${blocked}" would be overwritten, and no copy of it can be saved because Git ignores it now. Move it away first.`);
    const saved = await save(folder, tree);
    try {
      // Goes from exactly `saved` to `id`. Git first checks every file, and changes none of them if
      // one was edited after it was saved.
      await git(folder, ['read-tree', '-m', '-u', saved, id], options);
    } catch (error) {
      const untouched = /would be (overwritten|removed)|not uptodate|would lose/i.test(error.message);
      throw Object.assign(new GitError(untouched
        ? `Nothing was undone, because a file was changed just now. Try again. Git says: ${error.message}`
        : `The files were only partly changed back. A copy of them from before is saved. Git says: ${error.message}`), { saved });
    }
    return { saved, files: changes.map((file) => file.path) };
  }).catch((error) => {
    if (error.tooBig) error.message = `Nothing was undone, because no copy of the present files can be saved first. ${TOO_BIG}`;
    throw error;
  });
}

/** What changed in the folder since a checkpoint, in the form of listChanges(). */
const changesSince = (folder, id) =>
  snapshot(folder, async (tree) => ({ commit: id, files: await compare(folder, id, tree) }));

/** What is different between two folders of one repository. 'A' means: only in the second. */
const differences = (folderA, folderB) =>
  snapshot(folderA, (treeA) => snapshot(folderB, (treeB) => compare(folderA, treeA, treeB)));

/** Drops all checkpoints of a folder that was removed. */
const forget = async (cwd, folder) => drop(cwd, await list(cwd, folder));

module.exports = { checkpoint, restore, changesSince, differences, forget };
