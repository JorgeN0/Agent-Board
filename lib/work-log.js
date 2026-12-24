'use strict';

// How much each agent did: its steps, counted by minute and by hour. Numbers only, no names of tasks
// and no text. Nothing here imports `vscode`.

const { AGENTS } = require('./agents');

const KEY = 'agentBoard.work';
const SAVE_GAP = 10_000;
// The name of the slots, how long one is, and how many are kept.
const SPANS = [['minutes', 60_000, 24 * 60], ['hours', 3_600_000, 7 * 24]];

const isCount = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * @param {{memory: {get: (key: string) => any, update: (key: string, value: any) => any}, now?: () => number}} host
 */
function createWorkLog({ memory, now = Date.now }) {
  // name -> agent -> slot -> steps
  const slots = { minutes: new Map(), hours: new Map() };
  const changed = { minutes: new Set(), hours: new Set() }; // `agent slot`
  let timer;
  let isDisposed = false;

  const of = (name, agent) => {
    if (!slots[name].has(agent)) slots[name].set(agent, new Map());
    return slots[name].get(agent);
  };

  const saved = memory.get(KEY);
  for (const [name] of SPANS) {
    for (const [agent, given] of Object.entries(saved?.[name] || {})) {
      if (!Object.hasOwn(AGENTS, agent)) continue;
      for (const [slot, steps] of Object.entries(given || {})) {
        if (isCount(Number(slot)) && isCount(steps)) of(name, agent).set(Number(slot), steps);
      }
    }
  }

  /** Drops what is too old and returns the rest as plain objects. */
  function all() {
    return Object.fromEntries(SPANS.map(([name, length, kept]) => {
      const oldest = Math.floor(now() / length) - kept;
      const agents = [...slots[name]].flatMap(([agent, counts]) => {
        for (const slot of counts.keys()) if (slot <= oldest) counts.delete(slot);
        return counts.size ? [[agent, Object.fromEntries(counts)]] : [];
      });
      return [name, Object.fromEntries(agents)];
    }));
  }

  function save() {
    clearTimeout(timer);
    timer = undefined;
    memory.update(KEY, all());
  }

  return {
    note(agent, steps = 1) {
      if (isDisposed) return;
      for (const [name, length] of SPANS) {
        const slot = Math.floor(now() / length);
        const counts = of(name, agent);
        counts.set(slot, (counts.get(slot) || 0) + steps);
        changed[name].add(`${agent} ${slot}`);
      }
      if (timer) return;
      timer = setTimeout(save, SAVE_GAP);
      timer.unref?.();
    },
    all,
    /** The slots that changed since the last call, each with its whole number. */
    takeChanged() {
      return Object.fromEntries(SPANS.map(([name, length, kept]) => {
        const taken = {};
        const oldest = Math.floor(now() / length) - kept;
        for (const one of changed[name]) {
          const [agent, slot] = one.split(' ');
          if (slot > oldest) (taken[agent] ??= {})[slot] = slots[name].get(agent).get(Number(slot));
        }
        changed[name].clear();
        return [name, taken];
      }));
    },
    dispose() {
      if (timer) save();
      isDisposed = true;
    },
  };
}

module.exports = { createWorkLog };
