'use strict';

// Two VS Code windows can have the same project open, and neither knows about the other's agents.
// A small file per folder says that an agent works there. Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BEAT = 30_000; // How often the file is renewed while the agent works.
const STALE = 4 * BEAT; // An older file was left behind by a window that crashed.

// How many holders this window has per file. One program may still be ending when the next one
// starts, and the first must not give away what the second holds.
const held = new Map();
const reserved = new Map(); // folder -> why, once for each reservation
const CHANGING = 'The files of this task are being changed right now. Try again in a moment.';

function fileFor(storage, { folder, isReview, isApp }) {
  // An app that runs has a mark of its own: it keeps no agent out of the folder.
  const about = [folder, Boolean(isReview), ...(isApp ? ['app'] : [])];
  const name = crypto.createHash('sha256').update(JSON.stringify(about)).digest('hex');
  return path.join(storage, `${name.slice(0, 32)}.lock`);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Whether another window has an agent in this folder. Reviews are counted separately. */
function isTaken(storage, about) {
  const file = fileFor(storage, about);
  try {
    const owner = Number(fs.readFileSync(file, 'utf8'));
    // Signal 0 to process 0 would reach this window's own group, so an empty file counts as nobody.
    return owner > 0 && owner !== process.pid && isAlive(owner) && Date.now() - fs.statSync(file).mtimeMs < STALE;
  } catch {
    return false; // No file, so nobody.
  }
}

/** Marks the folder as taken by this window. Returns a function that gives it free again. */
function take(storage, about) {
  const file = fileFor(storage, about);
  const write = () => {
    try {
      fs.mkdirSync(storage, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, String(process.pid), { mode: 0o600 });
    } catch { /* A disk that cannot be written to is no reason to refuse work. */ }
  };
  write();
  held.set(file, (held.get(file) || 0) + 1);
  const timer = setInterval(write, BEAT);
  timer.unref();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    clearInterval(timer);
    held.set(file, held.get(file) - 1);
    if (held.get(file)) return;
    held.delete(file);
    try {
      if (!isTaken(storage, about)) fs.rmSync(file, { force: true });
    } catch { /* As above. */ }
  };
}

/**
 * Keeps every agent out of a folder while its files are changed (undo, merge, removal) or a command of
 * the user runs there: holds both locks against other windows, and marks the folder for this one, with
 * the sentence that says why. Returns a function that ends it.
 */
function reserve(storage, folder, why = CHANGING) {
  const locks = [false, true].map((isReview) => take(storage, { folder, isReview }));
  reserved.set(folder, [...reserved.get(folder) || [], why]);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    locks.forEach((release) => release());
    const rest = reserved.get(folder);
    rest.splice(rest.indexOf(why), 1);
    if (!rest.length) reserved.delete(folder);
  };
}

const isReserved = (folder) => reserved.has(folder);
/** Why, or undefined when it is not reserved. */
const reasonFor = (folder) => reserved.get(folder)?.[0];

module.exports = { isTaken, take, reserve, isReserved, reasonFor };
