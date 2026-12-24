'use strict';

// Teams from the start page to their end, with the real host code and real child processes, but a
// stand-in for VS Code and fake agents (test/fakes/script.js says what they do).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { prefixOf } = require('../lib/agents');
const { makeRepo, run } = require('./helpers');
const { start } = require('./stand-in');

async function until(check, what) {
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(10)) {
    const result = await check();
    if (result) return result;
  }
  throw new Error(`Waited too long for: ${what}`);
}

/**
 * A fake agent that writes down what it is told, and notes when it starts in a folder where another
 * program still runs.
 */
function program(root, fake) {
  const file = path.join(root, `run-${fake}`);
  const at = (name) => JSON.stringify(path.join(root, name));
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
if (process.cwd() === ${at('storage')}) delete process.env.AGENT_BOARD_TEST_SCRIPT;
else {
  if (fs.existsSync(${at('broken')} + '-' + ${JSON.stringify(fake)})) process.exit(1);
  for (const other of fs.readdirSync(${at('running')})) {
    const where = fs.readFileSync(path.join(${at('running')}, other), 'utf8');
    if (where === process.cwd() && alive(Number(other))) fs.appendFileSync(${at('clashes')}, where + ' ' + ${JSON.stringify(fake)} + '\\n');
  }
  fs.writeFileSync(path.join(${at('running')}, String(process.pid)), process.cwd());
  process.on('exit', () => fs.rmSync(path.join(${at('running')}, String(process.pid)), { force: true }));
  process.stdin.on('data', (chunk) => fs.appendFileSync(${at('told')} + '-' + process.pid, chunk));
}
require(${JSON.stringify(path.join(__dirname, 'fakes', fake))});
`, { mode: 0o755 });
  return file;
}

function open(t, settings) {
  const boards = [];
  t.after(() => Promise.all(boards.map((board) => board.deactivate())));
  const { root, main } = makeRepo(t);
  for (const name of ['script', 'running']) fs.mkdirSync(path.join(root, name));
  process.env.AGENT_BOARD_TEST_SCRIPT = path.join(root, 'script');
  delete process.env.AGENT_BOARD_TEST_OUT;
  t.after(() => delete process.env.AGENT_BOARD_TEST_SCRIPT);
  const options = {
    settings: {
      claudePath: program(root, 'claude.js'), codexPath: program(root, 'codex.js'),
      programs: { gemini: program(root, 'acp.js') }, ...settings,
    },
    storage: path.join(root, 'storage'),
    memory: new Map(),
    global: new Map([['agentBoard.connected', ['gemini']]]),
  };
  boards.push(start(main, options));
  const at = {
    root, main, board: boards[0], memory: options.memory,
    folder: (agent) => path.join(root, `project-fix-${prefixOf(agent)}`),
    /** What the agent does in its next turns in the task of `of`. */
    will: (of, steps, agent = of) => fs.writeFileSync(path.join(root, 'script', `project-fix-${prefixOf(of)}.${agent}.json`), JSON.stringify(steps)),
    team: () => options.memory.get('agentBoard.teams')?.at(-1),
    reaches: (step, status = 'running') =>
      until(() => at.team()?.step === step && at.team().status === status, `${step} ${status}, not ${at.team()?.step} ${at.team()?.status} ${at.team()?.reason}`),
    chat: (agent, of = agent, isReview = false) => require('../lib/chat').findChat(agent, at.folder(of), isReview),
    /** The messages that reached the programs. */
    prompts: () => fs.readdirSync(root).filter((name) => name.startsWith('told-'))
      .flatMap((name) => fs.readFileSync(path.join(root, name), 'utf8').split('\n').filter(Boolean)).flatMap((line) => {
        const sent = JSON.parse(line);
        if (sent.method === 'turn/start') return [sent.params.input[0].text];
        if (sent.method === 'session/prompt') return [sent.params.prompt[0].text];
        const content = sent.type === 'user' && sent.message.content;
        return content ? [Array.isArray(content) ? content.find((part) => part.type === 'text').text : content] : [];
      }),
    clashes: () => (fs.existsSync(path.join(root, 'clashes')) ? fs.readFileSync(path.join(root, 'clashes'), 'utf8') : ''),
    async page() {
      const board = boards.at(-1);
      board.focusChat();
      await board.sideBar.tell({ type: 'ready' });
      return board.sideBar;
    },
    async reload() {
      await boards.at(-1).deactivate();
      boards.push(start(main, options));
      return boards.at(-1);
    },
  };
  return at;
}

const lastInit = (page) => page.posted.findLast((m) => m.type === 'init');
const teamShown = (page) => page.events('team').at(-1)?.team ?? lastInit(page).team;

/** The start page asks for a team; resolves with the page, which then shows the lead. */
async function newTeam(at, agents = ['claude', 'astra'], more = {}) {
  await require('../lib/chat').showStart();
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'Add a button', name: 'fix', agents, together: true, lead: agents[0], ...more });
  assert.deepEqual(at.board.errors, []);
  return page;
}

test('a team of two goes from the start page to the end, and the panel stays where the user put it', async (t) => {
  const at = open(t);
  at.will('claude', [{ say: ['mine'], write: 'mine.txt' }, { say: ['combined'] }, { say: ['fixed'] }]);
  at.will('astra', [{ say: ['theirs'], write: 'theirs.txt' }, { say: ['I will look first.', 'mine.txt:1 is wrong'] }]);
  const page = await newTeam(at);
  assert.equal(page.title, 'Claude · fix-claude');
  assert.equal(teamShown(page).members.length, 2);
  assert.ok(teamShown(page).members.every((member) => member.key && !member.folder));
  await require('../lib/chat').showStart(); // The user goes elsewhere.
  await at.reaches('fix', 'done');
  const prompts = at.prompts();
  assert.equal(prompts.length, 5);
  assert.equal(prompts.filter((text) => /^Task: fix-[^]*Add a button[^]*You are in a team with/.test(text)).length, 2);
  assert.match(prompts.find((text) => text.startsWith('Team: Codex did')), /theirs[^]*\+astra wrote this/);
  assert.match(prompts.find((text) => text.startsWith('Team: Codex checked')), /mine\.txt:1 is wrong/);
  assert.equal(lastInit(page).key, '', 'a team never changes what the panel shows');
  assert.equal(at.board.panels.length, 0);
  // Nothing is said of a step, only of the end.
  assert.deepEqual(at.board.infos, ['The team has finished in "fix-claude".']);
  assert.deepEqual(at.chat('claude').log().events().filter((e) => e.type === 'user').map((e) => Boolean(e.team)), [false, true, true],
    'only the task is what the user wrote');
  const rows = await at.board.rows();
  assert.ok(rows.every((row) => !row.team));
  // Also when the team is over, its tasks are copies for one result and do not warn of each other.
  const [one, two] = at.team().members.map((member) => member.task);
  assert.equal(require('../lib/chat').sameTeam(one, two), true);
  assert.equal(require('../lib/chat').sameTeam(one, { ...two, branch: 'codex/later' }), false);
  assert.equal(at.clashes(), '');
  assert.equal(at.chat('claude').isRunning(), true);
  assert.equal(at.chat('astra').isRunning(), false, 'the program of a helper does not stay in memory');
  await at.chat('astra').send('And now?');
  await until(() => at.chat('astra').status() === 'idle', 'the helper to answer again');
});

test('the members of a team each get their own model', async (t) => {
  const at = open(t);
  await newTeam(at, ['claude', 'astra'], { models: { claude: 'x', astra: 'y', gemini: 'z' } });
  await at.reaches('fix', 'done');
  assert.deepEqual([at.chat('claude').options().model, at.chat('astra').options().model], ['x', 'y']);
});

test('a team of three with a question: no agent starts where another works, and nothing is said of a step', async (t) => {
  const at = open(t);
  at.will('claude', [{ slow: false, say: ['mine'] }, { ask: true }]);
  at.will('gemini', [{ say: ['third'], write: 'third.txt' }, { say: ['No problems found.'] }]);
  at.will('astra', [{ say: ['theirs'] }, { say: ['**No problems found.**'] }]);
  const page = await newTeam(at, ['claude', 'astra', 'gemini']);
  await at.reaches('combine');
  const asking = at.chat('claude');
  await until(() => asking.status() === 'needs you', 'the question');
  const rows = await at.board.rows();
  assert.deepEqual(rows.map((row) => row.team).sort(), ['team', 'team', 'team, leads']);
  assert.equal(at.team().step, 'combine', 'the team waits for the answer');
  await page.tell({ type: 'answer', id: asking.log().openAsks()[0].id, choice: 'allow' });
  await at.reaches('check', 'done');
  assert.match(at.prompts().find((text) => text.startsWith('Team: Codex and Gemini did')), /\+gemini wrote this/);
  assert.equal(at.prompts().length, 3 + 1 + 2);
  assert.ok(!at.board.infos.some((text) => /(Claude|Codex|Gemini) finished/.test(text)), at.board.infos.join());
  assert.equal(at.clashes(), '');
});

test('one fails: Try Again asks to go on, Go On Without It leaves a helper out, End stops', async (t) => {
  const at = open(t);
  at.will('astra', [{ fail: true }, { fail: true }]);
  at.will('gemini', [{ slow: true }]);
  const page = await newTeam(at, ['claude', 'astra', 'gemini']);
  await at.reaches('work', 'paused');
  assert.equal(at.team().reason, 'Codex could not finish.');
  await page.tell({ type: 'team', name: 'retry' });
  await until(() => at.prompts().includes('Go on where you stopped.'), 'the go on');
  await at.reaches('work', 'paused');
  await page.tell({ type: 'team', name: 'skip' });
  assert.equal(at.team().members[1].isOut, true);
  assert.equal(at.team().status, 'running');
  await page.tell({ type: 'team', name: 'end' });
  assert.equal(at.team().status, 'ended');
  const count = at.prompts().length;
  await at.chat('gemini').stop();
  await sleep(200);
  assert.equal(at.prompts().length, count);
  assert.equal(at.clashes(), '');
});

test('a new conversation in a working member pauses the team, and Try Again sends the step again', async (t) => {
  const at = open(t);
  at.will('astra', [{ slow: true }]);
  const page = await newTeam(at);
  const chat = at.chat('astra');
  await until(() => chat.log().events().some((e) => e.type === 'text'), 'the first word');
  await chat.startOver();
  await at.reaches('work', 'paused');
  assert.equal(at.team().reason, 'Codex was interrupted.');
  await page.tell({ type: 'team', name: 'retry' });
  await at.reaches('fix', 'done');
  assert.ok(!at.prompts().includes('Go on where you stopped.'));
});

test('after a reload nothing is sent by itself, and Try Again goes on', async (t) => {
  const at = open(t);
  at.will('astra', [{ slow: true }]);
  await newTeam(at);
  await until(() => at.chat('claude')?.outcome() === 'done' && at.chat('astra').log().events().some((e) => e.type === 'text'), 'one done, one at work');
  const count = at.prompts().length;
  await at.reload();
  const page = await at.page();
  assert.equal(lastInit(page).team.status, 'paused');
  assert.match(lastInit(page).team.reason, /closed or reloaded/);
  await sleep(300);
  assert.equal(at.prompts().length, count);
  await page.tell({ type: 'team', name: 'retry' });
  await at.reaches('fix', 'done');
  assert.equal(at.prompts().filter((text) => text === 'Go on where you stopped.').length, 1);
  assert.equal(at.clashes(), '');
});

test('what was saved and is damaged is dropped', async (t) => {
  const at = open(t);
  at.memory.set('agentBoard.teams', [null, 1, { id: 'x' }, { id: 'y', kind: '__proto__', members: [] }]);
  await at.reload();
  const page = await newTeam(at);
  await at.reaches('fix', 'done');
  assert.equal(at.memory.get('agentBoard.teams').length, 1);
  assert.ok(teamShown(page));
});

test('a member whose agent is switched goes on in the team', async (t) => {
  const at = open(t);
  at.will('astra', [{ slow: true }]);
  const page = await newTeam(at);
  const chat = at.chat('astra');
  await until(() => chat.log().events().some((e) => e.type === 'text'), 'the first word');
  await chat.show();
  at.board.answers = ['Stop and Switch'];
  await page.tell({ type: 'switchAgent', agent: 'gemini', model: null });
  assert.deepEqual(at.board.errors, []);
  assert.equal(at.team().members[1].agent, 'gemini');
  assert.equal(at.team().status, 'paused');
  assert.match(at.team().reason, /Gemini took over from Codex/);
  assert.equal(teamShown(page).members[1].label, 'Gemini');
  await page.tell({ type: 'team', name: 'retry' });
  await at.reaches('fix', 'done');
  assert.equal(at.clashes(), '');
});

test('removing the task of a member ends the team, also after a reload', async (t) => {
  const at = open(t);
  at.will('astra', [{ fail: true }]);
  await newTeam(at);
  await at.reaches('work', 'paused');
  await at.reload();
  const row = (await at.board.rows()).find((one) => one.task.folder === at.folder('astra'));
  await at.board.run('removeTask', row, 'Remove Folder and Branch');
  assert.equal(fs.existsSync(at.folder('astra')), false);
  assert.equal(at.team().status, 'ended');
  assert.equal(at.team().reason, 'A task of the team was removed.');
});

/** One finished chat of Claude, shown. */
async function oneChat(at) {
  await at.board.run('newTask', { name: 'fix', agents: ['claude'], text: 'Add a button' });
  const page = await at.page();
  const chat = require('../lib/chat').findChat('claude', path.join(at.root, 'project-fix'));
  await until(() => chat.outcome() === 'done' && chat.status() === 'idle', 'the answer');
  return { page, chat };
}

test('Check with: from the review to the fix, and no fix when nothing is found', async (t) => {
  const at = open(t);
  const { page, chat } = await oneChat(at);
  const { folder } = chat.task;
  const script = (agent, steps) => fs.writeFileSync(path.join(at.root, 'script', `project-fix.${agent}.json`), JSON.stringify(steps));
  await page.tell({ type: 'checkWith', agent: 'astra' });
  assert.match(at.board.errors.pop(), /has no changes yet/);
  assert.equal(at.team(), undefined);

  fs.writeFileSync(path.join(folder, 'new.txt'), 'x\n');
  script('astra', [{ say: ['new.txt:1 is wrong'] }]);
  await page.tell({ type: 'checkWith', agent: 'astra' });
  await at.reaches('fix', 'done');
  // Only a review may run beside the work. This also shows that such a meeting would be noticed.
  assert.equal(at.clashes(), `${folder} codex.js\n`);
  assert.match(at.prompts().find((text) => text.startsWith('Review:')), /git diff [0-9a-f]{40}[^]*write exactly: No problems found\./);
  assert.match(at.prompts().find((text) => text.startsWith('Team: Codex checked your work')), /new\.txt:1 is wrong/);
  assert.equal(lastInit(page).chat.isReview, false, 'the panel stays on the work');
  assert.equal(teamShown(page).status, 'done');

  script('astra', [{ say: ['I will look.', 'No problems found.'] }]);
  const count = at.prompts().length;
  await page.tell({ type: 'checkWith', agent: 'astra' });
  await at.reaches('check', 'done');
  assert.equal(at.prompts().length, count + 1);

  const shownBefore = at.board.sideBar.title;
  const { key } = teamShown(page).members[1];
  await page.tell({ type: 'team', name: 'show', member: key });
  assert.notEqual(at.board.sideBar.title, shownBefore);
  assert.equal(lastInit(page).chat.isReview, true);
});

test('a page that sends nonsense changes nothing', async (t) => {
  const at = open(t);
  const { page } = await oneChat(at);
  for (const agent of ['claude', 'gemini', '__proto__', 'constructor', 7, null, ['astra']]) {
    await page.tell({ type: 'checkWith', agent });
    assert.equal(at.board.errors.length, 1, String(agent));
    at.board.errors.length = 0;
  }
  for (const message of [{ name: 'retry' }, { name: '__proto__' }, { name: 7 }, { name: 'show', member: 'x' }, {}]) {
    await page.tell({ type: 'team', ...message });
    await page.tell({ type: 'team', ...message, key: '["/etc","claude",false]' });
  }
  assert.deepEqual(at.board.errors, []);
  assert.equal(at.team(), undefined);

  await require('../lib/chat').showStart();
  await page.tell({ type: 'ready' });
  const worktrees = () => run(at.main, 'worktree', 'list');
  const before = worktrees();
  const odd = [
    { agents: ['claude'], lead: 'claude' }, { agents: ['claude', 'astra'], lead: 'gemini' }, { agents: ['claude', 'astra'], lead: '__proto__' },
    { agents: ['claude', 'astra'], lead: 0 }, { agents: ['claude', 'astra'] }, { agents: ['claude', 'astra'], lead: 'claude', together: 'yes' },
    { agents: ['claude', 'claude'], lead: 'claude' }, { agents: ['claude', '__proto__'], lead: 'claude' }, { agents: 'claude', lead: 'claude' },
  ];
  for (const message of odd) {
    at.board.errors.length = 0;
    await page.tell({ type: 'newTask', text: 'x', together: true, ...message });
    assert.equal(at.board.errors.length, 1, JSON.stringify(message));
  }
  assert.equal(worktrees(), before);
});

test('with agents in terminals a team is refused before anything is made', async (t) => {
  const at = open(t, { openIn: 'terminal' });
  await require('../lib/chat').showStart();
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'x', agents: ['claude', 'astra'], together: true, lead: 'claude' });
  assert.match(at.board.errors[0], /only work together in chats/);
  assert.equal(run(at.main, 'branch', '--list', '*/*'), '');
});

/** Makes no folder for `agent`, until the test ends. */
function noFolderFor(t, agent) {
  const gitLib = require('../lib/git');
  const real = gitLib.createTask;
  t.after(() => { gitLib.createTask = real; });
  gitLib.createTask = (main, id, name) => (id === agent ? Promise.reject(new Error('the disk is full')) : real(main, id, name));
}

async function askForTeam(at, lead) {
  await require('../lib/chat').showStart();
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'x', name: 'fix', agents: ['claude', 'astra', 'gemini'], together: true, lead });
  return page;
}

test('a team is made of the tasks that could be made', async (t) => {
  const at = open(t);
  noFolderFor(t, 'gemini');
  await askForTeam(at, 'claude');
  assert.match(at.board.errors[0], /The Gemini task could not be: the disk is full/);
  await at.reaches('fix', 'done');
  assert.deepEqual(at.team().members.map((member) => member.agent), ['claude', 'astra']);
});

test('without the lead they start as with Compare', async (t) => {
  const at = open(t);
  noFolderFor(t, 'claude');
  await askForTeam(at, 'claude');
  await until(() => at.chat('astra')?.outcome() === 'done' && at.chat('gemini')?.outcome() === 'done', 'both answers');
  assert.equal(at.team(), undefined);
});

test('Compare: one that cannot start does not stop the others', async (t) => {
  const at = open(t);
  const chats = require('../lib/chat');
  const real = chats.startChat;
  chats.startChat = (task, agent, ...rest) => (agent === 'claude' ? Promise.reject(new Error('it broke')) : real(task, agent, ...rest));
  await at.board.run('newTask', { name: 'fix', agents: ['claude', 'astra'], text: 'x' });
  assert.deepEqual(at.board.errors, ['Claude could not start: it broke']);
  await until(() => at.chat('astra')?.outcome() === 'done', 'the other one');
});

/** A new team whose first messages are still on their way: the copies of the files are being saved. */
async function leavingTeam(at, more) {
  await require('../lib/chat').showStart();
  const page = await at.page();
  const made = page.tell({
    type: 'newTask', text: 'Add a button', name: 'fix', agents: ['claude', 'astra'], together: true, lead: 'claude', ...more,
  });
  await until(() => at.chat('claude')?.status() === 'working', 'sending');
  return { page, made };
}

test('a step that had not left when VS Code closed does not wait in line, and its chat keeps the mode', async (t) => {
  const at = open(t);
  await leavingTeam(at, { options: { mode: 'plan' } });
  await at.reload();
  const chat = require('../lib/chat').getChat(at.team().members[0].task, 'claude');
  assert.deepEqual([chat.queue(), chat.options().mode], [[], 'plan']);
});

test('nothing leaves any more once the team is ended', async (t) => {
  const at = open(t);
  const { page, made } = await leavingTeam(at);
  await at.chat('claude').show();
  await page.tell({ type: 'team', name: 'end' });
  await made;
  assert.deepEqual([at.team().status, at.prompts()], ['ended', []]);
  assert.equal(at.chat('claude').status(), 'idle');
});

test('a step that has not left yet does not go to the agent the chat is switched to', async (t) => {
  const at = open(t);
  const { page, made } = await leavingTeam(at);
  await at.chat('claude').show();
  at.board.answers = ['Stop and Switch'];
  await page.tell({ type: 'switchAgent', agent: 'gemini', model: null });
  await made;
  assert.deepEqual(at.chat('gemini', 'claude').queue(), []);
  await at.reaches('work', 'paused');
});

test('Try Again sends the whole step to an agent whose program did not start', async (t) => {
  const at = open(t);
  fs.writeFileSync(path.join(at.root, 'broken-claude.js'), '');
  const page = await newTeam(at);
  await at.reaches('work', 'paused');
  fs.rmSync(path.join(at.root, 'broken-claude.js'));
  await page.tell({ type: 'team', name: 'retry' });
  await at.reaches('fix', 'done');
  const prompts = at.prompts();
  assert.equal(prompts.filter((text) => text.startsWith('Task:')).length, 2, 'both got the task');
  assert.ok(!prompts.includes('Go on where you stopped.'));
});

test('a message that stayed in line does not leave a team running with nobody at work', async (t) => {
  const at = open(t);
  const folder = path.join(at.root, 'project-fix');
  const mine = () => require('../lib/chat').findChat('claude', folder);
  await require('../lib/chat').showStart();
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'Add a button', name: 'fix', agents: ['claude'] });
  await until(() => mine()?.outcome() === 'done' && mine().status() === 'idle', 'the first turn');
  await mine().show();
  fs.writeFileSync(path.join(folder, 'new.txt'), 'x');
  fs.writeFileSync(path.join(at.root, 'script', 'project-fix.claude.json'), JSON.stringify([{ slow: true }]));
  await page.tell({ type: 'send', text: 'more' });
  await page.tell({ type: 'send', text: 'waiting' });
  await until(() => mine().log().events().filter((e) => e.type === 'text').length > 1, 'the slow answer');
  await page.tell({ type: 'stop' });
  await until(() => mine().status() === 'idle', 'the stop');
  await page.tell({ type: 'checkWith', agent: 'astra' });
  await until(() => at.team()?.status === 'paused', 'the team to say that it waits');
  assert.equal(at.team().reason, 'A message is waiting in the chat of Claude. Send it or remove it.');
  await page.tell({ type: 'queue', name: 'remove', id: mine().queue()[0].id });
  await until(() => at.team().status === 'done', 'the team to go on');
});

test('a team waits for the helpers of a member, and its next step is not another message for that', async (t) => {
  const at = open(t);
  fs.writeFileSync(path.join(at.root, 'script', 'only-listed'), '');
  at.will('astra', [{ say: ['Codex did it.'] }]);
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'background', name: 'fix', agents: ['claude', 'astra'], together: true, lead: 'claude' });
  await until(() => at.chat('claude')?.status() === 'background' && at.chat('claude').outcome() === 'done'
    && at.chat('astra')?.status() === 'idle', 'the helper');
  await sleep(200);
  assert.equal(at.team().step, 'work');
  assert.equal(at.prompts().length, 2);
  at.will('claude', [{ say: ['Combined.'] }]);
  fs.writeFileSync(path.join(at.folder('claude'), 'release'), '');
  await until(() => at.team().step !== 'work', 'the next step');
  assert.equal(at.team().step, 'combine');
});

test('Stop on a member whose helpers go on pauses the team', async (t) => {
  const at = open(t);
  fs.writeFileSync(path.join(at.root, 'script', 'only-listed'), '');
  at.will('astra', [{ say: ['Codex did it.'] }]);
  const page = await at.page();
  await page.tell({ type: 'newTask', text: 'background', name: 'fix', agents: ['claude', 'astra'], together: true, lead: 'claude' });
  await until(() => at.chat('claude')?.status() === 'background' && at.chat('astra')?.status() === 'idle', 'the helper');
  at.chat('claude').stop();
  await at.reaches('work', 'paused');
  assert.equal(at.prompts().length, 2);
});
