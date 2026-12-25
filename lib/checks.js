'use strict';

// The commands of the user, "Run checks", the setup of new tasks and "Run app": where they are kept, the
// runs of the first two, and what the last checks of a task came to. lib/run-app.js runs the third.
// Nothing here imports `vscode`.
//
// The commands are kept in VS Code's global state, by the path of the main folder, and only what the
// user typed in Agent Board's own question is put there. A project, an agent or a page cannot.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withoutKeys } = require('./agents');
const folderLock = require('./folder-lock');
const gitLib = require('./git');
const { childEnv } = require('./json-process');
const userCommand = require('./user-command');

const COMMANDS = 'agentBoard.commands'; // main folder -> { checks, setup, app }
const LAST = 'agentBoard.lastChecks'; // task folder -> { status, tree, command, made }
const WHY = {
  checks: 'The checks are running in this task. Wait until they are done, or stop them.',
  setup: 'The setup command is still running in this task. Wait until it is done, or stop it.',
};

const running = new Map(); // task folder -> { id, kind, stop(why), done }

const commandFor = (memory, main, kind) => memory.get(COMMANDS)?.[main]?.[kind];

function setCommand(memory, main, kind, text) {
  const all = { ...memory.get(COMMANDS) };
  all[main] = { ...all[main], [kind]: text || undefined };
  return memory.update(COMMANDS, all);
}

/**
 * What the input starts with for a project that has no command yet. Only these fixed texts: nothing
 * that a file says gets into it.
 */
function suggest(main, kind) {
  const has = (name) => fs.existsSync(path.join(main, name));
  let scripts = {};
  try {
    const file = path.join(main, 'package.json');
    const stat = fs.statSync(file);
    scripts = (stat.isFile() && stat.size < 1e6 && JSON.parse(fs.readFileSync(file, 'utf8')).scripts) || {};
  } catch { /* None, or not readable. */ }
  const hasTest = Boolean(scripts.test) && !String(scripts.test).includes('no test specified');
  const pnpm = has('pnpm-lock.yaml');
  const yarn = has('yarn.lock');
  if (kind === 'app') {
    const run = pnpm ? 'pnpm' : yarn ? 'yarn' : 'npm run';
    return scripts.dev ? `${run} dev` : scripts.start ? `${pnpm ? 'pnpm' : yarn ? 'yarn' : 'npm'} start` : '';
  }
  const found = kind === 'setup' ? [
    pnpm ? 'pnpm install --frozen-lockfile' : yarn ? 'yarn install --frozen-lockfile' : has('package-lock.json') && 'npm ci',
    has('uv.lock') && 'uv sync', has('Cargo.toml') && 'cargo fetch', has('go.mod') && 'go mod download',
  ] : [
    hasTest && (pnpm ? 'pnpm test' : yarn ? 'yarn test' : 'npm test'),
    has('uv.lock') && 'uv run pytest', has('Cargo.toml') && 'cargo test', has('go.mod') && 'go test ./...',
  ];
  return found.filter(Boolean).join('\n');
}

const madeAt = (folder) => fs.statSync(folder, { throwIfNoEntry: false })?.birthtimeMs;

function remember(memory, folder, last) {
  return memory.update(LAST, { ...memory.get(LAST), [folder]: { ...last, made: madeAt(folder) } });
}

/**
 * What is known of the checks next to the files of `tree`, which are about to be merged. Undefined
 * without a command. `passed` only when they passed on exactly these files.
 */
function verdict(memory, main, folder, tree) {
  const command = commandFor(memory, main, 'checks');
  if (!command) return undefined;
  const last = memory.get(LAST)?.[folder];
  const status = last && last.command === command && last.made === madeAt(folder) ? last.status : undefined;
  if (status === 'failed') return { passed: false, text: 'Checks: failed.' };
  if (status !== 'passed') return { passed: false, text: 'Checks: not run.' };
  if (tree && last.tree === tree) return { passed: true, text: 'Checks: passed, and nothing changed since.' };
  return { passed: false, text: 'Checks: something changed since they passed.' };
}

/**
 * Runs the command in a task's folder, which no agent can start in meanwhile, here or in another
 * window. The caller has made sure that none is at work. `onCard` gets the card of the conversation,
 * at once and again at the end. Resolves with that last one.
 */
function start({ storage, memory, folder, kind, command, onCard }) {
  if (running.has(folder)) throw new Error(WHY[running.get(folder).kind]);
  const commands = userCommand.parse(command);
  if (!commands.length) throw new Error('There is no command to run.');
  const release = folderLock.reserve(storage, folder, WHY[kind]);
  const card = { type: 'check', id: crypto.randomUUID(), kind, status: 'running', command, output: '', seconds: 0 };
  const began = Date.now();
  let stopped;
  let child;
  const run = {
    id: card.id,
    kind,
    stop(why) {
      stopped ??= why;
      child?.stop(why);
    },
  };
  running.set(folder, run);
  const show = (event) => {
    try {
      onCard(event);
    } catch (error) {
      console.error(error); // A card that cannot be shown must not keep the folder.
    }
  };
  run.done = (async () => {
    let result;
    let tree;
    try {
      show({ ...card });
      if (kind === 'checks') {
        tree = await gitLib.filesTree(folder).catch(() => undefined); // The files the run is about.
        await remember(memory, folder, { status: 'running', command });
      }
      if (!stopped) {
        child = userCommand.run(commands, { cwd: folder, env: childEnv(withoutKeys()) });
        result = await child.done;
      } else result = { status: 'stopped', note: stopped };
    } catch (error) {
      result = { status: 'failed', note: error.message };
    } finally {
      running.delete(folder);
      release();
    }
    const last = { ...card, ...result, seconds: Math.round((Date.now() - began) / 1000), ...(tree && { tree }) };
    if (kind === 'checks') await remember(memory, folder, { status: last.status, command, tree });
    show(last);
    return last;
  })();
  return run.done;
}

const stop = (folder) => running.get(folder)?.stop('You stopped it.');
/** 'checks', 'setup' or undefined. */
const runningIn = (folder) => running.get(folder)?.kind;
const isRunning = (id) => [...running.values()].some((run) => run.id === id);

/** For when VS Code closes. */
function stopAll() {
  return Promise.all([...running.values()].map((run) => {
    run.stop('VS Code was closed while it ran.');
    return run.done;
  }));
}

module.exports = { commandFor, setCommand, suggest, verdict, start, stop, stopAll, runningIn, isRunning };
