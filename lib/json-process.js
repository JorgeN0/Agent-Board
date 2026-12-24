'use strict';

// Runs a program that speaks one JSON message per line on its stdin and stdout.

const { spawn } = require('node:child_process');

const GRACE = 3000; // How long a program gets to finish by itself, in milliseconds.
const DRAIN = 500; // How long its output is still read after it has ended.

/** The environment for a program started from VS Code. A null in `changes` removes that variable. */
function childEnv(changes = {}) {
  // VS Code's own variables would make a program that is built like VS Code behave differently.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VSCODE|ELECTRON)_/.test(name)));
  for (const [name, value] of Object.entries(changes)) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return env;
}

/**
 * @param {{program: string, args: string[], cwd: string, env?: Record<string, string|null>,
 *   onMessage: (message: object) => void, onExit: (end: {code: number|null, error?: string}) => void}} options
 *   `onExit` is called exactly once, with the last lines of stderr in `error` if the program failed.
 */
function startJsonProcess({ program, args, cwd, env, onMessage, onExit }) {
  const child = spawn(program, args, { cwd, env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  let line = '';
  let stderr = '';
  let ended = false;
  let timer;
  let drain;
  let gone;
  const exited = new Promise((resolve) => { gone = resolve; });

  const end = (code, error) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    clearTimeout(drain);
    gone();
    onExit({ code, ...(error && { error }) });
  };

  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    const lines = (line + chunk).split('\n');
    line = lines.pop();
    for (const text of lines) {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        continue; // Not part of the conversation, for example a warning printed by a hook.
      }
      if (!message || typeof message !== 'object') continue;
      // What the program sends is untrusted: a message nobody expected must not stop the others.
      try {
        onMessage(message);
      } catch (error) {
        console.error(error);
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  child.stdin.on('error', () => {}); // The program ended first. `close` below reports that.
  child.on('error', (error) => end(null, error.message));
  // A program it started may keep the pipes open for ever. What is still on its way gets a moment.
  child.on('exit', () => {
    drain = setTimeout(() => [child.stdin, child.stdout, child.stderr].forEach((pipe) => pipe.destroy()), DRAIN);
  });
  child.on('close', (code) => end(code, code ? stderr.trim() : ''));

  /** Lets the program finish by itself, or not if `now`, and then insists. Resolves when it is gone. */
  function stop(now = false) {
    if (ended) return exited;
    clearTimeout(timer);
    child.stdin.end();
    const insist = () => {
      child.kill('SIGTERM');
      timer = setTimeout(() => child.kill('SIGKILL'), GRACE);
    };
    if (now) insist();
    else timer = setTimeout(insist, GRACE);
    return exited;
  }
  // It can say nothing more, so nobody may be left waiting for it.
  child.stdout.on('end', () => { if (!timer) stop(); }); // Or it is being ended already.

  return {
    stop,
    send(message) {
      if (!ended && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    },
  };
}

module.exports = { startJsonProcess, childEnv };
