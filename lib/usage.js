'use strict';

// The use of a plan for a program that does not tell it in a chat, but has a command of its own for it,
// like `agy usage --json`. The command starts no conversation and sends nothing to a model. Nothing
// here imports `vscode`.

const { spawn } = require('node:child_process');
const { childEnv } = require('./json-process');

const LIMIT = 20_000;
const MOST = 100_000; // Characters of an answer.
const PERIODS = { '5h': '5 hours', daily: '1 day', weekly: '7 days', monthly: '1 month' };
const ORDER = [...Object.keys(PERIODS), undefined]; // The last stands for all others.

const list = (value) => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object') : []);
const word = (value) => (typeof value === 'string' ? value.trim().slice(0, 40) : '');

const placeOf = ({ window }) => ORDER.indexOf(Object.hasOwn(PERIODS, window) ? window : undefined);

/** "Weekly Limit Remaining" -> "Weekly", for a period that is not in PERIODS. */
const periodOf = ({ window, name }) => (Object.hasOwn(PERIODS, window) ? PERIODS[window]
  : word(name).replace(/\s*(limit|quota)?\s*(remaining)?$/i, '') || word(window));

/**
 * The windows in what Antigravity answers. It counts what is left, in groups of models that share their
 * limits. Those of the first group stand alone, and others have the name of their group with them.
 */
function windowsOf(answer) {
  const groups = list(answer?.command?.data?.groups).filter((group) => list(group.buckets).length);
  const own = groups.find((group) => list(group.buckets).some(({ id }) => word(id).startsWith('gemini'))) || groups[0];
  const inOrder = [...groups].sort((a, b) => (b === own) - (a === own));
  return inOrder.flatMap((group) => list(group.buckets)
    .filter(({ remaining_fraction: left }) => Number.isFinite(left) && left >= 0 && left <= 1)
    .sort((a, b) => placeOf(a) - placeOf(b))
    .map((bucket) => {
      const resetsAt = Date.parse(bucket.reset_time);
      const period = periodOf(bucket);
      return {
        label: group === own ? period : `${word(group.name)} ${period}`.trim(),
        usedPercent: (1 - bucket.remaining_fraction) * 100,
        ...(Number.isFinite(resetsAt) && { resetsAt }),
      };
    })
    .filter(({ label }) => label));
}

/** Runs the command. `done` resolves with the windows, or with undefined if there is no usable answer. */
function readUsage({ program, args, env, cwd }) {
  let child;
  const done = new Promise((resolve) => {
    let text = '';
    child = spawn(program, args, { cwd, env: childEnv(env), stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), LIMIT);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      text += chunk;
      if (text.length > MOST) child.kill('SIGKILL');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve(undefined);
      try {
        resolve(windowsOf(JSON.parse(text)));
      } catch {
        resolve(undefined);
      }
    });
  });
  return { done, cancel: () => child.kill('SIGKILL') };
}

module.exports = { readUsage, windowsOf };
