'use strict';

// What goes into and comes out of a conversation: pictures, file names and the export.
// Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { visible } = require('../media/markdown');

const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SHOWN = 10; // Pictures a page is given at once: each is held in its memory.
const MAX_FOUND = 30;
const MAX_NOTED_LINE = 1000;
const FILE = /^[0-9a-f]{32}\.(png|jpg|gif|webp)$/;
const MIME = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** The kind of picture, told by its first bytes: a name or a claimed type proves nothing. */
function kindOf(bytes) {
  const starts = (hex) => bytes.subarray(0, hex.length / 2).toString('hex') === hex;
  if (starts('89504e470d0a1a0a')) return 'png';
  if (starts('ffd8ff')) return 'jpg';
  if (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6))) return 'gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return undefined;
}

/** Checks the pictures a page sent. Writes nothing. */
function readImages(images = []) {
  if (!Array.isArray(images)) throw new Error('The pictures could not be read.');
  if (images.length > MAX_IMAGES) throw new Error(`A message can have at most ${MAX_IMAGES} pictures.`);
  return images.map((image) => {
    const data = typeof image?.data === 'string' ? image.data : '';
    if (data.length > MAX_IMAGE_BYTES * 1.4) throw new Error('A picture is larger than 5 MB.');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error('A picture is larger than 5 MB.');
    const kind = kindOf(bytes);
    if (!kind) throw new Error('Only PNG, JPEG, GIF and WebP pictures can be sent.');
    return { name: String(image.name || `picture.${kind}`).slice(0, 100), kind, bytes };
  });
}

/** Writes pictures under names of our own. */
function saveImages(folder, images) {
  if (images.length) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return images.map(({ name, kind, bytes }) => {
    const file = `${crypto.randomBytes(16).toString('hex')}.${kind}`;
    fs.writeFileSync(path.join(folder, file), bytes, { mode: 0o600 });
    return { name, file, mime: MIME[kind] };
  });
}

/** Saved pictures in the form a page sends them in, to put them back into its message box. */
function asSent(folder, images) {
  return images.filter(({ file }) => FILE.test(file)).flatMap(({ name, file, mime }) => {
    try {
      return [{ name, mime, data: fs.readFileSync(path.join(folder, file)).toString('base64') }];
    } catch {
      return []; // The file is gone; the words are still worth having back.
    }
  });
}

/** Events as a page gets them: the newest pictures with their content, never with a file name. */
function withSources(folder, events) {
  let left = MAX_SHOWN;
  const source = ({ name, file }) => {
    if (left <= 0 || !FILE.test(file)) return { name };
    try {
      const data = fs.readFileSync(path.join(folder, file)).toString('base64');
      left -= 1;
      return { name, src: `data:${MIME[file.split('.').pop()]};base64,${data}` };
    } catch {
      return { name }; // The file is gone; the message is still worth showing.
    }
  };
  return events.toReversed()
    .map((event) => (event.images ? { ...event, images: event.images.map(source) } : event))
    .reverse();
}

/**
 * The files that fit what was typed: each part of it (between slashes or spaces) must be found in
 * the path, in that order. A hit in the file's own name, and at its start, counts most.
 */
function findFiles(files, query) {
  const parts = String(query).toLowerCase().split(/[\s/]+/).filter(Boolean);
  const score = (file) => {
    const lower = file.toLowerCase();
    let from = 0;
    for (const part of parts) {
      const at = lower.indexOf(part, from);
      if (at < 0) return undefined;
      from = at + part.length;
    }
    const last = parts.at(-1) || '';
    const name = lower.slice(lower.lastIndexOf('/') + 1);
    if (name === last) return 0;
    if (name.startsWith(last)) return 1;
    if (name.includes(last)) return 2;
    return lower.split('/').some((segment) => segment.startsWith(last)) ? 3 : 4;
  };
  return files
    .map((file) => ({ file, rank: score(file) }))
    .filter((found) => found.rank !== undefined)
    .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length || a.file.localeCompare(b.file))
    .slice(0, MAX_FOUND)
    .map((found) => found.file);
}

/**
 * The message for a note on a line of a diff. It begins with a fixed word, so that a note that begins
 * with "/", "$" or "-" is never a command. `side` is 'added', 'removed' or 'same'.
 */
function noteText({ path: file, line, side, content, text }) {
  // Neither the path nor the line can end where it stands.
  const oneLine = (value) => visible(value).replace(/\n/g, '\\n');
  const where = side === 'removed' ? `a removed line (${line} before the change)` : `line ${line}`;
  let code = oneLine(content);
  // Not cut in the middle of a character.
  if (code.length > MAX_NOTED_LINE) code = `${code.slice(0, MAX_NOTED_LINE).replace(/[\uD800-\uDBFF]$/, '')}…`;
  // A fence longer than any run of backticks in the line cannot be closed by it.
  const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) || []).map((run) => run.length + 1)));
  const sign = { added: '+', removed: '-', same: ' ' }[side];
  return `About @${oneLine(file).replace(/\t/g, '\\t')}, ${where}:\n\n${fence}\n${sign}${code}\n${fence}\n\n${text.trim()}`;
}

/** A question to the user and what was said to it. */
function questionText({ kind, title, markdown, questions = [], choices = [], choice, answers, text }) {
  const decision = choices.find((one) => one.id === choice)?.label || 'Not answered';
  const reason = text ? `\n\nReason: ${text}` : '';
  if (kind === 'question') {
    const answered = questions.map((q) => `- ${q.text} ${answers?.[q.id]?.join(', ') || '(not answered)'}`);
    return `**${title}**\n\n${answered.join('\n')}${reason}`;
  }
  if (kind === 'plan') return `**${title}**\n\n${markdown}\n\nAnswer: ${decision}${reason}`;
  return `- Asked: ${title}. Answer: ${decision}${reason}`;
}

/** The conversation as a Markdown document. */
function toMarkdown(events, { title, label }) {
  const parts = [`# ${title}`];
  let speaker;
  // Each part is under the name of the agent that wrote it.
  let writer = events.find((event) => event.type === 'agent')?.fromLabel ?? label;
  const say = (who, text) => {
    if (who !== speaker) parts.push(`## ${who}`);
    speaker = who;
    parts.push(text);
  };
  for (const event of events) {
    if (event.type === 'user') {
      say('You', [event.text, ...(event.images || []).map((image) => `(picture: ${image.name})`)].join('\n'));
    } else if (event.type === 'text' && event.text) say(writer, event.text);
    else if (event.type === 'tool') say(writer, `- ${event.title} (${event.status})`);
    else if (event.type === 'ask') say(writer, questionText(event));
    else if (event.type === 'notice') parts.push(`_${event.text}_`);
    else if (event.type === 'check') parts.push(`_${event.kind === 'setup' ? 'Setup' : 'Checks'}: ${event.status}._`);
    else if (event.type === 'changes') {
      const count = event.files.length + (event.more || 0);
      parts.push(`_${count} ${count === 1 ? 'file' : 'files'} changed: ${event.added} lines added, ${event.removed} removed._`);
    }
    else if (event.type === 'compact' && event.status === 'done') parts.push('_The conversation was summed up here to make room._');
    else if (event.type === 'agent') {
      parts.push(`_${event.text}_`);
      writer = event.label;
      speaker = undefined;
    }
  }
  return `${parts.join('\n\n')}\n`;
}

module.exports = { readImages, saveImages, asSent, withSources, findFiles, noteText, toMarkdown };
