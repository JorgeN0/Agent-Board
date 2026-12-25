'use strict';

// Remembers conversations, in memory and on disk, so that the page can be drawn again.
// Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transcript = require('../media/transcript');

const MAX_SAVED = 1000;
const MAX_TITLE = 60;
const MAX_LINE = 120; // Of what a chat does now, as the list shows it.
const HEAD_BYTES = 4096; // Enough for the first line of a file, which is all a list needs.
const OLD = '0'; // The id of the one conversation that version 0.2.0 saved.
const ID = /^([0-9a-f]{12}|0)$/;
const OF_A_TURN = ['user', 'agent', 'thinking', 'text', 'tool', 'plan', 'compact']; // The entries that are part of one.
const KEPT = [
  'title', 'at', 'options', 'modelInUse', 'effortInUse', 'unread', 'fork', 'undoNote', 'own', 'modeUsed', 'queue',
  'sessions', 'handover', 'lastTurn', 'reached',
];

const CLOSERS = ' \t*_`~)]}"\'’”»'; // What may stand after the question mark of a line.

/** The question the last answer ends with, if it does: its last line that says something. */
function questionAtEnd(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const { type, text } = entries[i];
    if (type === 'user') return undefined;
    if (type !== 'text') continue;
    const last = String(text).trim().split('\n').at(-1).trim();
    let end = last.length; // Not a pattern: a long line of marks would make one slow.
    while (end && CLOSERS.includes(last[end - 1])) end -= 1;
    return /[?？]/.test(last[end - 1] || '') ? last : undefined;
  }
  return undefined;
}

/**
 * What goes on, found from the end of the conversation: it is not copied. `mayHaveAsked`: the last
 * turn ended by itself, so a question at its end waits for the user.
 */
function doing({ asks, entries, busy, helpers }, isSending, mayHaveAsked) {
  const line = (kind, text) => {
    const one = String(text).replace(/\s+/g, ' ').trim();
    return { line: one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 1)}…` : one, kind };
  };
  const [ask] = asks;
  if (ask) return line('ask', `Asks: ${ask.title}`);
  if (isSending) return line('think', 'Thinking');
  if (!busy) {
    if (helpers.some((one) => one.background && one.status === 'running')) return line('helpers', 'Helpers go on');
    const question = mayHaveAsked && questionAtEnd(entries);
    return question ? line('asked', `Asked: ${question}`) : {};
  }
  const tool = entries.findLast((entry) => entry.type === 'tool' && entry.status === 'running');
  if (tool) return line('tool', tool.title || 'Using a tool');
  const last = entries.findLast((entry) => OF_A_TURN.includes(entry.type));
  // After a tool nobody knows yet whether words or another tool come next.
  return last?.type === 'text' ? line('write', 'Writing the answer') : line('think', 'Thinking');
}

function createLog(saved = [], id = crypto.randomBytes(6).toString('hex')) {
  const state = transcript.create();
  const add = (event) => { transcript.apply(state, event); };
  saved.forEach(add);
  return {
    id,
    add,
    /** The events that draw this conversation again. */
    events: (most = Infinity) => transcript.toEvents(state, most),
    sessionId: () => state.session?.id,
    isBusy: () => state.busy,
    /** Whether helpers go on without a turn: files may be written although no turn is under way. */
    inBackground: () => state.helpers.some((one) => one.background && one.status === 'running'),
    openAsks: () => transcript.openAsks(state),
    /** `isSending`: a message is on its way to the program. `inTeam`: the team goes on, so nobody is asked. */
    live(isSending, inTeam) {
      const helpers = state.helpers.filter((one) => one.status === 'running').length;
      return { ...doing(state, isSending, !inTeam && this.lastTurn === 'done'), ...(helpers && { helpers }) };
    },
    /** Closes everything that was still going on when the program ended. */
    settle: () => transcript.settle(state),
  };
}

// ---------------------------------------------------------------------------------------------
// On disk: a file for each conversation, and one that names the last one used

function baseFor(storage, { folder, agent, isReview }) {
  const name = crypto.createHash('sha256').update(JSON.stringify([folder, agent, Boolean(isReview)])).digest('hex');
  return path.join(storage, name.slice(0, 32));
}

const fileFor = (base, id) => (id === OLD ? `${base}.json` : `${base}-${id}.json`);

// A task can be deleted and another one made with the same name. Its folder is then a newer one.
const madeAt = (folder) => fs.statSync(folder, { throwIfNoEntry: false })?.birthtimeMs;

// Written under another name first, so a crash cannot leave half a file.
function write(file, text) {
  fs.writeFileSync(`${file}.new`, text, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

function titleOf(events) {
  const first = events.find((event) => event.type === 'user');
  if (!first) return undefined;
  return String(first.text).trim().split('\n')[0].slice(0, MAX_TITLE) || 'Pictures';
}

const countMessages = (events) => events.filter((event) => event.type === 'user').length;

function saveLog(storage, chat, log) {
  const made = madeAt(chat.folder);
  if (made === undefined) return;
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  const base = baseFor(storage, chat);
  const events = log.events(MAX_SAVED);
  log.title ??= titleOf(events);
  // An empty conversation needs no file, only to be the one that is shown next time.
  // A chosen mode is kept too: after a reload the chat must not be one that asks less.
  if (log.queue?.length || (log.options?.mode ?? 'ask') !== 'ask' || events.some((event) => event.type !== 'busy')) {
    const head = { made, messages: countMessages(log.events()), ...Object.fromEntries(KEPT.map((key) => [key, log[key]])) };
    write(fileFor(base, log.id), `{"head":${JSON.stringify(head)},\n"events":${JSON.stringify(events)}}`);
  }
  write(`${base}.last`, log.id);
}

function lastId(base) {
  try {
    const id = fs.readFileSync(`${base}.last`, 'utf8');
    if (ID.test(id)) return id;
  } catch { /* Nothing was saved since version 0.2.0. */ }
  return OLD;
}

/** A saved conversation (the last one used, unless `id` says which), or null when there is none. */
function loadLog(storage, chat, id) {
  try {
    const base = baseFor(storage, chat);
    const wanted = id ?? lastId(base);
    if (!ID.test(wanted)) return null;
    const file = fileFor(base, wanted);
    const { head, made = head?.made, events } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (made !== madeAt(chat.folder)) return null;
    const log = createLog(events, wanted);
    for (const key of KEPT) if (head?.[key] !== undefined) log[key] = head[key];
    log.at ??= fs.statSync(file).mtimeMs;
    return log;
  } catch {
    return null; // Nothing saved, or not readable: the same as no conversation.
  }
}

/** What a list shows about one file. Reads only its first line, except for files of version 0.2.0. */
function readHead(file) {
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const text = buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, HEAD_BYTES, 0));
    const end = text.indexOf('\n');
    if (text.startsWith('{"head":') && end > 0) return JSON.parse(text.slice('{"head":'.length, end - 1));
  } finally {
    fs.closeSync(handle);
  }
  const { head, made, events } = JSON.parse(fs.readFileSync(file, 'utf8'));
  return head || { made, title: titleOf(events), at: fs.statSync(file).mtimeMs, messages: countMessages(events) };
}

/** Every saved conversation of this agent about this task, newest first. */
function listLogs(storage, chat) {
  const base = baseFor(storage, chat);
  const name = path.basename(base);
  const made = madeAt(chat.folder);
  let files;
  try {
    files = fs.readdirSync(storage);
  } catch {
    return [];
  }
  return files.flatMap((file) => {
    const found = file.startsWith(name) && /^(?:-([0-9a-f]{12}))?\.json$/.exec(file.slice(name.length));
    if (!found) return [];
    try {
      const head = readHead(path.join(storage, file));
      // One that only has a message set for later must not be lost either.
      if (head.made !== made || (!head.messages && !head.queue?.some((item) => item.at || item.due))) return [];
      return [{ id: found[1] || OLD, title: head.title || 'Conversation', at: head.at, messages: head.messages }];
    } catch {
      return []; // One damaged file must not hide the others.
    }
  }).sort((a, b) => b.at - a.at);
}

module.exports = { createLog, saveLog, loadLog, listLogs };
