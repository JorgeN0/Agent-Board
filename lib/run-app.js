'use strict';

// "Run app", the third command of the user: it goes on until it is stopped, one for a task. It does not
// hold the folder, so that an agent may work meanwhile. Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { withoutKeys } = require('./agents');
const folderLock = require('./folder-lock');
const { childEnv } = require('./json-process');
const throttle = require('./throttle');
const userCommand = require('./user-command');

const MAX_APPS = 4;
const MAX_LINES = 200;
const MAX_CHARS = 64 * 1024;
const GAP = 250; // At most four updates a second.

const apps = new Map(); // task folder -> the run, also after it ended, until the next one

const lastLines = (text) => text.split('\n').slice(-MAX_LINES - 1).join('\n');

/**
 * The first address of this computer that the output names, or ''. It has to be written out, with a
 * port: a name before an "@", or one that only looks like this computer, gets no button.
 */
function addressIn(text) {
  for (const [found] of text.matchAll(/https?:\/\/[^\s"'`<>]+/gi)) {
    const address = found.replace(/[.,;:!?)\]}*]+$/, '');
    if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}([/?#]|$)/i.test(address)) continue;
    if (/^[\x21-\x7e]+$/.test(address) && address.length < 2000 && URL.canParse(address)) return address;
  }
  return '';
}

const isRunning = (folder) => apps.get(folder)?.status === 'running';

/** What the card of a task shows, or null. */
function describe(folder) {
  const app = apps.get(folder);
  if (!app) return null;
  const { id, command, status, note, output, url, began, ended } = app;
  return {
    id, command, status, note, output: app.child && status === 'running' ? lastLines(app.child.output()) : output,
    url: status === 'running' ? url : '', seconds: Math.round(((ended || Date.now()) - began) / 1000),
  };
}

/** Why the folder must not be removed or changed back, or undefined. Also asks about other windows. */
function inTheWay(storage, folder) {
  if (isRunning(folder)) return 'Stop the app first. It runs in this task, and its card in the chat has Stop.';
  if (folderLock.isTaken(storage, { folder, isApp: true })) return 'Stop the app first. Another VS Code window runs one in this task.';
}

/**
 * Starts the command in a task's folder. `onStatus` hears of the start and the end, `onOutput` of
 * what it prints. Returns the promise of the end.
 */
function start({ storage, folder, command, onStatus, onOutput, grace }) {
  if (isRunning(folder) || folderLock.isTaken(storage, { folder, isApp: true })) throw new Error('The app of this task runs already.');
  if ([...apps.keys()].filter(isRunning).length >= MAX_APPS) throw new Error(`At most ${MAX_APPS} apps run at once. Stop one first.`);
  // Not while the folder is removed or changed back, here or in another window.
  if (folderLock.isReserved(folder)) throw new Error(folderLock.reasonFor(folder));
  if ([false, true].every((isReview) => folderLock.isTaken(storage, { folder, isReview }))) {
    throw new Error('Another VS Code window is working in this task. Try again when it is done.');
  }
  if (!fs.existsSync(folder)) throw new Error('The folder of this task is gone.');
  const commands = userCommand.parse(command);
  if (!commands.length) throw new Error('There is no command to run.');

  const release = folderLock.take(storage, { folder, isApp: true });
  const app = { id: crypto.randomUUID(), command, status: 'running', note: '', output: '', url: '', began: Date.now() };
  apps.set(folder, app);
  const safely = (tell) => {
    try {
      tell?.();
    } catch (error) {
      console.error(error); // A card that cannot be shown must not end the run.
    }
  };
  const tell = throttle(() => {
    if (apps.get(folder) !== app) return;
    // Only whole lines: half of a port would be another address.
    if (!app.url && app.status === 'running') {
      const output = app.child.output();
      app.url = addressIn(output.slice(0, output.lastIndexOf('\n') + 1));
    }
    safely(onOutput);
  }, GAP);
  const finish = (result) => {
    release();
    Object.assign(app, { note: '', ...result, output: lastLines(result.output || ''), ended: Date.now(), child: undefined });
    safely(onStatus);
  };
  app.child = userCommand.run(commands, {
    cwd: folder, env: childEnv(withoutKeys()), limit: 0, keep: MAX_CHARS, onData: tell, ...(grace !== undefined && { grace }),
  });
  safely(onStatus);
  app.done = app.child.done.then(finish, (error) => finish({ status: 'failed', note: error.message }));
  return app.done;
}

const stop = (folder, why = 'You stopped it.') => apps.get(folder)?.child?.stop(why);

/** The task is removed: what its last run printed goes with it. */
function forget(folder) {
  if (!isRunning(folder)) apps.delete(folder);
}

/** For when VS Code closes. Nothing is started again by itself. */
async function stopAll() {
  await Promise.all([...apps.keys()].map((folder) => {
    stop(folder, 'VS Code was closed while it ran.');
    return apps.get(folder).done;
  }));
  apps.clear();
}

module.exports = { start, stop, stopAll, forget, describe, isRunning, inTheWay, addressIn, MAX_APPS };
