'use strict';

// The commands the user typed: turned into argument lists, and run. Never a shell, so nothing in a
// command means more than it says. Nothing here imports `vscode`.

const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const MAX_TEXT = 4000;
const MAX_LINES = 20;
const MAX_OUTPUT = 20_000; // Characters that are kept, from the end.
const LIMIT = 30 * 60_000;
const GRACE = 3000; // Between asking a program to end and ending it.
const DRAIN = 500;

const SCRIPT = 'Put it in a script in your project, and enter the command that runs the script.';
const LINES = 'Write each command on its own line instead. They run one after another and stop at the first that fails.';
const DOLLAR = `Variables and "$(…)" need a shell. Write the value itself. A "$" that is meant as it is goes in single quotes. ${SCRIPT}`;
/** What only a shell understands, and what to do about it. */
const SHELL = [
  ['&&', LINES], ['||', `There is no "||" here. ${SCRIPT}`], [';', LINES], ['|', `There are no pipes here. ${SCRIPT}`],
  ['&', 'A command cannot be put in the background with "&". Leave it out.'],
  ['>', `Output cannot be sent to a file with ">". It is shown anyway. ${SCRIPT}`], ['<', `A file cannot be read in with "<". ${SCRIPT}`],
  ['$', DOLLAR], ['`', DOLLAR], ['(', `Brackets need a shell. ${SCRIPT}`], [')', `Brackets need a shell. ${SCRIPT}`],
];

/** The words of one line, read as a POSIX shell reads quotes and backslashes. */
function wordsOf(line) {
  if (/^\s*[A-Za-z_]\w*\+?=/.test(line)) {
    throw new Error('A variable in front of a command needs a shell. Write "env NAME=value command" instead.');
  }
  const words = [];
  let word; // Undefined between words; '' is a word that is empty.
  const add = (text) => { word = (word ?? '') + text; };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === ' ' || c === '\t') {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) throw new Error("A ' is not closed.");
      add(line.slice(i + 1, end));
      i = end;
    } else if (c === '"') {
      add('');
      for (i += 1; line[i] !== '"'; i += 1) {
        if (i >= line.length) throw new Error('A " is not closed.');
        if (line[i] === '\\' && '"\\$`'.includes(line[i + 1] || ' ')) add(line[i += 1]);
        else if (line[i] === '$' || line[i] === '`') throw new Error(DOLLAR);
        else add(line[i]);
      }
    } else if (c === '\\') {
      if (i + 1 >= line.length) throw new Error('A line cannot end in "\\". Write the whole command on one line.');
      add(line[i += 1]);
    } else {
      const found = SHELL.find(([sign]) => line.startsWith(sign, i));
      if (found) throw new Error(found[1]);
      if (c === '#' && word === undefined) throw new Error('Leave out comments: a "#" that is meant as it is goes in quotes.');
      if (c === '~' && word === undefined) throw new Error('"~" needs a shell. Write the whole path.');
      add(c);
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** What was typed, one command per line, as argument lists. Throws with a sentence for the user. */
function parse(typed) {
  const text = String(typed ?? '');
  if (text.length > MAX_TEXT) throw new Error(`That is too long: at most ${MAX_TEXT} characters.`);
  if (/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new Error('There is a character in it that cannot be typed.');
  const commands = text.split(/\r\n?|\n/).map(wordsOf).filter((words) => words.length);
  if (commands.length > MAX_LINES) throw new Error(`At most ${MAX_LINES} commands. ${SCRIPT}`);
  if (commands.some(([program]) => !program)) throw new Error('A line begins with an empty name. It has to name a program.');
  return commands;
}

/** Without colour codes and other signs for a terminal. */
const clean = (raw) => raw
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]?/g, '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// Every command leads a group of processes, so that what it starts can be ended with it.
const groups = new Set();
process.on('exit', () => groups.forEach((pid) => signal(pid, 'SIGKILL')));

function signal(pid, name) {
  try {
    process.kill(-pid, name);
    return true;
  } catch {
    return false; // Nobody is left.
  }
}

/** Asks the whole group to end, and ends it if it has not after a while. */
async function endGroup(pid, grace) {
  if (!signal(pid, 'SIGTERM')) return;
  for (const end = Date.now() + grace; Date.now() < end;) {
    await sleep(30);
    if (!signal(pid, 0)) return;
  }
  signal(pid, 'SIGKILL');
}

/**
 * Runs argument lists one after another, up to the first that fails. `limit` 0 means for as long as
 * it goes on. `keep` is how much of the output is kept, and `onData` hears that there is more.
 * @returns {{done: Promise<{status: 'passed'|'failed'|'stopped', output: string, note?: string}>,
 *   stop: (why: string) => void, output: () => string}}
 */
function run(commands, { cwd, env, limit = LIMIT, grace = GRACE, keep = MAX_OUTPUT, onData }) {
  let raw = '';
  let stopped; // Why, once it is.
  let current; // The group of the command that runs.
  const add = (text) => {
    raw += text;
    if (raw.length > 4 * keep) raw = raw.slice(-2 * keep);
    onData?.();
  };
  const output = () => {
    const end = clean(raw).slice(-keep);
    return /^[\udc00-\udfff]/.test(end) ? end.slice(1) : end;
  };

  /** Resolves once the command and all it started are gone. */
  const one = ([program, ...args]) => new Promise((resolve) => {
    const child = spawn(program, args, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('error', (error) => resolve({ error }));
    if (!child.pid) return;
    current = child.pid;
    groups.add(current);
    for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', add);
    const closed = new Promise((done) => child.on('close', done));
    child.on('exit', async (code, killedBy) => {
      // What it left running would go on working in the folder.
      await endGroup(child.pid, grace);
      groups.delete(child.pid);
      current = undefined;
      // One that left the group may keep the pipes open for ever.
      const timer = setTimeout(() => [child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), DRAIN);
      await closed;
      clearTimeout(timer);
      resolve({ code, killedBy });
    });
  });

  function stop(why) {
    stopped ??= why;
    if (current) endGroup(current, grace);
  }

  async function all() {
    let failed;
    for (const command of commands) {
      if (stopped) break;
      const shown = command.join(' ');
      if (commands.length > 1) add(`> ${shown}\n`);
      let end;
      try {
        end = await one(command);
      } catch (error) {
        end = { error };
      }
      if (end.error) {
        failed = end.error.code === 'ENOENT' ? `The program "${command[0]}" was not found.` : `"${command[0]}" could not be started: ${end.error.message}`;
      } else if (end.killedBy) failed = `"${shown}" was ended by the signal ${end.killedBy}.`;
      else if (end.code) failed = `"${shown}" ended with exit code ${end.code}.`;
      if (failed) break;
    }
    const note = stopped || failed;
    return { status: stopped ? 'stopped' : failed ? 'failed' : 'passed', output: output(), ...(note && { note }) };
  }

  const timer = limit && setTimeout(() => stop(`It ran longer than ${Math.round(limit / 60_000)} minutes, so it was stopped.`), limit);
  return { done: all().finally(() => clearTimeout(timer)), stop, output };
}

module.exports = { parse, run, clean, MAX_OUTPUT };
