'use strict';

// The chats with the real host code and real child processes, but a stand-in for VS Code and fake
// agents (test/fakes).

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const test = require('node:test');
const { makeRepo, run } = require('./helpers');
const { start, Panel } = require('./stand-in');
const transcript = require('../media/transcript');

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(10)) {
    const result = await check();
    if (result) return result;
  }
  throw new Error(`Waited too long for: ${what}`);
}

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/**
 * A fake agent that also writes down its process number and what it is told, and waits to read
 * anything while the file `hold` exists.
 */
function program(root, fake) {
  const file = path.join(root, `run-${fake}`);
  const at = (name) => JSON.stringify(path.join(root, name));
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${at('pids')}, process.pid + '\\n');
(function begin() {
  if (fs.existsSync(${at('hold')})) return setTimeout(begin, 10);
  process.stdin.on('data', (chunk) => fs.appendFileSync(${at('told')}, chunk));
  require(${JSON.stringify(path.join(__dirname, 'fakes', fake))});
})();
`, { mode: 0o755 });
  return file;
}

function open(t, settings) {
  const { root, main } = makeRepo(t);
  const out = path.join(root, 'started');
  fs.mkdirSync(out);
  process.env.AGENT_BOARD_TEST_OUT = out;
  process.env.ANTHROPIC_API_KEY = 'must-not-arrive';
  const options = {
    settings: { claudePath: program(root, 'claude.js'), codexPath: program(root, 'codex.js'), ...settings },
    storage: path.join(root, 'storage'),
    memory: new Map(),
  };
  const boards = [start(main, options)];
  t.after(() => Promise.all(boards.map((b) => b.deactivate())));
  const read = (name) => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8') : '');
  return {
    root, main, board: boards[0], settings: options.settings,
    folder: path.join(root, 'project-fix'),
    hold: () => fs.writeFileSync(path.join(root, 'hold'), ''),
    release: () => fs.rmSync(path.join(root, 'hold')),
    told: () => read('told'),
    pids: () => read('pids').split('\n').filter(Boolean).map(Number),
    /** What a window reload does: every program ends and the extension starts again. */
    async reload() {
      await boards.at(-1).deactivate();
      boards.push(start(main, options));
      return boards.at(-1);
    },
    started: () => fs.readdirSync(out).filter((f) => f.endsWith('.json'))
      .map((f) => ({ at: fs.statSync(path.join(out, f)).mtimeMs, ...JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')) }))
      .sort((a, b) => a.at - b.at),
  };
}

/** New Task, and the page that then shows its chat says that it is there. */
async function newTask(board, agent, text, name = 'fix') {
  await board.run('newTask', undefined, name, agent, text);
  assert.deepEqual(board.errors, []);
  const page = board.sideBar;
  await page.tell({ type: 'ready' });
  return page;
}

const chatOf = (agent, folder, isReview) => require('../lib/chat').findChat(agent, folder, isReview);
const isIdle = (agent, folder, isReview) =>
  until(() => chatOf(agent, folder, isReview).status() === 'idle', 'the end of the turn');
const turnEnds = (page, n = 1) => until(() => page.events('turn').length >= n, 'the end of the turn');
const asked = (page) => until(() => page.events('ask')[0], 'a question');
const describe = async (board, index = 0) => (await board.shownItems())[index].description;
const lastInit = (page) => page.posted.findLast((m) => m.type === 'init');
const rowOf = async (board, name = 'fix') => (await board.rows()).find((r) => r.task.branch.endsWith(`/${name}`));

/** The fake reviewer takes the review's rules for a request to edit, so it asks first. */
async function refuseEdit(page) {
  const ask = await until(() => transcript.openAsks(shown(page))[0], 'a question');
  await page.tell({ type: 'answer', id: ask.id, choice: 'deny' });
}

/** What the page shows after everything it was sent. */
function shown(page) {
  const state = transcript.create();
  const init = page.posted.findLastIndex((m) => m.type === 'init');
  for (const event of page.posted[init].events) transcript.apply(state, event);
  for (const { event } of page.posted.slice(init + 1)) if (event) transcript.apply(state, event);
  return state;
}
const said = (page) => shown(page).entries.filter((e) => e.type === 'user').map((e) => e.text);

for (const [agent, label] of [['claude', 'Claude'], ['astra', 'Astra']]) {
  test(`${label}: New Task shows the chat in the side bar, and the agent gets the rules too`, async (t) => {
    const { board, folder, started, told } = open(t);
    const page = await newTask(board, label, 'Say hello');
    assert.equal(page.title, `${label} · fix`);
    await turnEnds(page);
    const init = lastInit(page);
    assert.equal(init.place, 'sideBar');
    assert.equal(init.task.agentLabel, label);
    assert.equal(init.chat.task.folder, folder);
    assert.deepEqual(said(page), ['Say hello']);
    assert.ok(shown(page).entries.some((e) => e.type === 'text' && e.text));
    assert.match(told(), /Task: fix\\n\\nSay hello\\n\\nRules:/);
    assert.equal(started().length, 1);
    assert.equal(started()[0].cwd, folder);
    if (agent === 'claude') assert.equal(started()[0].key, null);
    assert.equal(board.panels.length, 0);
    assert.equal(board.terminals.length, 0);
    await isIdle(agent, folder);
    assert.equal(await describe(board), `${label} · 0 files changed`);

    await page.tell({ type: 'send', text: 'And again' });
    await turnEnds(page, 2);
    assert.equal(told().split('Rules:').length, 2, 'the rules are sent once');
  });

  test(`${label}: a reload brings the picked chat back, which starts nothing until a message`, async (t) => {
    const { board, folder, reload, started } = open(t);
    const before = await newTask(board, label, 'slow please');
    await until(() => before.events('text').length, 'the first word');
    const { id } = shown(before).session;

    const after = await reload();
    after.focusChat();
    const page = after.sideBar;
    await page.tell({ type: 'ready' });
    const state = shown(page);
    assert.deepEqual(said(page), ['slow please']);
    assert.equal(state.busy, false);
    assert.match(state.entries.at(-1).text, /stopped because VS Code was closed or reloaded/);
    await sleep(100);
    assert.equal(started().length, 1);
    assert.equal(await describe(after), `${label} · 0 files changed`);
    await page.tell({ type: 'send', text: 'go on' });
    await turnEnds(page);
    assert.equal(started().length, 2);
    assert.equal(started()[1].cwd, folder);
    if (agent === 'claude') assert.deepEqual(started()[1].args.slice(-2), ['--resume', id]);
    else assert.equal(started()[1].thread.threadId, id);
  });
}

test('without a description the chat shows the task, and the agent is told to ask', async (t) => {
  const { board, told } = open(t);
  const page = await newTask(board, 'Claude', '');
  await turnEnds(page);
  assert.deepEqual(said(page), ['Task: fix']);
  assert.match(told(), /No description was given/);
});

test('picking another task switches the page while the first agent goes on and asks', async (t) => {
  const { board, root, hold, release } = open(t);
  const one = path.join(root, 'project-one');
  hold();
  const page = await newTask(board, 'Claude', 'run it', 'one');
  const oldKey = lastInit(page).key;
  await newTask(board, 'Claude', 'slow please', 'two');
  assert.equal(page.title, 'Claude · two');
  assert.deepEqual(said(page), ['slow please']);
  assert.equal(await describe(board), 'Claude · 0 files changed · working');
  fs.writeFileSync(path.join(one, 'x.txt'), 'x\n');
  release();

  await until(() => board.view.badge, 'the badge');
  assert.deepEqual(board.view.badge, { value: 1, tooltip: '1 question for you' });
  assert.ok(board.infos.includes('Claude needs your answer in "one": Run echo hello'));
  assert.equal(page.events('ask').length, 0);
  // Only the turn's end may have changed files, so the list was not read from Git again.
  assert.equal(await describe(board), 'Claude · 0 files changed · needs you');

  await until(() => page.events('text').length, 'the first word');
  for (const message of [{ type: 'send', text: 'stray' }, { type: 'stop' }, { type: 'action', name: 'newChat' }]) {
    await page.tell({ ...message, key: oldKey });
  }
  assert.deepEqual(said(page), ['slow please']);
  assert.equal(chatOf('claude', one).status(), 'needs you');

  await board.run('openAgent', await rowOf(board, 'one'));
  assert.equal(page.title, 'Claude · one');
  const [ask] = transcript.openAsks(shown(page));
  for (const answer of [{ id: ask.id, choice: 'everything' }, { id: 'other', choice: 'allow' }]) {
    await page.tell({ type: 'answer', ...answer });
  }
  assert.equal(page.events('asked').length, 0);
  await page.tell({ type: 'answer', id: ask.id, choice: 'allow' });
  await turnEnds(page);
  await isIdle('claude', one);
  assert.equal(shown(page).entries.find((e) => e.type === 'tool').output, 'hello\n');
  assert.equal(board.view.badge, undefined);
  assert.equal(await describe(board), 'Claude · 1 file changed');
  assert.equal(board.panels.length, 0);
});

test('a hidden chat tells the user about a question', async (t) => {
  const { board, hold, release } = open(t);
  hold();
  const page = await newTask(board, 'Claude', 'run it');
  page.visible = false;
  page.viewChanged();
  release();
  await until(() => board.infos.some((m) => m === 'Claude needs your answer in "fix": Run echo hello'), 'the message');
  assert.equal(page.events('ask').length, 0);
  // VS Code makes a new page when the view is shown again.
  page.visible = true;
  await page.tell({ type: 'ready' });
  assert.equal(transcript.openAsks(shown(page)).length, 1);
});

test('Open in tab shows the same chat twice, and closing the tab stops nothing', async (t) => {
  const { board, started } = open(t);
  const page = await newTask(board, 'Claude', 'Say hello');
  await turnEnds(page);
  await page.tell({ type: 'action', name: 'openInTab' });
  await page.tell({ type: 'action', name: 'openInTab' });
  assert.equal(board.panels.length, 1);
  const [tab] = board.panels;
  assert.equal(tab.shown, 1);
  await tab.tell({ type: 'ready' });
  assert.equal(lastInit(tab).place, 'tab');
  const from = [page.posted.length, tab.posted.length];
  await tab.tell({ type: 'send', text: 'more' });
  await turnEnds(tab);
  await turnEnds(page, 2);
  assert.deepEqual(page.posted.slice(from[0]), tab.posted.slice(from[1]));
  tab.dispose();
  await page.tell({ type: 'send', text: 'still there?' });
  await turnEnds(page, 3);
  assert.equal(started().length, 1);
});

test('with openIn set to tab, two chats are side by side; a tab comes back after a reload', async (t) => {
  const { board, reload } = open(t, { openIn: 'tab' });
  for (const name of ['one', 'two']) await board.run('newTask', undefined, name, 'Claude', 'Say hello');
  assert.deepEqual(board.panels.map((p) => p.title), ['Claude: project-one', 'Claude: project-two']);
  assert.equal(board.sideBar, undefined);
  const [first] = board.panels;
  await first.tell({ type: 'ready' });
  await board.run('openAgent', await rowOf(board, 'one'));
  assert.equal(first.shown, 1);
  assert.equal(board.panels.length, 2);
  const { chat } = lastInit(first);

  const after = await reload();
  const tab = new Panel('agentBoard.chatTab', first.title, 1);
  await after.serializer.deserializeWebviewPanel(tab, { chat, draft: 'x' });
  await tab.tell({ type: 'ready' });
  assert.deepEqual(said(tab), ['Say hello']);
  for (const odd of [undefined, {}, { chat: { task: { folder: '/x' }, agent: 'constructor' } }]) {
    const copy = new Panel('agentBoard.chatTab', first.title, 1);
    await after.serializer.deserializeWebviewPanel(copy, odd);
    assert.equal(copy.closed, true);
  }
});

test('the other agent gets its tab beside one that VS Code does not list yet', async (t) => {
  const { board } = open(t, { openIn: 'tab' }); // The stand-in never lists a chat's tab.
  await board.run('newTask', undefined, 'one', 'Claude', 'Say hello');
  await board.run('newTask', undefined, 'two', 'Astra', 'Say hello');
  assert.deepEqual(board.panels.map((p) => p.column), [-1, -2]);
});

test('New conversation asks, ends the program and begins empty, also after a reload', async (t) => {
  const { board, reload, pids } = open(t);
  const page = await newTask(board, 'Claude', 'slow please');
  await until(() => page.events('text').length, 'the first word');
  board.answers = [undefined];
  await page.tell({ type: 'action', name: 'newChat' });
  assert.equal(isAlive(pids()[0]), true);
  assert.deepEqual(said(page), ['slow please']);
  board.answers = ['New Conversation'];
  await page.tell({ type: 'action', name: 'newChat' });
  assert.equal(isAlive(pids()[0]), false);
  assert.deepEqual(shown(page).entries, []);
  const after = await reload();
  after.focusChat();
  await after.sideBar.tell({ type: 'ready' });
  assert.deepEqual(shown(after.sideBar).entries, []);
});

test('Hand Over starts a review beside the work, shows it again, or reviews again', async (t) => {
  const { board, folder, started, hold, release } = open(t);
  const page = await newTask(board, 'Claude', 'slow please');
  await until(() => page.events('text').length, 'the first word');
  fs.writeFileSync(path.join(folder, 'new.txt'), 'x\n');
  hold();
  await page.tell({ type: 'action', name: 'handOver' });
  assert.deepEqual(board.errors, []);
  await page.tell({ type: 'ready' });
  assert.equal(page.title, 'Astra review · fix');
  assert.equal(lastInit(page).task.isReview, true);
  assert.deepEqual(said(page), ['Review the changes in this task.']);
  assert.equal(chatOf('claude', folder).status(), 'working');

  const row = await rowOf(board);
  await board.run('handOver', row); // Still working, so it is shown without a question.
  release();
  await refuseEdit(page);
  await isIdle('astra', folder, true);
  assert.equal(started().length, 2);
  assert.equal(started()[1].thread.sandbox, 'read-only');

  await board.run('handOver', row, 'Show the last review');
  assert.equal(board.asked.at(-1).title, 'Astra review: fix');
  await board.run('handOver', row, undefined);
  assert.equal(started().length, 2);
  await board.run('handOver', row, 'Review again');
  await page.tell({ type: 'ready' });
  await until(() => started().length === 3, 'the second review');
  assert.deepEqual(said(page), ['Review the changes in this task.']);
  await refuseEdit(page);
  await isIdle('astra', folder, true);
  await page.tell({ type: 'action', name: 'workChat' });
  assert.equal(page.title, 'Claude · fix');
  assert.deepEqual(board.errors, []);
});

test('Move to terminal asks while the agent works, and ends its program first', async (t) => {
  const { board, folder, pids } = open(t);
  const page = await newTask(board, 'Claude', 'slow please');
  await until(() => page.events('text').length, 'the first word');
  const { id } = shown(page).session;
  board.answers = [undefined];
  await page.tell({ type: 'action', name: 'openInTerminal' });
  assert.equal(board.terminals.length, 0);

  let aliveAtStart;
  board.terminals.push = (terminal) => {
    aliveAtStart = isAlive(pids()[0]);
    return Array.prototype.push.call(board.terminals, terminal);
  };
  board.answers = ['Stop and Move'];
  const moving = page.tell({ type: 'action', name: 'openInTerminal' });
  await sleep(0); // The question has been answered; the program is still ending.
  await page.tell({ type: 'send', text: 'too late' });
  await moving;
  assert.equal(aliveAtStart, false);
  const [terminal] = board.terminals;
  assert.equal(terminal.options.cwd, folder);
  assert.deepEqual(terminal.options.shellArgs, ['--resume', id]);
  assert.equal(terminal.options.env.ANTHROPIC_API_KEY, null);

  await page.tell({ type: 'send', text: 'while it is open' });
  assert.deepEqual(page.posted.filter((m) => m.type === 'notSent').map((m) => m.text), ['too late', 'while it is open']);
  assert.match(board.errors.at(-1), /open in a terminal tab/);
  assert.deepEqual(said(page), ['slow please']);
  assert.equal(pids().length, 1);
  await board.run('openAgent', await rowOf(board));
  assert.equal(terminal.shown, 2);
});

test('a running chat keeps a terminal and the other agent out of its folder', async (t) => {
  const { board, main, folder, settings, pids } = open(t);
  const page = await newTask(board, 'Claude', 'Say hello');
  await turnEnds(page);
  await isIdle('claude', folder);
  await page.tell({ type: 'action', name: 'openInTab' });
  const [claudeTab] = board.panels;
  await claudeTab.tell({ type: 'ready' });

  run(main, 'config', 'branch.claude/fix.agentBoardAgent', 'astra');
  settings.openIn = 'terminal';
  await board.run('openAgent', await rowOf(board));
  assert.equal(claudeTab.shown, 1);
  assert.equal(board.terminals.length, 0);
  delete settings.openIn;

  board.answers = ['New Conversation']; // Ends Claude's program.
  await page.tell({ type: 'action', name: 'newChat' });
  await board.run('openAgent', await rowOf(board));
  assert.equal(page.title, 'Astra · fix');
  await page.tell({ type: 'ready' });
  await page.tell({ type: 'send', text: 'slow please' });
  await until(() => pids().length === 2, 'the second program');
  await claudeTab.tell({ type: 'send', text: 'me too' });
  assert.match(board.errors[0], /Astra is already working/);
  assert.equal(claudeTab.posted.at(-1).type, 'notSent');
  assert.equal(pids().length, 2);
});

test('a terminal that appears while a question is open is shown, not joined', async (t) => {
  const { board, main } = open(t, { openIn: 'terminal' });
  await board.run('newTask', undefined, 'fix', 'Claude', '');
  const row = await rowOf(board);
  board.terminals.length = 0;
  const other = { name: 'Astra: project-fix', shown: 0, show() { this.shown += 1; } };
  board.answers = ['Continue last conversation'];
  board.answers.shift = () => {
    board.terminals.push(other);
    return Array.prototype.shift.call(board.answers);
  };
  await board.commands['agentBoard.openAgent'](row);
  assert.deepEqual(board.terminals, [other]);
  assert.equal(other.shown, 1);
  assert.equal(run(main, 'status', '--porcelain'), '');
});

test('another window at work in the folder is left alone, and keeps its review too', async (t) => {
  const { board, root, folder, pids } = open(t);
  const page = await newTask(board, 'Claude', 'Say hello');
  await turnEnds(page);
  await isIdle('claude', folder);
  fs.writeFileSync(path.join(folder, 'new.txt'), 'x\n');
  await page.tell({ type: 'action', name: 'handOver' });
  await page.tell({ type: 'ready' });
  await refuseEdit(page);
  await isIdle('astra', folder, true);
  board.answers = ['New Conversation']; // No program of this window is left working.
  await board.run('openAgent', await rowOf(board));
  await page.tell({ type: 'ready' });
  await page.tell({ type: 'action', name: 'newChat' });

  const lock = JSON.stringify(require.resolve('../lib/folder-lock'));
  const storage = JSON.stringify(path.join(root, 'storage', 'chats'));
  const other = spawn(process.execPath, ['-e', `const lock = require(${lock});
    for (const isReview of [false, true]) lock.take(${storage}, { folder: ${JSON.stringify(folder)}, isReview });
    console.log('taken'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => other.kill('SIGKILL'));
  await once(other.stdout, 'data');

  const count = pids().length;
  await page.tell({ type: 'send', text: 'me too' });
  assert.match(board.errors.at(-1), /Another VS Code window/);
  assert.equal(page.posted.at(-1).type, 'notSent');
  await board.run('handOver', await rowOf(board), 'Review again');
  assert.match(board.errors.at(-1), /Another VS Code window/);
  assert.equal(chatOf('astra', folder, true).log().events().filter((e) => e.type === 'user').length, 1);
  assert.equal(pids().length, count);
});

test('after a crash the chat is shown again, and the next message starts the program', async (t) => {
  const { board, started } = open(t);
  const page = await newTask(board, 'Claude', 'crash now');
  await until(() => page.events('end').length, 'the crash');
  assert.match(page.events('end')[0].error, /crashed/);
  await board.run('openAgent', await rowOf(board));
  await page.tell({ type: 'ready' });
  await page.tell({ type: 'send', text: 'hello' });
  await turnEnds(page, 2);
  assert.equal(started().length, 2);
  assert.equal(shown(page).ended, false);
  assert.equal(board.panels.length, 0);
});

test('closing VS Code ends every program', async (t) => {
  const { board, pids } = open(t);
  await newTask(board, 'Claude', 'slow please', 'one');
  await newTask(board, 'Astra', 'slow please', 'two');
  await newTask(board, 'Claude', 'run it', 'three');
  await until(() => board.view.badge && pids().length === 3, 'three programs');
  assert.deepEqual(pids().map(isAlive), [true, true, true]);
  await board.deactivate();
  assert.deepEqual(pids().map(isAlive), [false, false, false]);
});

test('the page cannot make the host do anything else', async (t) => {
  const { board, folder, started } = open(t);
  const page = await newTask(board, 'Claude', 'Say hello');
  await turnEnds(page);
  await isIdle('claude', folder);
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'command:workbench.action.quit', 'vscode://x/y', '']) {
    await page.tell({ type: 'openLink', url });
  }
  assert.deepEqual(board.opened, []);
  await page.tell({ type: 'openLink', url: 'https://example.com/a' });
  assert.deepEqual(board.opened, ['https://example.com/a']);
  board.errors.length = 0;
  const questions = board.asked.length;
  for (const odd of [undefined, null, 'x', {}, { type: 'constructor' }, { type: '__proto__' }, { type: 'send' },
    { type: 'send', text: 5 }, { type: 'send', text: '  ' }, { type: 'action' },
    ...['newTask', 'openAgent', 'refresh', 'constructor'].map((name) => ({ type: 'action', name }))]) {
    await page.tell(odd);
  }
  assert.deepEqual(said(page), ['Say hello']);
  assert.equal(started().length, 1);
  assert.equal(board.asked.length, questions);
  assert.deepEqual(board.errors, []);
  const { html, options } = page.webview;
  assert.match(html, /default-src 'none'; style-src self-source; script-src 'nonce-[\w+/=]+'"/);
  assert.doesNotMatch(html, /unsafe|<script(?! nonce=)|style="|\son\w+=/);
  assert.equal(options.localResourceRoots.length, 1);
  assert.match(options.localResourceRoots[0].path, /media$/);
});

test('a chat view without a chat offers only a new task', async (t) => {
  const { board } = open(t);
  board.focusChat();
  await board.sideBar.tell({ type: 'ready' });
  assert.equal(lastInit(board.sideBar).task, undefined);
  board.answers = [undefined];
  await board.sideBar.tell({ type: 'action', name: 'handOver' });
  await board.sideBar.tell({ type: 'action', name: 'newTask' });
  assert.deepEqual(board.asked.map((q) => q.title), ['New Task: name']);
});

test('a missing program is reported before a chat opens', async (t) => {
  const { board } = open(t, { claudePath: '/not/there' });
  await board.run('newTask', undefined, 'fix', 'Claude', 'x');
  assert.equal(board.errors.length, 1);
  assert.equal(board.sideBar, undefined);
});
