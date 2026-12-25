'use strict';

// One conversation with one agent about one task. It goes on whether or not a page shows it.
// Nothing here imports `vscode`.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const agentsLib = require('./agents');
const checks = require('./checks');
const { createLog, saveLog, loadLog } = require('./chat-log');
const { startAcpSession } = require('./acp-session');
const { startClaudeSession } = require('./claude-session');
const { startCodexSession } = require('./codex-session');
const folderLock = require('./folder-lock');
const later = require('./later');
const gitLib = require('./git');
const { conversationText, sinceLeft } = require('./handover');

const SAVE_DELAY = 1000;
const UNUSED_LIMIT = 10 * 60_000; // An idle program that nobody looks at is ended after this long.
const MAX_QUEUED = 20;
const MAX_CHANGED = 200; // Files that one card of changes lists.
// How much of a conversation the next agent gets. A small local model cannot take in as much.
const ROOM = 60_000;
const LOCAL_ROOM = 12_000;
// What shows that the agent has the message.
const SIGNS = ['text', 'thinking', 'tool', 'ask', 'plan'];
// What belongs to one agent's program and not to the conversation.
const NOT_HANDED = ['session', 'usage', 'limits', 'busy', 'options', 'queue', 'helpers', 'goal', 'suggestion'];
const { ALLOW_ALL } = agentsLib;
const SESSIONS = { claude: startClaudeSession, codex: startCodexSession, acp: startAcpSession };

/** Starts the program of this agent. */
const startSession = (agent, about) => SESSIONS[agentsLib.AGENTS[agent].kind]({ agent, ...about });

// The program can report a mode of its own, which it cannot be asked for.
const askable = (options) => {
  const { mode, ...rest } = agentsLib.forProgram(options);
  return { ...rest, mode: ['ask', 'plan', 'edits', 'auto'].includes(mode) ? mode : null };
};

// A command of the program must stay at the very start of a message.
const isCommand = (text) => /^[/$]/.test(text);

// A waiting message with `at` is sent at that time. One with `due` missed it and waits for the user.
// Every other one goes when the agent is free.
const isOrdinary = (item) => !item.at && !item.due;
const isForLater = (item) => !isOrdinary(item);
const unscheduled = ({ at, ...item }) => (at ? { ...item, due: at } : item);

// folder -> resolves when the copies made after the turns there are done. No message may leave before,
// and no undo may begin: the copy has to show what the agent left.
const copies = new Map();
const copied = (folder) => copies.get(folder);

/**
 * Opens the last conversation, or an empty one. The program only starts when something is sent.
 * @param {{task: object, agent: string, isReview: boolean}} about
 * @param {{storage: string, settings: () => object, mayStart: () => void, isShown: () => boolean,
 *   onEvent: (event: object) => void, onStatus: () => void, onLearn: (event: object) => void,
 *   onQueue: () => void, defaults: () => object, firstPrompt: (description: string) => string,
 *   wantsLimits: () => boolean}} host
 *   `mayStart` throws when no program may start in the folder now. `onLearn` gets what is true for
 *   the agent and not only for this conversation.
 */
function openConversation(about, host) {
  const { task, agent, isReview } = about;
  const { storage, settings, mayStart, isShown, onEvent, onStatus, wantsSuggestions = () => true } = host;
  const { folder } = task;
  const { label, kind } = agentsLib.AGENTS[agent];
  const where = { agent, folder, isReview };
  const fresh = (options) => Object.assign(createLog(), { options: { ...host.defaults(), mode: 'ask', ...options } });
  let log = prepare(loadLog(storage, where) || fresh());
  let session;
  let release; // Gives the folder free for other windows.
  let gone = Promise.resolve(); // Resolves when the last program has ended.
  let ending = 0;
  let saveTimer;
  let unusedTimer;
  let laterTimer;
  let saveFailed = false;
  let pending = false; // A message is on its way to the program.
  let generation = 0; // Goes up when what was on its way must not arrive any more.
  let stale = false; // The program must be started again for the chosen options.
  let held = Boolean(log.queue?.some(isOrdinary)); // After Stop, a failure or a reload the queue waits for the user.
  let leaving; // The message on its way, which is kept if VS Code closes before it has left.
  let isClosed = false;
  let isLeft = false; // Another agent has the chat now.
  let isShut = false; // VS Code is closing.
  // The turn under way: the message that began it, the copy made before that, and a message that
  // joined it, which some programs answer in a turn of its own.
  let turn;
  let handing = false; // The message that carries the handover has left, and nothing came back yet.
  let checkpointTold = false;
  let compacting = false; // The turn under way shortens the conversation: it answers no message.

  function prepare(loaded) {
    loaded.options ??= { ...host.defaults(), mode: 'ask' };
    if (loaded.options.mode === ALLOW_ALL) {
      loaded.options = { ...loaded.options, mode: 'ask' };
      loaded.add({ type: 'notice', level: 'info', text: '"Allow all" is off again. Pick it in the mode menu if you still want it.' });
    }
    // A command of the user that ran when VS Code closed is not running any more.
    for (const event of loaded.events()) {
      if (event.type === 'check' && event.status === 'running' && !checks.isRunning(event.id)) {
        loaded.add({ ...event, status: 'stopped', note: 'VS Code was closed while it ran.' });
      }
    }
    const isCut = loaded.isBusy() || loaded.inBackground();
    // What helpers there were went with the program that had them.
    loaded.add({ type: 'helpers', helpers: [] });
    if (isCut) {
      loaded.lastTurn = undefined;
      loaded.settle();
      loaded.add({ type: 'notice', level: 'warning', text: `${label} was stopped because VS Code was closed or reloaded. Send a message to continue.` });
    }
    // Nothing works on a goal without a program.
    const goal = loaded.events().findLast((event) => event.type === 'goal')?.goal;
    if (goal?.status === 'active') loaded.add({ type: 'goal', goal: { ...goal, status: 'paused' } });
    return loaded;
  }

  /** `background`: no turn is under way, but helpers go on and may write files. */
  function status() {
    if (log.openAsks().length) return 'needs you';
    if (inTurn()) return 'working';
    return log.inBackground() ? 'background' : 'idle';
  }

  /** Only a turn makes a message wait, or join it. */
  const inTurn = () => pending || log.isBusy();

  /** Why nothing can be done that needs the agent to be free. */
  const notFree = () => new Error(status() === 'background'
    ? `${agentsLib.helpersAtWork(agent)} Wait until they are done, or press Stop.`
    : `Wait until ${label} has finished.`);

  const saveSoon = () => { if (!isLeft) saveTimer ??= setTimeout(save, SAVE_DELAY); };

  const waiting = () => log.queue || [];

  /** To the program "Allow all" is the mode that asks. In any other it has gone its own way, which ends it. */
  const modeNow = (reported) => (!reported || (reported === 'ask' && log.options.mode === ALLOW_ALL) ? log.options.mode : reported);

  /** What the user chose (null: nothing), and what the program says it really uses. */
  const options = () => ({
    ...log.options, fast: log.options.fast === true, style: log.options.style ?? null,
    modelInUse: log.modelInUse ?? null, effortInUse: log.effortInUse ?? null,
  });

  /** Fills in the plan's limits without being asked, now and then. */
  const askLimits = () => setImmediate(() => { if (session && host.wantsLimits()) session.refresh(); });

  /** Saves the files as they are after a turn, and says in the conversation what differs from `before`. */
  async function compare(before, message) {
    await gone; // A program that was ended may still be writing.
    const from = await before;
    if (!from) return undefined;
    const { id: to } = await gitLib.checkpoint(folder);
    if (!to || to === from) return to;
    const files = await gitLib.filesBetween(folder, from, to);
    if (!files.length || isShut) return to;
    const sum = (name) => files.reduce((all, file) => all + (file[name] || 0), 0);
    const id = crypto.randomUUID();
    // A turn that the agent began by itself has no message: its card stands for one, for Undo.
    handle({
      type: 'changes', id, message: message ?? id, from, to,
      files: files.slice(0, MAX_CHANGED), added: sum('added'), removed: sum('removed'),
      ...(files.length > MAX_CHANGED && { more: files.length - MAX_CHANGED }),
    });
    return to;
  }

  function endTurn() {
    if (!turn) return;
    const { before, message, joined } = turn;
    // An error here is not one of the chat: there is just no card.
    const after = Promise.resolve(copied(folder)).then(() => compare(before, message)).catch(() => undefined);
    copies.set(folder, after);
    turn = joined && { message: joined, before: after };
  }

  /** What the program says. It may begin a turn by itself, which gets its own card of changes. */
  function fromProgram(event) {
    if (event.type === 'suggestion' && !wantsSuggestions()) return;
    if (event.type === 'busy' && event.busy && !isReview && !turn && !compacting && !inTurn()) {
      turn = { message: null, before: copied(folder) };
      // For example at a time the agent set itself, just while the files are being changed.
      if (folderLock.isReserved(folder)) setImmediate(() => session?.stop());
    }
    if (event.type !== 'ask' || !isAllowed(event)) return handle(event);
    handle({ ...event, auto: true });
    session?.answer(event.id, 'allow');
  }

  /** What "Allow all" says yes to, this once. Questions and plans are for the user, and so is all that has no plain yes. */
  const isAllowed = ({ kind: what, choices }) => !isReview && log.options.mode === ALLOW_ALL
    && !['question', 'plan'].includes(what) && Boolean(choices?.some((one) => one.id === 'allow'));

  function handle(event) {
    if (event.type === 'about') askLimits(); // It comes once the plan check has passed.
    if (event.type === 'about' || event.type === 'limits') return host.onLearn(event);
    if (event.type === 'options') {
      log.modelInUse = event.model ?? null;
      log.effortInUse = event.effort ?? null;
      // `revert` names a choice the program refused. The mode is always what it really is.
      log.options = { ...log.options, ...event.revert, mode: modeNow(event.mode) };
      saveSoon();
      return onEvent({ type: 'options', ...options() });
    }
    // What Codex's own settings were before any mode was used. The page has no use for it.
    if (event.type === 'session' && event.own) {
      const { own, ...rest } = event;
      log.own = own;
      return handle(rest);
    }
    const before = status();
    const wasAway = log.inBackground();
    // A copy has a conversation of its own from the moment the program names it.
    if (event.type === 'session' && event.id !== log.sessionId()) log.fork = false;
    log.add(event);
    log.at = Date.now();
    if (event.type === 'turn') {
      if (!compacting) log.lastTurn = event.status;
      compacting = false;
    } else if (event.type === 'end') {
      // Helpers that were cut off did not finish, however the last turn ended.
      const how = event.error ? 'failed' : 'stopped';
      log.lastTurn = wasAway ? how : log.lastTurn ?? how;
    }
    // A turn of a program that has a conversation had the message, even one that failed at once.
    if (SIGNS.includes(event.type) || (event.type === 'turn' && event.status !== 'stopped' && log.sessionId())) log.reached = true;
    if (handing) {
      const isDone = event.type === 'turn' && event.status === 'done';
      if (isDone || SIGNS.includes(event.type)) log.handover = undefined;
      // A turn that failed or was stopped before any sign leaves the handover for the next message.
      if (!log.handover || event.type === 'turn' || event.type === 'end') handing = false;
    }
    if (event.type === 'end' || (event.type === 'turn' && event.status !== 'done')) held = true;
    const isNews = (event.type === 'turn' || (event.type === 'end' && event.error)) && !isShown() && !log.unread;
    if (isNews) log.unread = true;
    onEvent(event);
    saveSoon();
    if (event.type === 'turn') askLimits();
    if (event.type === 'turn' || event.type === 'end') endTurn();
    if (event.type === 'end') {
      turn = undefined;
      endProgram();
    }
    if (status() === before && !isNews) return;
    if (stale && status() === 'idle') endProgram();
    watchUse();
    onStatus();
    if (!inTurn() && waiting().length) setImmediate(drain);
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

  /** Says no before a message is taken, so that whoever sent it still has its pictures. */
  function requireSight(images) {
    if (images?.length && host.canSee?.(log.options.model ?? log.modelInUse) === false) {
      throw new Error(`${agentsLib.AGENTS[agent].label} cannot look at images.`);
    }
  }

  /** Remembers that a mode other than `ask` was in use: Codex keeps its settings for later. */
  function noteMode(mode) {
    if (isReview || !['plan', 'edits', 'auto'].includes(mode)) return;
    log.modeUsed = true;
    saveSoon();
  }

  function start() {
    release ??= folderLock.take(storage, where);
    const resume = log.sessionId();
    const fork = Boolean(log.fork && resume);
    const chosen = askable(log.options);
    const given = settings();
    const launch = agentsLib.buildChatLaunch(agent, { isReview, resume, fork, options: chosen }, given);
    const suggestions = given.suggestions !== false && !isReview && wantsSuggestions();
    const earlier = log.modeUsed ? { own: log.own } : undefined;
    noteMode(chosen.mode);
    session = startSession(agent, {
      ...launch, cwd: folder, isReview, resume, fork, options: chosen, earlier, suggestions, onEvent: fromProgram,
    });
    stale = false;
  }

  function unlock() {
    release?.();
    release = undefined;
  }

  function endProgram(now) {
    clearTimeout(unusedTimer);
    stale = false;
    if (!session) {
      if (!pending) unlock();
      return gone;
    }
    const free = release;
    release = undefined;
    ending += 1;
    gone = Promise.resolve(session.dispose(now)).then(() => {
      ending -= 1;
      free?.();
    });
    session = undefined;
    return gone;
  }

  /** Forgets what was on its way. */
  function cancel() {
    generation += 1;
    pending = false;
  }

  async function takeCheckpoint() {
    try {
      const { id, skipped } = await gitLib.checkpoint(folder);
      return { id, missed: skipped };
    } catch (error) {
      return { missed: error.message };
    }
  }

  /** What an agent gets that has not had this conversation yet. */
  function handover(message) {
    const events = log.events();
    // It has been here before, got the conversation, and can go on in its own session.
    const isReturning = Boolean(log.sessionId()) && events.some((e) => e.type === 'agent' && e.from === agent && !e.unseen);
    return agentsLib.handoverPrompt({
      branch: about.task.branch, folder, isReview, isReturning, message,
      conversation: conversationText(isReturning ? sinceLeft(events, agent) : events, {
        most: agentsLib.AGENTS[agent].isLocal ? LOCAL_ROOM : ROOM,
      }),
    });
  }

  /**
   * Really sends a message. Resolves with false if it was stopped before it left.
   * While the agent works, the message goes to the running turn.
   */
  async function deliver(item) {
    const { text, prompt, description, team, images = [] } = item;
    if (isClosed) return false; // VS Code is closing: nothing may start any more.
    check();
    requireSight(images);
    const isSteering = inTurn();
    const mine = generation;
    if (!isSteering) {
      if (stale && status() === 'idle') endProgram(); // Never one whose helpers are at work.
      handle({ type: 'busy', busy: true });
      pending = true;
    }
    try {
      leaving = item;
      release ??= folderLock.take(storage, where);
      await gone;
      let checkpoint = {};
      for (let last = null; !isReview && last !== copied(folder);) {
        last = copied(folder);
        await last; // It is taken again if a turn ended meanwhile.
        checkpoint = await takeCheckpoint();
      }
      if (mine !== generation) {
        const { isKept } = item;
        delete item.isKept;
        return Boolean(isKept);
      }
      // A team's message, and the team has been ended meanwhile.
      if (item.isWanted?.() === false) {
        pending = false;
        handle({ type: 'busy', busy: false });
        if (!session) unlock();
        return false;
      }
      mayStart(); // Someone may have started there meanwhile.
      const isHandover = !isSteering && Boolean(log.handover) && !isCommand(text) && !item.run;
      const isFirst = !isHandover && !isSteering && !isReview && !log.sessionId() && !isCommand(text) && !item.run;
      if (!session) start();
      // The agent has to know that the files are not as it left them.
      const note = log.undoNote && !isCommand(text) && !item.run ? `${log.undoNote}\n\n` : '';
      // Made before the message joins the log: the conversation is what came before it.
      const words = isHandover ? handover(prompt ?? text) : prompt ?? (isFirst ? host.firstPrompt(description ?? text) : text);
      if (note) log.undoNote = undefined;
      const id = crypto.randomUUID();
      if (isSteering && turn) turn.joined = id;
      else turn = isReview ? undefined : { message: id, before: checkpoint.id };
      handle({
        type: 'user', id, text,
        ...(team && { team: true }), ...(images.length && { images }), ...(checkpoint.id && { checkpoint: checkpoint.id }),
      });
      if (checkpoint.missed && !checkpointTold) {
        checkpointTold = true;
        handle({ type: 'notice', level: 'info', text: `No copy of the files was saved before this message, so it cannot be undone: ${checkpoint.missed}` });
      }
      pending = false;
      const files = images.map(({ file, mime }) => ({ path: path.join(storage, 'images', file), mime }));
      leaving = undefined;
      if (isHandover) handing = true;
      log.lastTurn = undefined;
      if (!isSteering) log.reached = false;
      compacting = false;
      // Claude is told when the user typed it: not a team's message, and not one Agent Board put together.
      const typed = kind === 'claude' ? [{ human: !team && !isHandover && prompt === undefined }] : [];
      if (item.run) item.run(session);
      else session.send(note + words, files, ...typed);
      return true;
    } catch (error) {
      if (mine === generation && !isSteering) {
        pending = false;
        handle({ type: 'busy', busy: false });
        if (!session) unlock();
      }
      throw error;
    } finally {
      // It has left, or whoever sent it has it back.
      if (leaving === item) leaving = undefined;
    }
  }

  // Saved at once: a message must neither be lost with the window nor be sent twice after it.
  function setQueue(items) {
    log.queue = items.length ? items : undefined;
    save();
    arm();
    host.onQueue();
  }

  /** Looks at the clock again soon while a message waits for its time. */
  function arm() {
    clearTimeout(laterTimer);
    const times = waiting().map((item) => item.at).filter(Number.isFinite);
    if (isClosed || !times.length) return;
    laterTimer = setTimeout(tick, Math.max(0, Math.min(later.timing.check, Math.min(...times) - Date.now())));
    laterTimer.unref?.();
  }

  /**
   * True once for each message and time, across windows. 'gone': another window has sent it.
   * 'unsure': what is saved no longer names it.
   */
  function claim(item) {
    if (!loadLog(storage, where, log.id)?.queue?.some((other) => other.id === item.id)) return 'unsure';
    try {
      fs.writeFileSync(path.join(storage, path.basename(`later-${item.id}-${item.at}`)), '', { flag: 'wx' });
      return true;
    } catch (error) {
      return error.code === 'EEXIST' ? 'gone' : 'unsure';
    }
  }

  /** The time of a message has come. It is compared with the real clock: the computer may have slept. */
  function tick() {
    if (isClosed) return;
    const now = Date.now();
    const isMissed = (item) => now - item.at > later.LATE;
    if (waiting().some(isMissed)) setQueue(waiting().map((item) => (isMissed(item) ? unscheduled(item) : item)));
    const item = waiting().find((other) => other.at <= now);
    if (!item) return arm();
    const claimed = claim(item);
    if (claimed !== true) {
      // Not saved: that could write over what another window has saved.
      const rest = waiting().filter((other) => other !== item);
      log.queue = claimed === 'gone' ? rest : [...rest, unscheduled(item)];
      arm();
      return host.onQueue();
    }
    const { at, ...plain } = item;
    if (inTurn()) return setQueue([...waiting().filter((other) => other !== item), plain]);
    // What is put back, if it cannot leave, says when it was due and is not tried again.
    return deliverQueued(item, { ...plain, due: at });
  }

  /** Sends a waiting message. It goes back to the front of the queue if it cannot leave. */
  async function deliverQueued(item, sent = item) {
    setQueue(waiting().filter((other) => other !== item));
    const putBack = () => {
      held = true;
      setQueue([sent, ...waiting()]);
    };
    const before = log;
    try {
      if (!await deliver(sent) && before === log && !isClosed) putBack();
    } catch (error) {
      putBack();
      handle({ type: 'notice', level: 'warning', text: `A waiting message was not sent: ${error.message}` });
    }
  }

  function drain() {
    const next = waiting().find(isOrdinary);
    if (!isClosed && !held && !leaving && next && !inTurn()) deliverQueued(next);
  }

  /** Ends the program and everything on its way, and saves the conversation as it is then. */
  async function stopAll() {
    if (log.inBackground()) log.lastTurn = 'stopped';
    cancel();
    await endProgram(true);
    endTurn(); // The program was not left the time to say so.
    turn = undefined;
    await copied(folder);
    log.settle();
    save();
  }

  async function replace(next) {
    if (isLeft) return; // A question that was open while the agent was switched.
    await stopAll();
    stale = false;
    handing = false;
    const isLeftBehind = log.id !== next.id && waiting().some((item) => item.at);
    log = next; // Waiting messages stay with the conversation they were written in.
    log.lastTurn = undefined; // How an earlier turn ended says nothing about what comes now.
    held = waiting().some(isOrdinary);
    if (isLeftBehind) log.add({ type: 'notice', level: 'warning', text: 'A message set to send later stays with the earlier conversation, and is not sent from there. You find it under Past conversations.' });
    save(); // Or a reload would bring the old conversation back.
    arm();
    host.onQueue();
    onStatus();
  }

  /** Before a switch: a message that has not left yet waits with the others, so that it goes along. */
  function hold() {
    held = true;
    if (!leaving) return;
    const item = leaving;
    const wasPending = pending;
    leaving = undefined;
    cancel();
    // A team sends its own message again. A goal or a review was meant for this agent. Any other goes along.
    if (!item.isWanted && !item.run) {
      item.isKept = true; // Whoever sent it must not get it back as well.
      setQueue([item, ...waiting()]);
    }
    if (!wasPending) return;
    handle({ type: 'busy', busy: false });
    if (!session) unlock();
  }

  function markUnread(unread) {
    if (isLeft || Boolean(log.unread) === unread) return;
    log.unread = unread;
    save();
    onStatus();
  }

  arm();

  return {
    log: () => log,
    options,
    queue: waiting,
    /** Lets a message wait until something else is done. It does not leave by itself. */
    park(text, more) {
      const item = { id: crypto.randomUUID(), text, ...more };
      held = true;
      setQueue([...waiting(), item]);
      return item;
    },
    /** Whether waiting messages stay there until the user does something. */
    isHeld: () => held && waiting().some(isOrdinary),
    /** Whether a message waits for nothing but the agent. */
    isWaiting: () => waiting().some(isOrdinary),
    /** Lets a message wait until `at`. */
    schedule(text, more, at) {
      if (isClosed) throw new Error('This chat is closed.');
      if (!(at > Date.now() && at - Date.now() <= later.MAX_AHEAD)) throw new Error('A message can wait at most 7 days.');
      if (waiting().length >= MAX_QUEUED) throw new Error('Too many messages are waiting already.');
      setQueue([...waiting(), { id: crypto.randomUUID(), text, ...more, at }]);
    },
    check,
    status,
    /** What goes on now, for the list of tasks. */
    live() {
      const model = log.options.model ?? log.modelInUse;
      const effort = log.options.effort ?? log.effortInUse;
      const queued = waiting().length;
      return { ...log.live(pending, host.inTeam?.()), ...(queued && { queued }), ...(model && { model }), ...(effort && { effort }) };
    },
    /** How the turn of the last message ended: 'done', 'stopped', 'failed', or nothing. */
    outcome: () => log.lastTurn,
    /** False while nothing has come back for the last message: the program may not have it. */
    reached: () => log.reached !== false,
    isRunning: () => Boolean(session) || pending,
    isEnding: () => ending > 0,

    /**
     * Sends a message, or lets it wait while the agent works. The conversation shows `text`; the
     * agent gets `prompt`. Resolves with false if it was stopped before it left.
     */
    async send(text, more = {}) {
      if (isClosed) return false;
      check();
      requireSight(more.images);
      const item = { id: crypto.randomUUID(), text, ...more };
      if (inTurn()) {
        if (waiting().length >= MAX_QUEUED) throw new Error('Too many messages are waiting already.');
        setQueue([...waiting(), item]);
        return true;
      }
      held = false;
      return deliver(item);
    },
    /** `name` is 'remove', 'edit' or 'sendNow'. Returns the message that was taken out, if any. */
    async queued(name, id) {
      const item = waiting().find((other) => other.id === id);
      if (!item) return undefined;
      if (name === 'sendNow') {
        // One at a time: a switch, Stop or closing the window can only keep one that has not left.
        if (pending || leaving) return undefined;
        held = false;
        await deliverQueued(item);
      } else if (name === 'remove' || name === 'edit') {
        setQueue(waiting().filter((other) => other !== item));
        return item;
      }
      return undefined;
    },
    stop() {
      held = true;
      const isLeaving = pending;
      leaving = undefined; // It goes back to where it came from.
      cancel(); // Also a waiting message that was just about to join the running turn.
      if (!isLeaving) return session?.stop();
      // Helpers of an earlier turn end too, and the session says then that it was stopped.
      if (log.inBackground()) session?.stop();
      else handle({ type: 'turn', status: 'stopped' });
      handle({ type: 'busy', busy: false });
      if (!session) unlock();
    },
    answer(id, choice, more) {
      const ask = log.openAsks().find((a) => a.id === id);
      if (ask?.choices.some((c) => c.id === choice)) session?.answer(id, choice, more);
    },
    setOptions(changes) {
      const next = { ...log.options, ...changes };
      agentsLib.checkOptions(agent, isReview ? { ...next, mode: null } : askable(next)); // Throws if it cannot be used.
      if (next.model !== log.options.model) log.modelInUse = undefined;
      if (next.effort !== log.options.effort) log.effortInUse = undefined;
      log.options = next;
      if (session) noteMode(next.mode);
      if (session && session.setOptions(askable(next)) !== true) stale = true;
      if (stale && status() === 'idle') endProgram();
      onEvent({ type: 'options', ...options() });
      saveSoon();
    },
    async compact() {
      check();
      if (!log.sessionId()) throw new Error('There is no conversation to shorten yet.');
      if (status() !== 'idle') throw notFree();
      if (stale) endProgram();
      const mine = generation;
      await gone;
      if (isClosed || mine !== generation) return;
      check();
      if (!session) start();
      turn = undefined; // Summing up is not an answer.
      compacting = true; // Before the program says that it is busy.
      compacting = session.compact() !== false; // Not every agent can be asked for it.
      if (compacting) handle({ type: 'compact', status: 'running' });
    },
    /** Sends a message that asks for something special, which only the session knows how to say. */
    async command(text, run) {
      if (isClosed) return false;
      check();
      if (status() !== 'idle') throw notFree();
      held = false;
      return deliver({ id: crypto.randomUUID(), text, run });
    },
    async clearGoal() {
      check();
      const mine = generation;
      await gone;
      if (isClosed || mine !== generation) return;
      check();
      if (!session) start();
      session.clearGoal?.();
      watchUse();
    },
    /** What is connected to the agent. Starts its program, without a message, if none runs. */
    async tools() {
      check();
      const mine = generation;
      await gone;
      if (isClosed || mine !== generation) return [];
      check();
      if (!session) start();
      watchUse();
      if (!session.tools) throw new Error(`${label} does not say which tools are connected.`);
      return session.tools();
    },
    /** A running program is not used again: it ends now, or when its turn has. */
    renew() {
      if (!session) return;
      stale = true;
      if (status() === 'idle') endProgram();
    },
    /** Asks a running program for the limits again. False if none runs. */
    refresh() {
      session?.refresh?.();
      return Boolean(session);
    },
    /** A line of Agent Board's own in the conversation. */
    note(event) {
      handle(event);
      save();
    },
    /** Puts `sentence` before the next message. */
    tellNext(sentence) {
      log.undoNote = sentence;
      save();
    },

    /** Ends the program at once. The next message starts it again. */
    async pause(reason) {
      const wasBusy = status() !== 'idle';
      held = true;
      await stopAll();
      if (reason) log.add({ type: 'notice', level: 'info', text: reason });
      save();
      if (wasBusy) onStatus();
    },
    isLeft: () => isLeft,
    hold,
    /**
     * Ends the program for good, because another agent gets the chat. Resolves, once the program has
     * ended, with what takeOver() of the next one needs. Nothing works here afterwards.
     */
    async leave() {
      isClosed = true;
      isLeft = true;
      clearTimeout(laterTimer);
      hold();
      log.at ??= Date.now();
      await stopAll();
      // Still saved here, until the next one has saved them: the window may close meanwhile.
      const queue = waiting();
      return {
        agent, label, queue, events: log.events(), handover: Boolean(log.handover), undoNote: log.undoNote,
        mode: log.options.mode, sessions: log.sessions,
        session: {
          // A copy that was never used still has the id of the original, which must stay as it is.
          id: log.fork ? undefined : log.sessionId(), logId: log.id, at: log.at,
          model: log.options.model, effort: log.options.effort, own: log.own, modeUsed: log.modeUsed,
        },
      };
    },
    /** The waiting messages went along with a switch, and are saved there. */
    forgetQueue() {
      if (!log.queue) return;
      log.queue = undefined;
      save();
    },
    /** Puts back what left with a switch that did not work out. */
    requeue(items) {
      held = true;
      const missing = items.filter((item) => !waiting().some((other) => other.id === item.id));
      if (missing.length) setQueue([...missing, ...waiting()]);
    },
    /**
     * Goes on with the conversation another agent had here (`left`, from its leave()). The present one
     * stays in the history.
     */
    async takeOver(left, { model } = {}) {
      const said = left.events.some((event) => event.type === 'user');
      const sessions = { ...left.sessions, [left.agent]: left.session };
      const been = said ? sessions[agent] : undefined;
      delete sessions[agent];
      const chosen = been ? { model: been.model ?? null, effort: been.effort ?? null } : { model: null, effort: null, ...host.defaults() };
      // Null is a choice too: the program's own default.
      if (model !== undefined && model !== chosen.model) Object.assign(chosen, { model, effort: null });
      let mode = 'ask';
      try {
        if (left.mode === 'plan' && !isReview) ({ mode } = agentsLib.checkOptions(agent, { mode: 'plan' }));
      } catch { /* It has no such mode. */ }
      // Coming straight back, the new log replaces the one that was left: the history needs no two.
      const isSame = been && log.id === been.logId && log.at === been.at;
      const next = createLog(said ? left.events.filter((event) => !NOT_HANDED.includes(event.type)) : [], isSame ? log.id : undefined);
      // One that was set for later was not set for this agent: it waits for the user.
      Object.assign(next, { options: { ...chosen, mode }, at: Date.now(), queue: left.queue.length ? left.queue.map(unscheduled) : undefined });
      if (said) {
        const returns = Boolean(been?.id) && next.events().some((e) => e.type === 'agent' && e.from === agent && !e.unseen);
        const away = agentsLib.AGENTS[left.agent].isLocal && !agentsLib.AGENTS[agent].isLocal ? ' That leaves this computer.' : '';
        next.add({
          type: 'agent', agent, label, from: left.agent, fromLabel: left.label,
          text: `${label} goes on from here. It gets ${returns ? 'what was said since' : 'the conversation so far'} with your next message.${away}`,
          ...(left.handover && { unseen: true }),
        });
        if (been?.id) next.add({ type: 'session', id: been.id });
        Object.assign(next, { sessions, handover: true, own: been?.own, modeUsed: been?.modeUsed, undoNote: left.undoNote });
      }
      await replace(next);
    },
    /** Keeps the conversation for the history and begins an empty one. */
    startOver: (options) => replace(fresh(options)),
    /** Shows an earlier conversation again. */
    async open(id) {
      const saved = loadLog(storage, where, id);
      if (!saved) throw new Error('That conversation cannot be opened any more.');
      await replace(prepare(saved));
    },
    /** Goes on in a new conversation that begins with what was said so far. */
    async fork() {
      if (kind === 'acp') throw new Error(`${label} cannot go on in a copy of a conversation.`);
      if (status() !== 'idle') throw notFree();
      if (!log.sessionId()) throw new Error('There is no conversation to copy yet. Send a message first.');
      await copied(folder); // So that the last answer's changes are in the copy too.
      // Helpers and a goal belong to the program of the original.
      const copy = createLog(log.events().filter((event) => !['helpers', 'goal'].includes(event.type)));
      const { own, modeUsed, sessions, handover } = log;
      Object.assign(copy, { options: { ...log.options, mode: 'ask' }, fork: true, at: Date.now(), own, modeUsed, sessions, handover });
      copy.add({ type: 'notice', level: 'info', text: 'This is a copy. The original conversation is in the history.' });
      await replace(copy);
    },
    summary() {
      const entries = log.events();
      // What went wrong before the agent was switched is not this agent's failure.
      const since = entries.slice(entries.findLastIndex((e) => e.type === 'user' || e.type === 'agent') + 1);
      return {
        unread: Boolean(log.unread),
        failed: since.some((e) => (e.type === 'turn' && e.status === 'failed') || (e.type === 'end' && Boolean(e.error))),
        lastText: (entries.findLast((e) => e.type === 'text')?.text || '').slice(0, 200),
        at: log.at,
      };
    },
    markRead: () => markUnread(false),
    markUnread: () => markUnread(true),
    /** For when the task is finished: nothing may stay running or waiting. */
    async end() {
      isClosed = true;
      clearTimeout(laterTimer);
      leaving = undefined;
      turn = undefined; // The task goes away: nothing to compare.
      log.queue = undefined;
      await stopAll();
    },
    /** For when VS Code closes. The log stays as it is, so that it shows what was interrupted. */
    close() {
      isClosed = true;
      isShut = true;
      clearTimeout(laterTimer);
      turn = undefined;
      cancel();
      // A team's message is not kept: the team waits after a reload, and sends it again if asked to.
      if (leaving && !leaving.isWanted) log.queue = [leaving, ...waiting()];
      // Only what is not saved yet: another window may have saved something newer.
      if (saveTimer || leaving) save();
      leaving = undefined;
      return endProgram(true);
    },
  };
}

module.exports = { openConversation, startSession, copied, ROOM, LOCAL_ROOM };
