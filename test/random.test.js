'use strict';

// Short runs in which the user does things in a random order, with fake agents. Whatever the order:
// never two agents at work in one folder, no message sent twice, and nothing stays busy.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { makeRepo } = require('./helpers');
const { start } = require('./stand-in');

const AGENTS = ['claude', 'astra', 'gemini'];
const STEPS = 12;

/** The same numbers on every run. */
function random(seed) {
  let state = seed;
  return (list) => {
    state = (state * 48271) % 2147483647;
    return list[state % list.length];
  };
}

/** A fake agent that writes down what it is told. */
function program(root, fake) {
  const file = path.join(root, `run-${fake}`);
  fs.writeFileSync(file, `#!${process.execPath}
process.stdin.on('data', (chunk) => require('fs').appendFileSync(${JSON.stringify(path.join(root, 'told-'))} + process.pid, chunk));
require(${JSON.stringify(path.join(__dirname, 'fakes', fake))});
`, { mode: 0o755 });
  return file;
}

async function run(t, seed) {
  const boards = [];
  t.after(() => Promise.all(boards.map((board) => board.deactivate())));
  const { root, main } = makeRepo(t);
  delete process.env.AGENT_BOARD_TEST_OUT;
  const options = {
    settings: { claudePath: program(root, 'claude.js'), codexPath: program(root, 'codex.js'), programs: { gemini: program(root, 'acp.js') } },
    storage: path.join(root, 'storage'),
    memory: new Map(),
    global: new Map([['agentBoard.connected', ['gemini']]]),
  };
  const pick = random(seed);
  const done = [];
  let board;
  let page;
  async function open() {
    boards.push(board = start(main, options));
    board.focusChat();
    page = board.sideBar;
    await page.tell({ type: 'ready' });
  }
  const chats = () => require('../lib/chat');
  const folders = () => fs.readdirSync(root).filter((name) => name.startsWith('project-')).map((name) => path.join(root, name));
  const all = () => folders().flatMap((folder) => AGENTS.flatMap((agent) =>
    [false, true].map((isReview) => chats().findChat(agent, folder, isReview)).filter(Boolean)));
  function oneEach() {
    for (const folder of folders()) {
      const atWork = all().filter((chat) => !chat.isReview && chat.task.folder === folder && (chat.isRunning() || chat.isEnding()));
      assert.ok(atWork.length <= 1, `seed ${seed}: ${atWork.map((chat) => chat.agent)} at once after ${done}`);
    }
  }
  const pending = [];
  const tell = (message, ...answers) => {
    board.answers = answers;
    pending.push(page.tell(message));
  };

  await open();
  const team = seed % 2 === 0;
  tell({ type: 'newTask', text: 'Add a button', name: 'fix', agents: team ? AGENTS.slice(0, 2) : ['claude'], ...(team && { together: true, lead: 'claude' }) });
  await pending[0]; // A window that closes takes what is still making a task with it.
  for (let step = 0; step < STEPS; step += 1) {
    await sleep(pick([0, 1, 5, 20, 60]));
    oneEach();
    const key = page.posted.findLast((message) => message.type === 'init')?.key;
    const chat = key ? all().find((one) => one.key === key) : undefined;
    const op = pick(['send', 'send', 'send', 'stop', 'switch', 'switch', 'switch', 'team', 'check', 'new', 'toggle', 'queue', 'show', 'reload']);
    done.push(op);
    if (op === 'reload') {
      await board.deactivate();
      await open();
    } else if (op === 'toggle') tell({ type: 'connect', name: pick(['on', 'off']), id: 'gemini' });
    else if (op === 'show') await (all().length ? pick(all()).show() : undefined);
    else if (!chat) continue;
    else if (op === 'send') tell({ type: 'send', text: `m${step} ${pick(['hi', 'slow', 'run', 'crash'])}` });
    else if (op === 'stop') tell({ type: 'stop' });
    else if (op === 'switch') tell({ type: 'switchAgent', agent: pick(AGENTS), model: null }, 'Stop and Switch');
    else if (op === 'team') tell({ type: 'team', name: pick(['retry', 'skip', 'end']) });
    else if (op === 'check') tell({ type: 'checkWith', agent: pick(['claude', 'astra']) });
    else if (op === 'new') tell({ type: 'action', name: 'newChat' }, 'New Conversation');
    else for (const item of chat.queue().slice(0, 2)) tell({ type: 'queue', name: pick(['sendNow', 'remove']), id: item.id });
  }
  await Promise.all(pending);

  const busy = () => all().filter((chat) => chat.status() !== 'idle' || chat.isSwitching || chat.isMoving);
  for (const end = Date.now() + 8000; busy().length && Date.now() < end; await sleep(20)) {
    for (const chat of busy()) chat.stop();
  }
  await sleep(100);
  oneEach();
  assert.deepEqual(busy().map((chat) => `${chat.agent} is ${chat.status()}`), [], `seed ${seed} after ${done}`);

  // What the user wrote last in each message that reached a program.
  const sent = fs.readdirSync(root).filter((name) => name.startsWith('told-'))
    .flatMap((name) => fs.readFileSync(path.join(root, name), 'utf8').split('\n'))
    .flatMap((line) => line.match(/(?<=(?:for you now:\\n|"))m\d+ \w+(?=")/g) || []);
  assert.deepEqual(sent.filter((text, i) => sent.indexOf(text) !== i), [], `seed ${seed} sent twice after ${done}`);
  await board.deactivate();
}

test('whatever the user does in whatever order, one agent works in a folder and nothing gets stuck', async (t) => {
  for (const seed of [3, 4, 11, 18, 25]) await t.test(`seed ${seed}`, (one) => run(one, seed));
});
