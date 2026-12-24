'use strict';

// Loaded by VS Code (see run.js). `vscode` is required inside run() so run.js can read STEPS.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const gitLib = require('../../lib/git');
const agentsLib = require('../../lib/agents');
const { run: git } = require('../helpers');

// Each group runs in a VS Code of its own, at the same time as the other.
const STEPS = {
  terminals: [
    'the commands are registered',
    'New Task starts Claude and Astra in their task folders',
    'the two tabs are side by side in the editor area',
    'a hostile description arrives unchanged and runs nothing',
    'Review Changes shows the changes in the panel, and opens the diff with the original text',
    'Hand Over opens a read-only review beside the first tab',
    'Open Agent does not start a second tab',
    'Review Changes stays quick with 20,000 new files',
    'Finish Task merges the work and removes the folder and branch',
  ],
  chats: [
    'New Task shows the chats of Claude and Astra in the side bar',
    'the list in the panel shows the tasks',
    'a task for both agents opens no editor tab',
    'Open in tab puts two chats side by side',
    'an answer in the chat reaches the agent',
    'Hand Over shows a review chat in the side bar',
    'closing a tab stops nothing, and the chat goes on in the side bar',
    'the list takes groups and a pin',
    'Show Agents Side by Side opens two chats in two columns',
    'a chat goes from one agent to another',
    'a team of two does a task from start to end',
  ],
};

/** Waits up to 10 seconds for `check` to return something truthy. */
async function until(check, what) {
  const end = Date.now() + 10_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function run() {
  const vscode = require('vscode');
  const { AGENT_BOARD_TEST_OUT: out, AGENT_BOARD_TEST_REPORT: report, AGENT_BOARD_TEST_GROUP: group } = process.env;
  const root = path.dirname(report);
  const project = vscode.workspace.workspaceFolders[0].uri.fsPath;
  const before = new Set(vscode.window.terminals);

  let answers = [];
  let notices = [];
  let errors = [];
  const answer = (question) => {
    if (!answers.length) errors.push(`unexpected question: ${question}`);
    return answers.shift();
  };
  // What the side bar page is sent. Its view is only made once it is shown, so this is set up first.
  const posted = [];
  let fromPage; // Hands the extension what the side bar page would send.
  const register = vscode.window.registerWebviewViewProvider;
  vscode.window.registerWebviewViewProvider = (id, provider, options) => register(id, {
    resolveWebviewView(view, ...rest) {
      const post = view.webview.postMessage.bind(view.webview);
      view.webview.postMessage = (message) => {
        posted.push(message);
        return post(message);
      };
      const listen = view.webview.onDidReceiveMessage;
      view.webview.onDidReceiveMessage = (handler, ...more) => {
        fromPage = handler;
        return listen(handler, ...more);
      };
      return provider.resolveWebviewView(view, ...rest);
    },
  }, options);
  const lastPosted = (type) => posted.findLast((message) => message.type === type);

  // The extension asks and tells through lib/dialogs.js, and loads this same module.
  const dialogs = require('../../lib/dialogs');
  Object.assign(dialogs, {
    input: async ({ title }) => answer(title),
    pick: async (items, { title, many }) => {
      const label = answer(title);
      return many ? items.filter((item) => label.includes(item.label)) : items.find((item) => item.label === label);
    },
    confirm: async (title) => answer(title),
    tell: async (level, text) => { (level === 'error' ? errors : notices).push(text); },
    news: async (text) => { notices.push(text); },
  });
  // And it shows changes through lib/chat.js, whose view can also open the diff editor.
  const chatModule = require('../../lib/chat');
  const showChanges = chatModule.showChanges;
  let view;
  chatModule.showChanges = (shown) => {
    view = shown;
    return showChanges(shown);
  };

  /** Runs an Agent Board command, answering its questions in order. */
  async function command(name, row, ...replies) {
    answers = replies;
    errors = [];
    notices = [];
    await vscode.commands.executeCommand(`agentBoard.${name}`, row);
    assert.deepEqual(errors, []);
    assert.deepEqual(answers, [], 'not every answer was asked for');
  }

  async function rowFor(name) {
    const { tasks } = await gitLib.listTasks(project);
    const task = tasks.find((t) => t.branch.endsWith(`/${name}`));
    assert.ok(task, `no task "${name}"`);
    return { task, agent: task.agent };
  }

  const received = () => fs.readdirSync(out)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(fs.readFileSync(path.join(out, file), 'utf8')));
  const startedIn = (folder, matches = () => true) =>
    until(() => received().find((r) => r.cwd === folder && matches(r)), `the fake agent in ${folder}`);

  const terminal = (name) => vscode.window.terminals.find((t) => t.name === name);
  const columnOf = (label) => until(() => vscode.window.tabGroups.all.find((group) =>
    group.tabs.some((tab) => tab.label === label && tab.input instanceof vscode.TabInputTerminal),
  )?.viewColumn, `an editor tab "${label}"`);

  function expectedArgs(agent, task, name, description) {
    const config = vscode.workspace.getConfiguration('agentBoard');
    const prompt = agentsLib.taskPrompt({ ...task, name, description });
    return agentsLib.buildLaunch(agent, 'new', prompt, {
      claudePath: config.get('claudePath'),
      codexPath: config.get('codexPath'),
      astraModel: config.get('astraModel'),
    }).args;
  }

  async function newTask(name, agent, description) {
    const { label } = agentsLib.AGENTS[agent];
    await command('newTask', undefined, name, label, description);
    const { task } = await rowFor(name);
    await until(() => terminal(`${label}: project-${name}`), `the terminal for "${name}"`);
    const got = await startedIn(task.folder);
    assert.equal(got.tty, true);
    assert.deepEqual(got.args, expectedArgs(agent, task, name, description));
    // Astra keeps the variable: that shows the dummy key did reach the terminals.
    assert.equal(got.key, agent === 'claude' ? null : 'must-not-arrive');
    return got;
  }

  /** Review Changes, up to the list in the panel. */
  async function review(row, title) {
    view = undefined;
    posted.length = 0;
    await command('reviewChanges', row);
    await until(() => lastPosted('changes')?.title === title, `"${title}" in the panel`);
    assert.equal(lastPosted('changes').id, view?.id);
  }

  // The extension loaded this same module, so these are its own chats.
  const findChat = (...args) => require('../../lib/chat').findChat(...args);
  const eventsOf = (chat, type) => chat.log().events().filter((e) => e.type === type);
  const chatTabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputWebview);
  const chatColumn = (label) => until(() => vscode.window.tabGroups.all.find((group) =>
    group.tabs.some((tab) => tab.label === label && tab.input instanceof vscode.TabInputWebview),
  )?.viewColumn, `a chat tab "${label}"`);
  const openIn = (place) =>
    vscode.workspace.getConfiguration('agentBoard').update('openIn', place, vscode.ConfigurationTarget.Global);

  async function newChat(name, agent, description) {
    await command('newTask', { name, agents: [agent], text: description });
    const { task } = await rowFor(name);
    const chat = findChat(agent, task.folder);
    assert.ok(chat, 'no chat opened');
    await until(() => chat.isReady(), 'the page in the chat');
    return chat;
  }

  const answered = async (chat) => {
    await until(() => chat.status() === 'idle' && eventsOf(chat, 'text').length, 'an answer');
    assert.deepEqual(eventsOf(chat, 'end'), []);
  };

  const terminals = [
    async () => {
      await vscode.extensions.getExtension('local.agent-board').activate();
      const commands = await vscode.commands.getCommands(true);
      const wanted = ['newTask', 'refresh', 'openAgent', 'reviewChanges', 'handOver'].map((n) => `agentBoard.${n}`);
      assert.deepEqual(wanted.filter((id) => !commands.includes(id)), []);
    },
    async () => {
      await newTask('one', 'claude', 'first');
      await newTask('two', 'astra', 'second');
    },
    async () => {
      assert.notEqual(await columnOf('Claude: project-one'), await columnOf('Astra: project-two'));
    },
    async () => {
      const bait = path.join(root, 'BAIT');
      const description = `-x "q" 'q' $(touch ${bait}); touch ${bait}`;
      const got = await newTask('hostile', 'claude', description);
      assert.ok(got.args.at(-1).includes(description));
      assert.equal(fs.existsSync(bait), false);
    },
    async () => {
      const row = await rowFor('one');
      const { folder } = row.task;
      fs.writeFileSync(path.join(folder, 'a.txt'), 'two\n');
      fs.rmSync(path.join(folder, 'gone.txt'));
      fs.writeFileSync(path.join(folder, 'utf16.txt'), Buffer.from('\ufefftea\n', 'utf16le'));
      fs.writeFileSync(path.join(folder, 'new file.txt'), 'new\n');

      let resources;
      const real = vscode.commands.executeCommand;
      const spy = (id, ...args) => {
        if (id === 'vscode.changes') resources = args[1];
        return real(id, ...args);
      };
      try { vscode.commands.executeCommand = spy; } catch { /* noticed below: resources stays empty */ }
      const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs)
        .filter((tab) => tab.label.includes('Changes: one')).length;
      const had = tabs();
      try {
        await review(row, 'Changes: one');
        assert.equal(tabs(), had, 'no diff editor unless it is asked for');
        await view.openInEditor();
      } finally {
        if (vscode.commands.executeCommand === spy) vscode.commands.executeCommand = real;
      }
      await until(() => tabs() > had, 'a "Changes: one" tab');

      assert.ok(resources, 'could not see what was passed to vscode.changes');
      for (const [file, text] of [['a.txt', 'one\n'], ['utf16.txt', 'café\n']]) {
        const [, original] = resources.find(([uri]) => path.basename(uri.fsPath) === file);
        assert.equal((await vscode.workspace.openTextDocument(original)).getText(), text);
      }
    },
    async () => {
      const row = await rowFor('one');
      await command('handOver', row);
      await until(() => terminal('Astra review: project-one'), 'the review terminal');
      await startedIn(row.task.folder, (r) => r.args.join(' ').includes('-s read-only'));
      assert.notEqual(await columnOf('Astra review: project-one'), await columnOf('Claude: project-one'));
    },
    async () => {
      const row = await rowFor('one');
      await columnOf('Claude: project-one');
      const count = vscode.window.terminals.length;
      await command('openAgent', row);
      assert.equal(vscode.window.terminals.length, count);
    },
    async () => {
      const row = await rowFor('two');
      const generated = path.join(row.task.folder, 'generated');
      fs.mkdirSync(generated);
      for (let i = 0; i < 20_000; i += 1) fs.writeFileSync(path.join(generated, `${i}.txt`), 'x\n');
      const start = Date.now();
      await review(row, 'Changes: two');
      const seconds = (Date.now() - start) / 1000;
      assert.match(lastPosted('changes').detail, /first 1000 of 20000 files/);
      notices = [];
      await view.openInEditor();
      assert.match(notices.join(), /first 300 of 20000 changed files/);
      assert.ok(seconds < 10, `took ${seconds} seconds`);
    },
    async () => {
      await newTask('done', 'claude', 'finish me');
      const row = await rowFor('done');
      const { folder, branch } = row.task;
      // Its tab has to go first: an agent at work blocks finishing.
      terminal('Claude: project-done').dispose();
      await until(() => !terminal('Claude: project-done'), 'the tab to close');
      fs.writeFileSync(path.join(folder, 'finished.txt'), 'x\n');
      git(folder, 'add', '-A');
      git(folder, 'commit', '-q', '-m', 'finished');
      await command('finish', row, 'Merge', 'Remove Folder and Branch');
      assert.equal(fs.existsSync(path.join(project, 'finished.txt')), true);
      assert.equal(fs.existsSync(folder), false);
      assert.equal(git(project, 'branch', '--list', branch), '');
    },
  ];

  const chats = [
    async () => {
      const extension = vscode.extensions.getExtension('local.agent-board');
      assert.equal(extension.isActive, false, 'the extension started before the page could be watched');
      await extension.activate();
      const count = vscode.window.terminals.length;
      await answered(await newChat('three', 'claude', 'say hello'));
      await answered(await newChat('four', 'astra', 'say hello'));
      assert.equal(vscode.window.terminals.length, count);
      assert.deepEqual(chatTabs(), []);
    },
    async () => {
      const names = () => lastPosted('tasks')?.groups.flatMap((group) => group.tasks.map((task) => task.name));
      await until(() => ['three', 'four'].every((name) => names()?.includes(name)), 'both tasks in the list of the panel');
    },
    async () => {
      const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs).map((tab) => tab.label);
      const had = tabs();
      await command('newTask', { name: 'pair', agents: ['claude', 'astra'], text: 'say hello' });
      for (const [agent, name] of [['claude', 'pair-claude'], ['astra', 'pair-astra']]) {
        await answered(findChat(agent, (await rowFor(name)).task.folder));
      }
      assert.deepEqual(tabs(), had);
    },
    async () => {
      await openIn('tab');
      try {
        for (const name of ['three', 'four']) await command('openAgent', await rowFor(name));
        const columns = [await chatColumn('Claude: three'), await chatColumn('Astra: four')];
        assert.notEqual(...columns);
      } finally {
        await openIn(undefined);
      }
    },
    async () => {
      const chat = await newChat('five', 'claude', 'run it');
      await until(() => chat.status() === 'needs you', 'a question');
      const [ask] = chat.log().openAsks();
      chat.answer(ask.id, 'allow');
      await until(() => chat.status() === 'idle', 'the end of the turn');
      assert.equal(eventsOf(chat, 'tool')[0].output, 'hello\n');
    },
    async () => {
      const row = await rowFor('five');
      fs.writeFileSync(path.join(row.task.folder, 'new.txt'), 'new\n');
      await command('handOver', row);
      const review = findChat('astra', row.task.folder, true);
      assert.ok(review);
      await until(() => review.isReady(), 'the page in the review');
    },
    async () => {
      const row = await rowFor('four');
      const chat = findChat('astra', row.task.folder);
      await vscode.window.tabGroups.close(chatTabs().find((tab) => tab.label === 'Astra: four'));
      await command('openAgent', row);
      assert.equal(findChat('astra', row.task.folder), chat);
      await until(() => chat.isReady(), 'the page in the side bar');
      await chat.send('and again');
      await until(() => chat.status() === 'idle' && eventsOf(chat, 'user').length === 2, 'the second answer');
    },
    async () => {
      await vscode.commands.executeCommand('agentBoard.chat.focus');
      const listed = (check, what) => until(() => check(lastPosted('tasks')?.groups || []), what);
      const inList = (groups, name) => groups.flatMap((group) => group.tasks).find((task) => task.name === name);
      await command('pin', await rowFor('three'));
      await listed((groups) => inList(groups, 'three')?.pinned, 'the pin in the list');
      await command('markDone', await rowFor('four'));
      await listed((groups) => groups.some((group) => group.id === 'done' && inList([group], 'four')), '"four" under Done');
      await command('toggleGroups');
      await listed((groups) => groups.length === 1 && groups[0].id === 'all', 'a list without groups');
      await command('toggleGroups');
      await command('restore', await rowFor('four'));
      await command('unpin', await rowFor('three'));
    },
    async () => {
      await vscode.window.tabGroups.close(chatTabs());
      await command('sideBySide', undefined, ['three', 'four']);
      assert.notEqual(await chatColumn('Claude: three'), await chatColumn('Astra: four'));
    },
    async () => {
      await vscode.window.tabGroups.close(chatTabs());
      const row = await rowFor('three');
      const { folder } = row.task;
      await command('openAgent', row);
      const chat = findChat('claude', folder);
      await until(() => chat.isReady() && lastPosted('init')?.key === chat.key, 'the chat in the side bar');
      errors = [];
      await fromPage({ type: 'switchAgent', key: chat.key, agent: 'astra', model: null });
      await until(() => lastPosted('init')?.task?.agent === 'astra', 'the chat of Astra');
      const next = findChat('astra', folder);
      assert.equal(findChat('claude', folder), undefined);
      await until(() => next.isReady(), 'the page');
      await fromPage({ type: 'send', key: next.key, text: 'say hello' });
      await until(() => next.status() === 'idle' && next.outcome() === 'done', 'the answer');
      assert.deepEqual(errors, []);
      assert.equal(eventsOf(next, 'agent').length, 1);
    },
    async () => {
      posted.length = 0;
      await command('newTask', { name: 'crew', agents: ['claude', 'astra'], text: 'say hello', together: true, lead: 'claude' });
      const team = () => posted.findLast((message) => message.event?.type === 'team')?.event.team ?? lastPosted('init')?.team;
      await until(() => team()?.status === 'done', `the end of the team, not ${JSON.stringify(team())}`);
      const lead = findChat('claude', (await rowFor('crew-claude')).task.folder);
      assert.equal(eventsOf(lead, 'user').length, 3);
      assert.equal(eventsOf(findChat('astra', (await rowFor('crew-astra')).task.folder), 'user').length, 2);
    },
  ];

  const steps = { terminals, chats }[group];
  const names = STEPS[group];
  const results = [];
  try {
    for (const [index, step] of steps.entries()) {
      try {
        await step();
        results.push({ name: names[index], ok: true });
      } catch (error) {
        const asked = errors.length ? ` (${errors.join('; ')})` : '';
        results.push({ name: names[index], ok: false, error: `${error.message}${asked}` });
      }
      // Written after every step, so a run that is stopped for taking too long still says how far it got.
      fs.writeFileSync(report, JSON.stringify(results, null, 2));
      if (!results[0].ok) break; // Nothing else can work if the extension did not start.
    }
  } finally {
    for (const t of vscode.window.terminals) if (!before.has(t)) t.dispose();
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) throw new Error(`${failed.length} of ${results.length} steps failed`);
}

module.exports = { run, STEPS };
