'use strict';

// One conversation with one agent about one task. It goes on whether or not a page shows it.
// Nothing here imports `vscode`.

const agentsLib = require('./agents');
const { createLog, saveLog, loadLog } = require('./chat-log');
const { startClaudeSession } = require('./claude-session');
const { startCodexSession } = require('./codex-session');
const folderLock = require('./folder-lock');

const SAVE_DELAY = 1000;
const UNUSED_LIMIT = 10 * 60_000; // An idle program that nobody looks at is ended after this long.
const startSession = { claude: startClaudeSession, astra: startCodexSession };

/**
 * Opens the last conversation, or an empty one. The program only starts when something is sent.
 * @param {{task: object, agent: string, isReview: boolean}} about
 * @param {{storage: string, settings: () => object, mayStart: () => void, isShown: () => boolean,
 *   onEvent: (event: object) => void, onStatus: () => void}} host
 *   `mayStart` throws when no program may start in the folder now.
 */
function openConversation({ task, agent, isReview }, { storage, settings, mayStart, isShown, onEvent, onStatus }) {
  const { folder } = task;
  const { label } = agentsLib.AGENTS[agent];
  const where = { agent, folder, isReview };
  let log = loadLog(storage, where) || createLog();
  let session;
  let release; // Gives the folder free for other windows.
  let gone = Promise.resolve(); // Resolves when the last program has ended.
  let saveTimer;
  let unusedTimer;
  let saveFailed = false;

  if (log.isBusy()) {
    log.settle();
    log.add({ type: 'notice', level: 'warning', text: `${label} was stopped because VS Code was closed or reloaded. Send a message to continue.` });
  }

  function status() {
    if (log.openAsks().length) return 'needs you';
    return log.isBusy() ? 'working' : 'idle';
  }

  function handle(event) {
    const before = status();
    log.add(event);
    onEvent(event);
    saveTimer ??= setTimeout(save, SAVE_DELAY);
    if (event.type === 'end') endProgram();
    if (status() === before) return;
    watchUse();
    onStatus();
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      saveLog(storage, where, log);
    } catch (error) {
      if (saveFailed) return;
      saveFailed = true;
      handle({ type: 'notice', level: 'warning', text: `This conversation cannot be saved: ${error.message}` });
    }
  }

  /** A program that does nothing still uses memory. The next message starts it again. */
  function watchUse() {
    clearTimeout(unusedTimer);
    if (!session || status() !== 'idle') return;
    unusedTimer = setTimeout(() => {
      if (isShown()) watchUse();
      else endProgram();
    }, UNUSED_LIMIT);
    unusedTimer.unref?.();
  }

  function check() {
    mayStart();
    if (folderLock.isTaken(storage, where)) throw new Error('Another VS Code window has an agent working on this task.');
  }

  function start() {
    check();
    release = folderLock.take(storage, where);
    const resume = log.sessionId();
    const launch = agentsLib.buildChatLaunch(agent, { isReview, resume }, settings());
    session = startSession[agent]({ ...launch, cwd: folder, isReview, resume, onEvent: handle });
  }

  function endProgram(now) {
    clearTimeout(unusedTimer);
    if (session) gone = session.dispose(now).then(release);
    session = undefined;
    return gone;
  }

  return {
    log: () => log,
    check,
    status,
    isRunning: () => Boolean(session),

    /** Sends `prompt`. The conversation shows `text`. */
    async send(text, prompt = text) {
      check();
      handle({ type: 'user', text });
      await gone;
      if (!session) start();
      session.send(prompt);
    },
    stop: () => session?.stop(),
    answer(id, choice) {
      const ask = log.openAsks().find((a) => a.id === id);
      if (ask?.choices.some((c) => c.id === choice)) session?.answer(id, choice);
    },

    /** Ends the program at once. The next message starts it again. */
    async pause(reason) {
      await endProgram(true);
      const wasBusy = status() !== 'idle';
      log.settle();
      if (reason) log.add({ type: 'notice', level: 'info', text: reason });
      save();
      if (wasBusy) onStatus();
    },
    /** Forgets the conversation and begins an empty one. */
    async startOver() {
      await endProgram(true);
      log = createLog();
      save(); // Or a reload would bring the old conversation back.
      onStatus();
    },
    /** For when VS Code closes. The log stays as it is, so that it shows what was interrupted. */
    close() {
      // Only what is not saved yet: another window may have saved something newer.
      if (saveTimer) save();
      return endProgram(true);
    },
  };
}

module.exports = { openConversation };
