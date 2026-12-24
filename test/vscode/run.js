'use strict';

// Runs suite.js inside a real VS Code, on a throwaway repo, profile and fake agent.
// On Linux no window appears, unless SHOW=1. VSCODE_BINARY picks another VS Code; KEEP=1 keeps the
// temporary folder.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../helpers');
const { STEPS } = require('./suite');

const LIMIT = 60_000;
const HIDDEN = process.platform === 'linux' && process.env.SHOW !== '1';
const repo = path.resolve(__dirname, '../..');

const fakes = path.join(repo, 'test', 'fakes');

const cleanups = [];
const newRepo = () => makeRepo({ after: (fn) => cleanups.push(fn) }, {
  'a.txt': 'one\n', 'gone.txt': 'bye\n', 'utf16.txt': Buffer.from('\ufeffcafé\n', 'utf16le'),
});

function setUp(root, group) {
  const out = path.join(root, 'out');
  const user = path.join(root, 'user');
  const agent = path.join(root, 'fake-agent');
  fs.mkdirSync(out);
  fs.mkdirSync(path.join(user, 'User'), { recursive: true });
  // The fake agents of the team say only that they are done, whatever words its messages hold.
  fs.mkdirSync(path.join(root, 'script'));
  fs.writeFileSync(path.join(root, 'script', 'only-listed'), '');
  for (const [name, ending] of [['claude', 'claude'], ['astra', 'codex']]) fs.writeFileSync(path.join(root, 'script', `project-crew-${ending}.${name}.json`), '[]');
  // Written under another name first, so the suite never reads half a file.
  fs.writeFileSync(agent, `#!${process.execPath}
const fs = require('fs');
const file = require('path').join(process.env.AGENT_BOARD_TEST_OUT, process.pid + '-' + Date.now());
fs.writeFileSync(file + '.tmp', JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  key: process.env.ANTHROPIC_API_KEY ?? null, tty: process.stdout.isTTY ?? false }));
fs.renameSync(file + '.tmp', file + '.json');
console.log('fake agent ready');
for (const signal of ['SIGHUP', 'SIGTERM']) process.on(signal, () => process.exit(0));
setTimeout(() => process.exit(0), 90_000);
`, { mode: 0o755 });
  fs.writeFileSync(path.join(user, 'User', 'settings.json'), JSON.stringify({
    ...(group === 'terminals'
      ? { 'agentBoard.openIn': 'terminal', 'agentBoard.claudePath': agent, 'agentBoard.codexPath': agent }
      : { 'agentBoard.claudePath': path.join(fakes, 'claude.js'), 'agentBoard.codexPath': path.join(fakes, 'codex.js') }),
    'workbench.startupEditor': 'none',
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'git.openRepositoryInParentFolders': 'never',
  }, null, 2));
  return { out, user };
}

/** Starts VS Code and resolves with its output once it has exited. */
function launch({ root, main, group, out, user }, report) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VSCODE|ELECTRON)_/.test(name)));
  Object.assign(env, {
    AGENT_BOARD_TEST_OUT: out,
    AGENT_BOARD_TEST_SCRIPT: path.join(root, 'script'),
    AGENT_BOARD_TEST_REPORT: report,
    AGENT_BOARD_TEST_GROUP: group,
    ANTHROPIC_API_KEY: 'must-not-arrive',
  });
  const child = spawn(process.env.VSCODE_BINARY || '/usr/share/code/code', [
    main,
    `--extensionDevelopmentPath=${repo}`,
    `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
    `--user-data-dir=${user}`,
    `--extensions-dir=${path.join(root, 'ext')}`,
    ...(HIDDEN ? ['--ozone-platform=headless'] : []),
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-updates',
    '--no-cached-data',
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });

  let output = '';
  const collect = (chunk) => { output += chunk; };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  return new Promise((resolve) => {
    let force;
    const timer = setTimeout(() => {
      output += `\nStopped VS Code after ${LIMIT / 1000} seconds.\n`;
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), 5000);
    }, LIMIT);
    const done = () => {
      clearTimeout(timer);
      clearTimeout(force);
      child.stdout.destroy(); // A helper process left behind must not keep this script waiting.
      child.stderr.destroy();
      resolve(output);
    };
    child.on('error', (error) => { output += `\n${error.message}\n`; done(); });
    child.on('exit', () => setImmediate(done));
  });
}

async function test(group) {
  const { root, main } = newRepo();
  if (process.env.KEEP === '1') console.log(`Keeps ${root}`);
  const report = path.join(root, 'report.json');
  const output = await launch({ root, main, group, ...setUp(root, group) }, report);
  if (!fs.existsSync(report)) {
    console.log(`VS Code never wrote a report about ${group}. The last lines of its output:`);
    console.log(output.trimEnd().split('\n').slice(-30).join('\n'));
    return false;
  }
  const results = JSON.parse(fs.readFileSync(report, 'utf8'));
  return STEPS[group].map((name) => {
    const result = results.find((r) => r.name === name);
    console.log(result?.ok ? `ok      ${name}` : `FAILED  ${name}: ${result ? result.error : 'did not run'}`);
    return Boolean(result?.ok);
  }).every(Boolean);
}

Promise.all(Object.keys(STEPS).map(test))
  .then((passed) => { process.exitCode = passed.every(Boolean) ? 0 : 1; })
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    if (process.env.KEEP !== '1') cleanups.forEach((fn) => fn());
  });
