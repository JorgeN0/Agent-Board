'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Runs Git for test set-up only. The extension itself always goes through lib/git.js. */
function run(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Makes a throwaway repo on branch "main" with one commit. Removed when the test ends. */
function makeRepo(t, files = { 'a.txt': 'one\n' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })); // A program may still write there.
  const main = path.join(root, 'project');
  fs.mkdirSync(main);
  run(main, 'init', '-q', '-b', 'main');
  run(main, 'config', 'user.name', 'Test');
  run(main, 'config', 'user.email', 'test@example.invalid');
  run(main, 'config', 'commit.gpgsign', 'false');
  for (const [name, text] of Object.entries(files)) write(main, name, text);
  commitAll(main, 'start');
  return { root, main };
}

function write(folder, name, text) {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function commitAll(folder, message) {
  run(folder, 'add', '-A');
  run(folder, 'commit', '-q', '-m', message);
}

module.exports = { run, makeRepo, write, commitAll };
