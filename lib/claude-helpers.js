'use strict';

// What Claude has at work beside its own answer: subagents, commands in the background, workflows.
// While one of them goes on without a turn, files can change although Claude seems to be done, so
// nothing here may be late in saying that there is one. Nothing here imports `vscode`.

const MAX_SHOWN = 100;
const MAX_KEPT = 500;
const GAP = 500; // At most twice a second, except when work without a turn begins or ends.
// How long a turn is waited for after a background task has ended: Claude begins one to take in
// what came out, and in between nothing else may start in the folder.
const WAKE_LIMIT = 1500;
const WAKING = { id: 'waking', name: 'Claude takes in the results', kind: 'other', status: 'running', background: true };
const ENDINGS = { completed: 'done', failed: 'failed', killed: 'stopped', stopped: 'stopped', paused: 'stopped' };

const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const short = (value, most) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, most) : '');
const isId = (value) => typeof value === 'string' && value !== '';

function kindOf(type, subagent) {
  if (/workflow/i.test(type)) return 'workflow';
  if (/bash|shell|monitor/i.test(type)) return 'command';
  return /agent/i.test(type) || subagent ? 'agent' : 'other';
}

/** The numbers of a task's use, as far as they are numbers. */
function usageOf(usage) {
  const { total_tokens: tokens, tool_uses: tools, duration_ms: time } = usage || {};
  const known = (value) => Number.isFinite(value) && value >= 0;
  return { ...(known(tokens) && { tokens }), ...(known(tools) && { tools }), ...(known(time) && { seconds: Math.round(time / 1000) }) };
}

/**
 * @param {{emit: (helpers: object[]) => void, isTurn: () => boolean, onOver: () => void}} host
 *   `onOver`: the last work without a turn has ended.
 */
function createHelpers({ emit, isTurn, onOver }) {
  const tasks = new Map(); // id -> what is shown of it
  let live = new Set(); // Those the program says run in the background.
  let waking = false;
  let isStopped = false; // The user stopped: what ends now is not taken in.
  let wakeTimer;
  let later; // Waits to tell what has changed.
  let sent = '[]';
  let sentAt = 0;
  let wasAway = false;

  const isRunning = (task) => task.status === 'running';
  const ids = () => new Set([...live, ...[...tasks.values()].filter((t) => t.background && isRunning(t)).map((t) => t.id)]);

  function publish() {
    const isWaking = waking && !isTurn();
    if (isWaking && !wakeTimer) {
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        waking = false;
        publish();
      }, WAKE_LIMIT);
      wakeTimer.unref?.();
    }
    const rank = (task) => (isRunning(task) ? (task.background ? 0 : 1) : 2);
    // A command that the turn waits for has its own row in the conversation.
    const shown = [...(isWaking ? [WAKING] : []), ...[...tasks.values()].filter((t) => t.background || t.kind !== 'command')]
      .sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SHOWN).map((task) => ({ ...task }));
    const text = JSON.stringify(shown);
    if (text === sent) return;
    const isAway = shown.some((task) => task.background && isRunning(task));
    const wait = sentAt + GAP - Date.now();
    if (isAway === wasAway && shown.length && wait > 0) {
      later ??= setTimeout(() => {
        later = undefined;
        publish();
      }, wait);
      later.unref?.();
      return;
    }
    clearTimeout(later);
    later = undefined;
    const isOver = wasAway && !isAway;
    sent = text;
    sentAt = Date.now();
    wasAway = isAway;
    emit(shown);
    if (isOver) onOver();
  }

  function taskOf(id) {
    if (!tasks.has(id)) {
      // Only finished ones are forgotten: one at work must never be.
      for (const [old, task] of tasks) if (tasks.size >= MAX_KEPT && !isRunning(task)) tasks.delete(old);
      tasks.set(id, { id, name: 'Helper', kind: 'other', status: 'running', background: false });
    }
    return tasks.get(id);
  }

  function end(task, status) {
    if (!task) return;
    live.delete(task.id);
    if (isRunning(task) && task.background && status !== 'stopped' && !isStopped) waking = true;
    // The list of what runs says only that it is over; what comes after says how.
    if (isRunning(task) || task.status === 'done') task.status = status;
  }

  /** Takes a `system` message about tasks. */
  const read = {
    background_tasks_changed({ tasks: given }) {
      if (!Array.isArray(given)) return;
      const now = list(given).filter((one) => isId(one.task_id));
      const next = new Set(now.filter((one) => !one.ambient).map((one) => one.task_id));
      for (const id of [...live]) if (!next.has(id)) end(tasks.get(id), 'done');
      for (const one of now) {
        if (one.ambient) {
          tasks.delete(one.task_id);
          continue;
        }
        const task = taskOf(one.task_id);
        Object.assign(task, { status: 'running', background: true });
        if (task.kind === 'other') task.kind = kindOf(one.task_type, one.subagent_type);
        if (task.name === 'Helper') task.name = short(one.description, 80) || 'Helper';
      }
      live = next;
    },
    task_started(message) {
      if (message.ambient || message.skip_transcript) return;
      const task = taskOf(message.task_id);
      Object.assign(task, {
        status: 'running',
        background: message.is_backgrounded === true || live.has(task.id),
        kind: kindOf(message.task_type, message.subagent_type),
        name: short(message.workflow_name || message.description, 80) || task.name,
      });
    },
    task_progress(message) {
      const task = tasks.get(message.task_id);
      if (!task || !isRunning(task)) return;
      const detail = short(message.summary || message.description, 200);
      Object.assign(task, usageOf(message.usage), detail && detail !== task.name && { detail });
    },
    task_updated({ task_id: id, patch }) {
      const task = tasks.get(id);
      if (!task || !patch) return;
      if (patch.is_backgrounded === true) task.background = true;
      if (Object.hasOwn(ENDINGS, patch.status)) end(task, ENDINGS[patch.status]);
    },
    task_notification(message) {
      const task = tasks.get(message.task_id);
      if (!task) return;
      end(task, Object.hasOwn(ENDINGS, message.status) ? ENDINGS[message.status] : 'done');
      const detail = short(message.summary, 200);
      Object.assign(task, usageOf(message.usage), detail && { detail });
    },
  };

  return {
    /** False for a message that is not about tasks. */
    read(message) {
      if (!Object.hasOwn(read, message.subtype)) return false;
      if (message.subtype === 'background_tasks_changed' || isId(message.task_id)) read[message.subtype](message);
      publish();
      return true;
    },
    /** Whether something goes on, or is about to, without a turn. */
    isAway: () => waking || ids().size > 0,
    ids,
    turnBegan() {
      waking = false;
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
      publish();
    },
    /** What the turn waited for is over with it. */
    turnEnded(isStopping) {
      for (const task of tasks.values()) if (!task.background && isRunning(task)) task.status = isStopping ? 'stopped' : 'done';
      publish();
    },
    /** A new message: what has finished makes room for what comes. */
    newMessage() {
      for (const [id, task] of tasks) if (!isRunning(task)) tasks.delete(id);
      isStopped = false;
      this.turnBegan();
    },
    stop() {
      isStopped = true;
      this.turnBegan();
    },
    close() {
      clearTimeout(wakeTimer);
      clearTimeout(later);
    },
  };
}

module.exports = { createHelpers };
