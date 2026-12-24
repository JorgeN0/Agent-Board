'use strict';

// What is true for an agent and not only for one conversation: what its program offers, and how much
// of the subscription is used. Both are kept for the next window. Nothing here imports `vscode`.

const fs = require('node:fs');
const agentsLib = require('./agents');
const { startSession } = require('./conversation');

const PROBE_LIMIT = 15_000;
const PROBE_GAP = 60_000;
const LIMITS_GAP = 5 * 60_000; // How often a chat's program is asked for the limits by itself.

/**
 * @param {{memory: {get: (key: string) => any, update: (key: string, value: any) => void},
 *   folder: string, settings: () => object, onLearn: (agent: string, event: object) => void}} host
 *   `folder` is where a program is started that does no work: never a project.
 */
function createKnowledge({ memory, folder, settings, onLearn }) {
  const about = { ...memory.get('agentBoard.about') };
  const limits = { claude: null, astra: null, ...memory.get('agentBoard.limits') };
  const probes = new Map(); // agent -> { done, finish }
  const probedAt = {};
  const askedAt = {};
  let isClosed = false;

  function learn(agent, { type, ...event }) {
    if (type === 'about') {
      about[agent] = { models: event.models, modes: event.modes, commands: event.commands };
      memory.update('agentBoard.about', about);
      onLearn(agent, { type, agent, ...about[agent] });
    } else if (type === 'limits') {
      limits[agent] = { windows: event.windows || [], note: event.note, at: Date.now() };
      memory.update('agentBoard.limits', limits);
      onLearn(agent, { type, agent, ...limits[agent] });
    }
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

  return {
    about: (agent) => about[agent] || null,
    /** What is still true: a window that was reset since it was read says nothing any more. */
    limits: () => Object.fromEntries(Object.entries(limits).map(([agent, known]) => [
      agent, known && { ...known, windows: known.windows.filter(({ resetsAt }) => !(resetsAt <= Date.now())) },
    ])),
    learn,
    probe,
    /** Whether it is time to ask a running program of this agent again. */
    mayAsk(agent) {
      if (Date.now() - (askedAt[agent] ?? -LIMITS_GAP) < LIMITS_GAP) return false;
      askedAt[agent] = Date.now();
      return true;
    },
    close() {
      isClosed = true;
      return Promise.all([...probes.values()].map(({ done, finish }) => {
        finish();
        return done;
      }));
    },
  };
}

module.exports = { createKnowledge };
