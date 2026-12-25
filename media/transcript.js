'use strict';

// Turns the events of docs/chat-panel.md into the list of entries the page draws. No DOM.
// The state is changed in place, so a long conversation is not copied for every new word.
// The host uses this too, to remember a conversation (lib/chat-log.js).

(() => {
  const MAX_OUTPUT = 20000;
  const ADDED_TO = { text: 'text', thinking: 'text', output: 'output' };

  const create = () => ({
    entries: [], byKey: new Map(), thinking: null, plan: null, asks: new Set(),
    session: null, usage: null, compact: null, busy: false, ended: false, endError: '',
    options: null, about: null, limits: null, queue: [],
    helpers: [], goal: null, suggestion: '',
  });

  /** Applies one event and returns the entries that were added or changed. */
  function apply(state, event) {
    const changed = [];
    const closeThinking = () => {
      if (!state.thinking) return;
      state.thinking.done = true;
      changed.push(state.thinking);
      state.thinking = null;
    };
    const add = (entry, key) => {
      closeThinking();
      state.entries.push(entry);
      if (key) state.byKey.set(key, entry);
      changed.push(entry);
      return entry;
    };
    const find = (type, id) => state.byKey.get(`${type} ${id}`);
    const closePlan = () => {
      if (!state.plan) return;
      state.plan.closed = true; // Saved with it, so that a replay knows too.
      changed.push(state.plan);
      state.plan = null;
    };
    const { type } = event;
    // A suggestion is for the moment only: the next step of anyone makes it old.
    if (type === 'user' || type === 'agent' || type === 'end' || (type === 'busy' && event.busy)) state.suggestion = '';
    // Helpers that are done go with the next message.
    if (type === 'user' && !state.helpers.some((one) => one.status === 'running')) state.helpers = [];

    if (type === 'suggestion') {
      state.suggestion = String(event.text || '');
    } else if (type === 'helpers') {
      state.helpers = event.helpers || [];
    } else if (type === 'goal') {
      state.goal = event.goal || null;
    } else if (type === 'session') {
      state.session = { id: event.id, model: event.model };
    } else if (type === 'busy') {
      state.busy = !!event.busy;
      if (!state.busy) closeThinking();
    } else if (type === 'usage') {
      const { used, size, compactsAt, parts } = event;
      state.usage = { used, size, ...(compactsAt && { compactsAt }), ...(parts && { parts }) };
      // The first number after the conversation was summed up says what that has brought.
      const { compact } = state;
      if (compact && compact.after === undefined && used < compact.before) {
        compact.after = used;
        changed.push(compact);
      }
    } else if (type === 'compact') {
      // The agent sums up the conversation to make room, for the user or by itself.
      if (state.compact?.status === 'running') changed.push(Object.assign(state.compact, event));
      else state.compact = add({ ...(state.usage && { before: state.usage.used, size: state.usage.compactsAt || state.usage.size }), ...event });
    } else if (type === 'text' || type === 'thinking' || type === 'tool' || type === 'ask' || type === 'plan') {
      const { delta, ...fields } = event;
      // Each turn has a plan of its own. The host sends none an id, so it gets one here.
      if (type === 'plan') fields.id ??= state.plan?.id ?? Math.random().toString(36).slice(2);
      const key = `${type} ${fields.id}`;
      if (typeof fields.output === 'string') fields.output = fields.output.slice(-MAX_OUTPUT);
      let entry = state.byKey.get(key);
      if (entry) {
        Object.assign(entry, fields);
        changed.push(entry);
      } else {
        entry = add(fields, key);
      }
      if (delta !== undefined) entry[ADDED_TO[type]] = (entry[ADDED_TO[type]] || '') + delta;
      if (type === 'thinking' && (delta !== undefined || fields.done === false)) {
        entry.done = false;
        state.thinking = entry;
      }
      if (type === 'plan' && !entry.closed) state.plan = entry;
      if (type === 'ask') state.asks[entry.choice === undefined && !entry.auto ? 'add' : 'delete'](entry); // `auto`: nobody is asked.
    } else if (type === 'check') {
      // A command of the user. Looked up in the list, because a change of agent forgets the keys.
      const known = state.entries.findLast((entry) => entry.type === 'check' && entry.id === event.id);
      if (known) changed.push(Object.assign(known, event));
      else add({ ...event });
    } else if (type === 'output') {
      const tool = find('tool', event.id);
      if (tool) {
        tool.output = ((tool.output || '') + event.delta).slice(-MAX_OUTPUT);
        changed.push(tool);
      }
    } else if (type === 'asked') {
      const ask = find('ask', event.id);
      if (ask) {
        ask.choice = event.choice;
        if (event.answers) ask.answers = event.answers;
        if (event.text) ask.text = event.text;
        state.asks.delete(ask);
        changed.push(ask);
      }
    } else if (type === 'options') {
      state.options = {
        model: event.model ?? null, effort: event.effort ?? null, mode: event.mode ?? null,
        ...(event.modelInUse && { modelInUse: event.modelInUse }),
        ...(event.effortInUse && { effortInUse: event.effortInUse }),
        ...(event.fast && { fast: true }),
        ...(event.style && { style: event.style }),
      };
    } else if (type === 'about') {
      state.about = { models: event.models, modes: event.modes, commands: event.commands, styles: event.styles, can: event.can, images: event.images };
    } else if (type === 'limits') {
      state.limits = { windows: event.windows, note: event.note, at: event.at };
    } else if (type === 'queue') {
      state.queue = event.items || [];
    } else if (type === 'user' || type === 'notice') {
      if (type === 'user') {
        state.ended = false; // It starts the program again.
        if (state.compact?.status !== 'running') state.compact = null;
      }
      // A message can get its checkpoint after it was first shown.
      const known = type === 'user' && event.id !== undefined && find('user', event.id);
      if (known) changed.push(Object.assign(known, event));
      else add({ ...event }, type === 'user' && event.id !== undefined ? `user ${event.id}` : undefined);
    } else if (type === 'changes') {
      add({ ...event });
    } else if (type === 'agent') {
      // Another agent goes on. The session was that of the one before, and its ids may come again.
      closePlan();
      Object.assign(state, { session: null, usage: null, compact: null, ended: false, endError: '', helpers: [], goal: null });
      add({ ...event });
      state.byKey.clear();
    } else if (type === 'turn') {
      closeThinking();
      closePlan(); // The next turn's plan appears where the user is looking.
      changed.push(...endCompact(state, event.status === 'stopped' ? 'stopped' : 'failed'));
      if (event.status !== 'done') add({ ...event });
    } else if (type === 'end') {
      changed.push(...settle(state));
      state.ended = true;
      state.endError = event.error || '';
      add({ ...event });
    }
    return changed;
  }

  const openAsks = (state) => [...state.asks];

  /** The program says when it has summed up the conversation. If it is over without that, it has not. */
  function endCompact({ compact }, status) {
    if (compact?.status !== 'running') return [];
    compact.status = status;
    return [compact];
  }

  /** Closes everything that was still going on when the program ended. Returns the changed entries. */
  function settle(state) {
    const changed = openAsks(state);
    state.helpers = []; // They went with the program,
    if (state.goal?.status === 'active') state.goal = { ...state.goal, status: 'paused' }; // and nothing works on the goal.
    for (const ask of changed) ask.choice = 'none';
    state.asks.clear();
    changed.push(...endCompact(state, 'failed'));
    if (state.plan) {
      state.plan.closed = true;
      changed.push(state.plan);
      state.plan = null;
    }
    for (const entry of state.entries) {
      if (entry.type !== 'tool' || entry.status !== 'running') continue;
      entry.status = 'failed';
      changed.push(entry);
    }
    return [...changed, ...apply(state, { type: 'busy', busy: false })];
  }

  /** Events that lead to this state again, with at most the last `most` entries. */
  function toEvents({ entries, session, usage, busy, options, queue, helpers, goal }, most = Infinity) {
    return [
      ...entries.slice(-most),
      ...(session ? [{ type: 'session', ...session }] : []),
      ...(usage ? [{ type: 'usage', ...usage }] : []),
      ...(options ? [{ type: 'options', ...options }] : []),
      ...(queue.length ? [{ type: 'queue', items: queue }] : []),
      ...(helpers.length ? [{ type: 'helpers', helpers }] : []),
      ...(goal ? [{ type: 'goal', goal }] : []),
      { type: 'busy', busy },
    ];
  }

  /** "5h" for "5 hours", where there is no room for more. */
  const shortPeriod = (label) => label.replace(/^(\d+) ([a-z])[a-z]*$/, '$1$2');

  const api = { create, apply, openAsks, settle, toEvents, shortPeriod };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else window.AgentBoardTranscript = api;
})();
