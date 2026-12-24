'use strict';

// The changes of a task as text for another agent: what changes-view.js shows the user, as a patch.
// Nothing here imports `vscode`.

const { diffFor } = require('./changes-view');

const KINDS = { A: 'new', M: 'changed', D: 'deleted' };
const NO_DIFF = 'A submodule, or a file whose name is not valid UTF-8. Its changes cannot be shown.';
const MORE = 40; // Room for the words that say how many names did not fit.

/** A file name may hold a line break, which would look like another line of the patch. */
const nameOf = (file) => file.path.replace(/[\p{Cc}\u2028\u2029]/gu, '?');

/** The line of a file in the list, and its whole part of the patch. */
async function entryFor(file, from) {
  const name = nameOf(file);
  let shown;
  try {
    // The panel's own rules for what is binary, too large or a link.
    shown = file.noDiff ? { note: NO_DIFF } : await diffFor({ files: [file], ...from }, file.path);
  } catch (error) {
    shown = { note: `This file cannot be read: ${error.message.split('\n')[0]}` };
  }
  const { diff, note } = shown;
  const count = (sign) => diff.split('\n').filter((line) => line.startsWith(sign)).length;
  const counts = diff ? ` +${count('+')} -${count('-')}${note ? ' or more' : ''}` : '';
  return {
    line: `${name} (${KINDS[file.status]})${counts}`,
    block: [`--- ${name} (${KINDS[file.status]})`, diff, note].filter(Boolean).join('\n'),
  };
}

/** Reads one file after another, and no more once the room is used up. */
async function read(files, from, most) {
  const entries = new Map();
  let used = 0;
  for (const file of files) {
    if (used >= most) break;
    const { line, block } = await entryFor(file, from);
    const fits = block.length <= most; // One that never fits is not kept.
    used += line.length + 1 + (fits ? block.length + 2 : 0);
    entries.set(file, { line, block: fits ? block : undefined });
  }
  return entries;
}

/** As many of `lines` as fit in `room`, each after `between`, then how many more there are. */
function fill(head, lines, count, between, room) {
  let text = head;
  let done = 0;
  for (const line of lines) {
    const next = `${done ? between : ''}${line}`;
    if (text.length + next.length + (done + 1 < count ? MORE : 0) > room) return `${text}${done ? between : ''}and ${count - done} more`;
    text += next;
    done += 1;
  }
  return text;
}

/**
 * The changes as text of at most `most` characters: all changed files with their numbers of added
 * and removed lines, then as many whole files as fit, smallest first, then the names of the others.
 * @param {{files: {path: string, status: 'A'|'M'|'D', noDiff?: true}[],
 *   before: (file: object) => Promise<Buffer>, after: (file: object) => Promise<Buffer>}} changes
 *   `before` is not asked for an added file, `after` not for a deleted one.
 */
async function changesText({ files, before, after }, most) {
  if (!files.length || most <= 0) return '';
  const entries = await read(files, { before, after }, most);

  function* listed() {
    for (const file of files) yield entries.get(file)?.line ?? `${nameOf(file)} (${KINDS[file.status]})`;
  }
  let text = fill('Changed files:\n', listed(), files.length, '\n', most);

  const taken = new Set();
  let room = most - text.length - `\n\nLeft out for lack of room: and ${files.length} more`.length;
  const smallest = [...entries].filter(([, { block }]) => block !== undefined).sort(([, a], [, b]) => a.block.length - b.block.length);
  // Without that reserve if everything fits, as then no name has to be told.
  if (smallest.length === files.length && smallest.reduce((sum, [, { block }]) => sum + block.length + 2, text.length) <= most) room = Infinity;
  for (const [file, { block }] of smallest) {
    if (block.length + 2 > room) break;
    text += `\n\n${block}`;
    room -= block.length + 2;
    taken.add(file);
  }

  if (taken.size < files.length) {
    function* leftOut() {
      for (const file of files) if (!taken.has(file)) yield nameOf(file);
    }
    text += fill('\n\nLeft out for lack of room: ', leftOut(), files.length - taken.size, ', ', most - text.length);
  }
  return text.slice(0, most); // For a `most` too small even for the headings.
}

module.exports = { changesText };
