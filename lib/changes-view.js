'use strict';

// The changes that the panel shows: a list of files, and the diff of each one the user unfolds.

const { isUtf8 } = require('node:buffer');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { lineDiff } = require('./line-diff');

const MAX_FILES = 1000;
const MAX_BYTES = 1_000_000;
const MAX_LINES = 5000; // Of one diff.

/**
 * @param {string} title
 * @param {{path: string, status: string, note?: string}[]} files
 * @param {{before: (file: object) => Promise<Buffer>, after: (file: object) => Promise<Buffer>,
 *   openInEditor: () => any}} from  `before` is not asked for an added file, `after` not for a deleted one.
 */
function createView(title, files, from) {
  const shown = files.slice(0, MAX_FILES);
  const detail = files.length > MAX_FILES
    ? `The first ${MAX_FILES} of ${files.length} files. If most are new files made by a tool, add their folder to .gitignore.`
    : `${files.length} ${files.length === 1 ? 'file' : 'files'}`;
  return { id: crypto.randomUUID(), title, detail, files: shown, ...from };
}

const messageFor = ({ id, title, detail, files }) => ({
  type: 'changes', id, title, detail,
  files: files.map(({ path: file, status, note }) => ({ path: file, status, ...(note && { note }) })),
});

/** The file as it is on disk. A link is what it points to, and is never followed. */
async function readOnDisk(folder, file) {
  const full = path.join(folder, file);
  // Nor is a folder on the way to it, if that became a link to somewhere else.
  const [top, above] = await Promise.all([fs.realpath(folder), fs.realpath(path.dirname(full))]);
  if (above !== top && !above.startsWith(top + path.sep)) throw new Error('It is outside the task folder.');
  const stat = await fs.lstat(full);
  if (stat.isSymbolicLink()) return Buffer.from(await fs.readlink(full));
  if (!stat.isFile()) throw new Error('This is not a file.');
  if (stat.size > MAX_BYTES) return { isLarge: true };
  return fs.readFile(full);
}

const isText = (bytes) => isUtf8(bytes) && !bytes.includes(0);

/** { diff } or { note } for one file of the view. Undefined if the view does not have that file. */
async function diffFor(view, name) {
  const file = view.files.find((one) => one.path === name && !one.note);
  if (!file) return undefined;
  const nothing = Buffer.alloc(0);
  const [before, after] = await Promise.all([
    file.status === 'A' ? nothing : view.before(file),
    file.status === 'D' ? nothing : view.after(file),
  ]);
  if ([before, after].some((bytes) => bytes.isLarge || bytes.length > MAX_BYTES)) {
    return { note: 'This file is too large to show here.' };
  }
  if (!isText(before) || !isText(after)) return { note: 'This file is not text, so its changes cannot be shown here.' };
  const diff = lineDiff(before.toString(), after.toString());
  if (!diff) return { note: file.status === 'M' ? 'No line of the text changed. Its mode or the end of the file did.' : 'The file is empty.' };
  const lines = diff.split('\n');
  if (lines.length <= MAX_LINES) return { diff };
  return { diff: lines.slice(0, MAX_LINES).join('\n'), note: `The first ${MAX_LINES} of ${lines.length} lines.` };
}

module.exports = { createView, messageFor, diffFor, readOnDisk, MAX_BYTES };
