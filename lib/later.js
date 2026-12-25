'use strict';

// When a message that is sent later goes out. Nothing here imports `vscode`.

const HOUR = 3_600_000;
const MAX_AHEAD = 7 * 24 * HOUR;
const LATE = 2 * 60_000; // Found later than this (VS Code closed, computer asleep), it is not sent.
const NEARLY_FULL = 80; // Percent of a plan limit from which its reset is offered.
const timing = { check: 30_000 }; // How often the clock is looked at while something waits. Tests shorten it.

/** The next time the clock shows `hours:minutes`, `days` from today at the earliest. */
function clockAt(now, hours, minutes, days = 0) {
  const date = new Date(now);
  date.setDate(date.getDate() + days);
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() <= now) {
    date.setDate(date.getDate() + 1);
    date.setHours(hours, minutes, 0, 0);
  }
  return date.getTime();
}

/** The time for a typed "HH:MM", or undefined. */
function typedTime(text, now) {
  const found = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(text);
  return found ? clockAt(now, Number(found[1]), Number(found[2])) : undefined;
}

/** The time for one of the offered choices, or undefined. `windows`: the plan limits of the chat's agent. */
function offeredTime(choice, now, windows = []) {
  const { when, at } = choice || {};
  if (when === 'hour') return now + HOUR;
  if (when === 'tomorrow') return clockAt(now, 9, 0, 1);
  const isKnown = when === 'reset' && windows.some((w) => w.resetsAt === at && w.usedPercent >= NEARLY_FULL);
  // A minute more, so that the limit has been reset for certain.
  return isKnown && at > now && at + 60_000 - now <= MAX_AHEAD ? at + 60_000 : undefined;
}

module.exports = { typedTime, offeredTime, MAX_AHEAD, LATE, timing };
