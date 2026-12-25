'use strict';

// What is true for an agent and not only for one conversation: what its program offers, and how much
// of the subscription is used. Both are kept for the next window. Nothing here imports `vscode`.

const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const agentsLib = require('./agents');
const { startSession } = require('./conversation');
const { readUsage } = require('./usage');

const PROBE_LIMIT = 15_000;
const PROBE_GAP = 60_000;
const ASK_GAP = 60_000; // No program is asked for the limits more often than this by itself.
const TOO_OLD = 20 * 60_000; // Older numbers are not shown: much can have been used since.
const ANSWER_LIMIT = 5000;

/**
 * @param {{memory: {get: (key: string) => any, update: (key: string, value: any) => void},
 *   folder: string, settings: () => object, onLearn: (agent: string, event: object) => void}} host
 *   `folder` is where a program is started that does no work: never a project.
 */
function createKnowledge({ memory, folder, settings, onLearn }) {
  const about = { ...memory.get('agentBoard.about') };
  const limits = { claude: null, astra: null, ...memory.get('agentBoard.limits') };
  const probes = new Map(); // agent -> { done, finish }
  const readings = new Map(); // agent -> { done, cancel }
  const probedAt = {};
  const askedAt = {};
  const behind = new Set(); // Agents that did something since they were asked.
  const shown = {}; // agent -> how many windows the pages were told of
  const heard = new EventEmitter(); // Says the name of an agent when its limits come in.
  let isClosed = false;
  for (const agent of Object.keys(limits)) shown[agent] = limits[agent]?.windows.length || 0;

  function learn(agent, { type, ...event }) {
    if (type === 'about') {
      const { models, modes, commands, styles, can, images } = event;
      about[agent] = { models, modes, commands, ...(styles && { styles }), ...(can && { can }), ...(images === false && { images }) };
      memory.update('agentBoard.about', about);
      onLearn(agent, { type, agent, ...about[agent] });
    } else if (type === 'limits') {
      limits[agent] = { windows: event.windows || [], note: event.note, at: Date.now() };
      memory.update('agentBoard.limits', limits);
      tellLimits(agent);
      heard.emit(agent);
    }
  }

  /** What is still true: numbers of long ago, or of a window that was reset since, say nothing any more. */
  function current(agent) {
    const known = limits[agent];
    if (!known) return known;
    const isRecent = Math.abs(Date.now() - known.at) < TOO_OLD;
    return { ...known, windows: isRecent ? known.windows.filter(({ resetsAt }) => !(resetsAt <= Date.now())) : [] };
  }

  function tellLimits(agent) {
    const now = current(agent);
    shown[agent] = now.windows.length;
    onLearn(agent, { type: 'limits', agent, ...now });
  }

  function asked(agent) {
    askedAt[agent] = Date.now();
    behind.delete(agent);
  }

  /**
   * Starts the agent's program without a message, listens, and ends it again. Resolves with what came
   * out: { isReady, plan, models } or { error, signIn }. It is not done too often, unless the user asks.
   */
  function probe(agent, isAsked = false) {
    if (probes.has(agent)) return probes.get(agent).done;
    if (isClosed || (!isAsked && Date.now() - (probedAt[agent] ?? -PROBE_GAP) < PROBE_GAP)) return Promise.resolve();
    const { kind, isLocal, label } = agentsLib.AGENTS[agent];
    const hasLimits = kind !== 'acp' && !isLocal;
    if (hasLimits) asked(agent);
    let outcome = { error: `${label} did not answer in time.` };
    const launch = agentsLib.buildChatLaunch(agent, {}, settings());
    if (!agentsLib.programExists(launch.program)) return Promise.resolve();
    probedAt[agent] = Date.now();
    let session;
    let resolve;
    let timer;
    const done = new Promise((r) => { resolve = r; });
    const finish = () => {
      clearTimeout(timer);
      probes.delete(agent);
      const ended = session?.dispose(true);
      session = undefined;
      resolve(Promise.resolve(ended).then(() => outcome));
    };
    probes.set(agent, { done, finish });
    timer = setTimeout(finish, PROBE_LIMIT);
    timer.unref?.();
    try {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      session = startSession(agent, {
        ...launch, cwd: folder, isReview: false,
        onEvent(event) {
          learn(agent, event);
          if (event.type === 'end' && !outcome.isReady) outcome = { error: event.error || `${label} ended by itself.`, signIn: event.signIn };
          // Only after the plan check has passed, which is when `about` comes.
          if (event.type === 'about') {
            outcome = { isReady: true, plan: event.plan, models: event.models?.length };
            setImmediate(() => (hasLimits ? session?.refresh?.() : finish()));
          }
          if (event.type === 'limits' || event.type === 'end') setImmediate(finish);
        },
      });
    } catch (error) {
      outcome = { error: error.message };
      finish();
    }
    return done;
  }

  /** Runs the command with which the agent's program tells how much of the plan is used. */
  function readByCommand(agent) {
    if (readings.has(agent)) return readings.get(agent).done;
    if (isClosed) return Promise.resolve();
    asked(agent);
    const launch = agentsLib.buildChatLaunch(agent, {}, settings());
    if (!agentsLib.programExists(launch.program)) return Promise.resolve();
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { done, cancel } = readUsage({ ...launch, args: agentsLib.AGENTS[agent].usage, cwd: folder });
    const told = done.then((windows) => {
      readings.delete(agent);
      // An answer without any limits says nothing: what was known stays until it is too old.
      if (windows?.length && !isClosed) learn(agent, { type: 'limits', windows });
    });
    readings.set(agent, { done: told, cancel });
    return told;
  }

  return {
    about: (agent) => about[agent] || null,
    readByCommand,
    limits: () => Object.fromEntries(Object.keys(limits).map((agent) => [agent, current(agent)])),
    learn,
    probe,
    asked,
    /** Whether a program that has just done something may be asked now. If not, `isDue` says when. */
    mayAsk(agent) {
      if (Date.now() - (askedAt[agent] ?? -ASK_GAP) < ASK_GAP) {
        behind.add(agent);
        return false;
      }
      asked(agent);
      return true;
    },
    /** Whether the limits have to be read again, if they may be `gap` old. Failed attempts count too. */
    isDue(agent, gap) {
      const now = Date.now();
      const known = limits[agent];
      const tried = askedAt[agent] ?? -Infinity;
      if (now - tried < ASK_GAP) return false;
      const last = Math.max(tried, known?.at <= now ? known.at : -Infinity);
      const wasReset = ({ resetsAt }) => resetsAt > last && resetsAt <= now;
      return behind.has(agent) || now - last >= gap || Boolean(known?.windows.some(wasReset));
    },
    /** Tells the pages when numbers they show are not true any more. */
    expire() {
      for (const agent of Object.keys(limits)) if ((current(agent)?.windows.length || 0) < shown[agent]) tellLimits(agent);
    },
    /** Resolves when the next limits of this agent have come, or when that takes too long. */
    nextLimits: (agent) => once(heard, agent, { signal: AbortSignal.timeout(ANSWER_LIMIT) }).catch(() => {}),
    close() {
      isClosed = true;
      for (const { cancel } of readings.values()) cancel();
      return Promise.all([...probes.values()].map(({ done, finish }) => {
        finish();
        return done;
      }));
    },
  };
}

module.exports = { createKnowledge };
