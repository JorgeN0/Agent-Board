'use strict';

// Remembers a conversation, in memory and on disk, so that the page can be drawn again.
// Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const transcript = require('../media/transcript');

const MAX_SAVED = 1000;

function createLog(saved = []) {
  const state = transcript.create();
  const add = (event) => { transcript.apply(state, event); };
  saved.forEach(add);
  return {
    add,
    /** The events that draw this conversation again. */
    events: (most = Infinity) => transcript.toEvents(state, most),
    sessionId: () => state.session?.id,
    isBusy: () => state.busy,
    openAsks: () => transcript.openAsks(state),
    /** Closes everything that was still going on when the program ended. */
    settle: () => transcript.settle(state),
  };
}

// ---------------------------------------------------------------------------------------------
// On disk: the last conversation for each task, agent and role

function fileFor(storage, { folder, agent, isReview }) {
  const name = crypto.createHash('sha256').update(JSON.stringify([folder, agent, Boolean(isReview)])).digest('hex');
  return path.join(storage, `${name.slice(0, 32)}.json`);
}

// A task can be deleted and another one made with the same name. Its folder is then a newer one.
const madeAt = (folder) => fs.statSync(folder, { throwIfNoEntry: false })?.birthtimeMs;

function saveLog(storage, chat, log) {
  const made = madeAt(chat.folder);
  if (made === undefined || !log.sessionId()) return;
  fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
  const file = fileFor(storage, chat);
  // Written under another name first, so a crash cannot leave half a file.
  fs.writeFileSync(`${file}.new`, JSON.stringify({ made, events: log.events(MAX_SAVED) }), { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
}

/** The saved conversation, or null when there is none that can be continued. */
function loadLog(storage, chat) {
  try {
    const { made, events } = JSON.parse(fs.readFileSync(fileFor(storage, chat), 'utf8'));
    const log = createLog(events);
    return made === madeAt(chat.folder) && log.sessionId() ? log : null;
  } catch {
    return null; // Nothing saved, or not readable: the same as no conversation.
  }
}

module.exports = { createLog, saveLog, loadLog };
