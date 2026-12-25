'use strict';

// What the commands of the board do.

const path = require('node:path');
const vscode = require('vscode');
const gitLib = require('./git');
const agentsLib = require('./agents');
const chat = require('./chat');
const { mayAllowAll } = require('./chat-actions');
const checks = require('./checks');
const runAppLib = require('./run-app');
const { copied } = require('./conversation');
const userCommand = require('./user-command');
const tabs = require('./tabs');
const dialogs = require('./dialogs');
const folderLock = require('./folder-lock');
const { createView, readOnDisk } = require('./changes-view');
const { readImages } = require('./chat-content');
const { VIEW, projectFolder, loadProject, agentAtWork, chatsOf, usageLines } = require('./board');

const { AGENTS, shortName } = agentsLib;
const ORIGINAL_SCHEME = 'agent-board-original';
// VS Code loads every file of a diff at once. Thousands of them take gigabytes of memory.
const MAX_DIFFS = 300;
const MAX_SIDE_BY_SIDE = 4;
const MAX_NAMES = 15;
const MAX_AT_ONCE = 4; // Tasks from one description.
// Offered with the single agents where the agent of a new task is asked for.
const PAIR = { label: 'Claude and Codex', description: 'one task for each, to compare', ids: ['claude', 'astra'] };
const NO_DIFF = 'A submodule, or a file whose name is not valid UTF-8. Its changes cannot be shown.';
const COMMIT = 'Commit your work in this folder with a short message. Do not push.';
const UNSENT = 'agentBoard.unsent'; // Task folder -> a description that no terminal has been given yet.
const RUN_FIRST = 'Run Checks First';
/** Why a task is left where it is when finished ones are cleaned up, in few words. */
const KEPT_BECAUSE = {
  unmerged: 'not merged yet',
  uncommitted: 'with changes not committed',
  atWork: 'with an agent or command at work',
  busy: 'with a merge or rebase not finished',
  mainElsewhere: 'because the main folder is on another branch',
  changed: 'on another branch now',
  unwatched: 'with files Git does not watch',
  open: 'open in this window',
  unreadable: 'that could not be read',
};
/** What the user reads before typing one of their commands. */
const COMMANDS = {
  checks: { title: 'Checks: the command', what: '"Run checks" runs it in the folder of a task.' },
  setup: { title: 'Setup of new tasks: the command', what: 'It runs once in each new task folder, before the agent gets its message.' },
  app: { title: 'Run app: the command', what: '"Run app" runs it in the folder of a task, until you press Stop.' },
};

/**
 * @param {{notes: object, titleOf: (task: object) => string, storage: string, memory: object}} board
 *   `storage` is where the chats keep their files, `memory` VS Code's global state. `alsoChanged` is the board's.
 * @returns the commands by name, without the `agentBoard.` in front.
 */
function createCommands({ notes, titleOf, storage, memory, reviewed, alsoChanged, listOrder, rowOf }) {
  const openIn = () => vscode.workspace.getConfiguration('agentBoard').get('openIn');
  const opensInChat = () => openIn() !== 'terminal';
  const inChat = (agent) => opensInChat() || !AGENTS[agent].hasTerminal; // Some have no terminal.

  /** For right before a start: someone may have begun there while the questions were open. */
  function unlessAtWork(folder, start) {
    const working = agentAtWork(folder);
    return working ? working.show() : start();
  }

  /** Opens a terminal with a new conversation that begins with the task. */
  function startInTerminal(task, agent, name, description) {
    tabs.startAgent(task, agent, 'new', agentsLib.taskPrompt({ ...task, name, description }));
  }

  /** Reads a row's task from Git again: the list may be out of date. Matches by folder, not branch. */
  async function reload({ task }) {
    const { main, tasks } = await loadProject();
    const current = tasks.find((t) => t.folder === task.folder);
    if (!current) {
      throw new Error(`"${titleOf(task)}" cannot be used right now: its folder is gone, or it is not on a branch (for example during a rebase).`);
    }
    return { task: current, main };
  }

  /** The ids of the agents the user picked: one, or those of an entry in `more`. */
  async function pickAgent(title, more = []) {
    const items = chat.available().map((id) => ({ label: AGENTS[id].label, description: AGENTS[id].tool, ids: [id] }));
    return (await dialogs.pick([...items, ...more], { title }))?.ids;
  }

  /** The task's agent. Asks, and remembers the answer, when nothing tells. */
  async function resolveAgent(task) {
    const agent = agentAtWork(task.folder)?.agent || agentsLib.agentFor(task);
    if (agent) return agent;
    const [picked] = await pickAgent(`Which agent works on "${task.branch}"?`) || [];
    if (picked) await gitLib.storeAgent(task.folder, task.branch, picked);
    return picked;
  }

  /** Asks which task is meant, for a command that was not run on a row. */
  async function pickTask(title, except) {
    const { main, tasks } = await loadProject();
    const items = tasks.filter((t) => t.folder !== except).map((task) => ({ label: titleOf(task), description: task.branch, task }));
    if (!items.length) {
      dialogs.tell('info', except ? 'There is no other task to compare with.' : 'There are no tasks yet.');
      return undefined;
    }
    const picked = await dialogs.pick(items, { title });
    return picked && { task: picked.task, main };
  }

  // -------------------------------------------------------------------------------------------
  // New tasks

  const askDescription = (title, value) =>
    dialogs.input({ title, prompt: 'What should the agent do? Leave empty to explain it afterwards.', ...(value && { value }) });

  async function confirmLeavingChanges(main, base) {
    if (!await gitLib.hasUncommitted(main.path)) return true;
    const go = 'Create Anyway';
    const detail = `The new task starts from the last commit on "${base}" and will not include them.`;
    return await dialogs.confirm('The main folder has uncommitted changes.', detail, [go]) === go;
  }

  /** With several, each name ends in its agent. Cut first, so that the ending is never cut off. */
  const namesFor = (agents, name) => (agents.length > 1
    ? agents.map(agentsLib.prefixOf).map((ending) => `${gitLib.slugify(name).slice(0, 49 - ending.length)}-${ending}`)
    : [name]);

  /** Fails, if it must, before anything is asked or created. Resolves with what would be made. */
  async function plan(main, agents, name, base) {
    const names = namesFor(agents, name);
    const planned = [];
    for (const [i, agent] of agents.entries()) {
      planned.push({ agent, name: names[i], ...await gitLib.planTask(main, agent, names[i], base) });
    }
    return planned;
  }

  /** Creates the folders. With several, a failure keeps those made before it. */
  async function createTasks(main, planned) {
    const made = [];
    const failed = [];
    for (const { agent, name, base } of planned) {
      // The others are tried too: a team can do without one that does not lead it.
      try {
        const task = await vscode.window.withProgress(
          { location: { viewId: VIEW } }, () => gitLib.createTask(main, agent, name, base),
        );
        made.push({ task, agent, name: name.trim(), isReview: false });
      } catch (error) {
        failed.push({ agent, error });
      }
    }
    if (!made.length) throw failed[0].error;
    // Said at the end: one made after a failure belongs in the list of those that were.
    const kept = made.map((one) => AGENTS[one.agent].label).join(' and ');
    const tasks = made.length === 1 ? 'task was' : 'tasks were';
    for (const { agent, error } of failed) {
      dialogs.tell('error', `Only the ${kept} ${tasks} created. The ${AGENTS[agent].label} task could not be: ${error.message}`);
    }
    return made;
  }

  /** Shows the first chat in the panel, or all of them side by side if chats open as tabs. */
  async function showTogether(chats) {
    if (openIn() === 'tab') await chat.openSideBySide(chats.map(({ task, agent }) => ({ task, agent, isReview: false })));
    else await chat.showChat(chats[0].task, chats[0].agent);
  }

  async function startAgents(made, { text, options = {}, images, quiet }) {
    const started = [];
    for (const one of made) {
      const { task, agent, name } = one;
      try {
        await unlessAtWork(task.folder, () => (inChat(agent)
          ? chat.startChat(task, agent, false, { text, options: options[agent], images, ...(quiet && { quiet }) })
          : startInTerminal(task, agent, name, text)));
        started.push(one);
      } catch (error) {
        if (made.length === 1) throw error;
        dialogs.tell('error', `${AGENTS[agent].label} could not start: ${error.message}`);
      }
    }
    const chats = started.filter(({ agent }) => inChat(agent));
    // They work at the same time. The panel shows the first, with a tab for each of the others.
    if (!quiet && made.length > 1 && chats.length) await showTogether(chats);
  }

  /** The lead's chat is shown first, then all of them start at the same time. `options`: agent -> its own. */
  async function startTeam(made, lead, { text, options, images, quiet }) {
    const members = made.map(({ task, agent }) => ({ task, agent, isLead: agent === lead }));
    if (!quiet) await showTogether([...members].sort((a, b) => b.isLead - a.isLead));
    await chat.startTeam({ text, members, first: { options, images } });
  }

  // -------------------------------------------------------------------------------------------
  // The setup of new folders

  const unsent = (folder, text) => memory.update(UNSENT, { ...memory.get(UNSENT), [folder]: text || undefined });

  /** Starts the agents of new tasks, or a team with its `lead`, after the setup command if there is one. */
  async function startNew(main, made, what, lead) {
    const command = checks.commandFor(memory, main.path, 'setup');
    if (command) return startAfterSetup(made, what, lead, command);
    return lead ? startTeam(made, lead, what) : startAgents(made, what);
  }

  /**
   * Shows the chats, and resolves. The command then runs in all folders at the same time, which may take
   * long, and each agent starts when its folder is ready. A team waits for all of them.
   */
  async function startAfterSetup(made, what, lead, command) {
    const waiting = new Map(); // made -> its chat, in which the message waits
    for (const one of made) {
      const { task, agent } = one;
      if (!inChat(agent)) {
        await unsent(task.folder, what.text);
        dialogs.tell('info', `Setting up "${titleOf(task)}". ${AGENTS[agent].label} starts when that is done.`);
        continue;
      }
      const options = what.options?.[agent];
      waiting.set(one, await chat.prepareChat(task, agent, { ...what, options }, !lead || agent === lead));
    }
    const chats = [...waiting.keys()].sort((a, b) => (b.agent === lead) - (a.agent === lead));
    if (chats.length && !what.quiet) await showTogether(chats);

    const ready = made.map(async (one) => {
      const { task } = one;
      const card = await checks.start({
        storage, memory, folder: task.folder, kind: 'setup', command,
        onCard: (event) => waiting.has(one) && chat.card(waiting.get(one).chat, event),
      });
      if (waiting.has(one)) chat.changed(waiting.get(one).chat);
      // What waits is saved, and nothing may start while VS Code closes.
      if (chat.isClosing?.()) return undefined;
      if (card.status === 'passed' || await startAnyway(task, card)) return chat.isClosing?.() ? undefined : one;
      await waiting.get(one)?.giveBack();
      return undefined;
    });
    const failed = (error) => dialogs.tell('error', `The agent could not start: ${error.message}`);
    if (!lead) {
      for (const each of ready) {
        each.then(async (one) => {
          if (!one) return;
          if (waiting.has(one)) return waiting.get(one).send();
          await startAgents([one], what);
          await unsent(one.task.folder);
        }).catch(failed);
      }
      return;
    }
    Promise.all(ready).then(async (all) => {
      const usable = all.filter(Boolean);
      const first = [...waiting].find(([one]) => one.agent === lead);
      // Without the lead, or alone, there is no team. Those that are ready start as they would to compare.
      if (usable.includes(first[0]) && !await first[1].take()) return;
      if (usable.length > 1 && usable.includes(first[0])) await startTeam(usable, lead, what);
      else if (usable.length) await startAgents(usable, what);
    }).catch(failed);
  }

  async function startAnyway(task, { status, note, output }) {
    const start = 'Start Anyway';
    const detail = [
      note, output && `The end of its output:\n${output.slice(-800)}`,
      'If you do not start the agent, your message stays with the task: in the message box of its chat.',
    ].filter(Boolean).join('\n\n');
    const title = `The setup of "${titleOf(task)}" ${status === 'stopped' ? 'was stopped' : 'failed'}.`;
    return await dialogs.confirm(title, detail, [start], 'Do Not Start') === start;
  }

  /** The questions of the terminal mode. False when the user cancels one. */
  async function askAndMake() {
    const { main } = await loadProject();
    await gitLib.startingBranch(main); // Fail before asking anything if no task can be created.

    const name = await dialogs.input({
      title: 'New Task: name',
      prompt: 'A short name. It becomes the branch and folder name.',
      validate: (text) => (gitLib.slugify(text) ? undefined : 'Use at least one letter (a-z) or number.'),
    });
    if (!name) return false;
    const agents = await pickAgent('New Task: agent', [PAIR]);
    if (!agents) return false;
    agents.forEach(tabs.requireProgram);
    const planned = await plan(main, agents, name);
    const text = await askDescription('New Task: description (optional)');
    if (text === undefined || !await confirmLeavingChanges(main, planned[0].base)) return false;
    await startNew(main, await createTasks(main, planned), { text });
    return true;
  }

  /** A free name made from the first words of what is to be done. */
  async function planFromText(main, agents, text, base) {
    const words = gitLib.slugify(String(text).trim().split(/\s+/).slice(0, 5).join(' ')).slice(0, 36) || 'task';
    for (let number = 1; ; number += 1) {
      try {
        return await plan(main, agents, number === 1 ? words : `${words}-${number}`, base);
      } catch (error) {
        if (number === 20) throw error; // Not a matter of the name.
      }
    }
  }

  /** Everything has been asked already, by the start page. All of it is checked before a folder is made. */
  async function makeFrom({ text = '', name, agents, options, models, images, together, lead, base, background }) {
    const offered = chat.available();
    const isUsable = Array.isArray(agents) && agents.length >= 1 && agents.length <= MAX_AT_ONCE
      && new Set(agents).size === agents.length && agents.every((agent) => offered.includes(agent));
    if (!isUsable) {
      throw new Error(`Choose 1 to ${MAX_AT_ONCE} different agents from: ${offered.map((id) => AGENTS[id].label).join(', ')}.`);
    }
    if (together !== undefined) {
      if (together !== true || agents.length < 2 || !agents.includes(lead)) {
        throw new Error('A team takes 2 to 4 different agents, and one of them leads.');
      }
      if (!opensInChat()) {
        throw new Error('Agents can only work together in chats. Change the setting "agentBoard.openIn" from terminal first.');
      }
    }
    const { main } = await loadProject();
    await gitLib.startingBranch(main);
    // Only a branch that is offered now, so that nothing is made from one that is gone.
    if (base !== undefined && !(await gitLib.listBranches(main.path)).includes(base)) {
      throw new Error(`The branch "${base}" is not there any more. Choose where to start again.`);
    }
    // A model belongs to one agent: with several each has its own, and they share the mode.
    const optionsOf = (each) => (agents.length > 1
      ? { mode: options?.mode, ...(Object.hasOwn(models || {}, each) && { model: models[each] }) } : options);
    const all = Object.fromEntries(agents.map((each) => [each, optionsOf(each)]));
    for (const each of agents) {
      tabs.requireProgram(each);
      agentsLib.checkOptions(each, agentsLib.forProgram(all[each]) ?? {});
    }
    const blind = readImages(images).length && agents.find((each) => !chat.canSee(each, all[each]?.model));
    if (blind) throw new Error(`${AGENTS[blind].label} cannot look at images.`);
    const inTab = readImages(images).length && agents.find((each) => !inChat(each));
    if (inTab) throw new Error(`${AGENTS[inTab].label} opens in a terminal tab, which takes no pictures. Change the setting "agentBoard.openIn" to send them.`);
    if (name && !gitLib.slugify(name)) throw new Error('Use at least one letter (a-z) or number in the task name.');
    const planned = name ? await plan(main, agents, name, base) : await planFromText(main, agents, text, base);
    if (!await confirmLeavingChanges(main, planned[0].base)) return false;
    // Asked here, whoever wants the task: a page, or a command of another extension.
    if (options?.mode === agentsLib.ALLOW_ALL && !await mayAllowAll(agents, agents.length > 1 ? 'these tasks' : 'this task')) return false;
    const made = await createTasks(main, planned);
    // A folder that is new cannot belong to a team from before.
    for (const { task } of made) chat.teamRemoved(task.folder);
    const what = { text, options: all, images, quiet: background };
    const isTeam = together && made.length > 1 && made.some((one) => one.agent === lead);
    await startNew(main, made, what, isTeam ? lead : undefined);
    if (background) {
      const which = made.length === 1 ? `"${titleOf(made[0].task)}"` : `${made.length} tasks`;
      dialogs.tell('info', `Started ${which} in the background.`);
    }
    return true;
  }

  let isMaking = false;
  /** A second Enter or click while a task is being made would make another one. */
  async function oneAtATime(make) {
    if (isMaking) return undefined;
    isMaking = true;
    try {
      return await make();
    } finally {
      isMaking = false;
    }
  }

  /** With `data` the task is made at once. Without, the user is asked for what it takes. */
  async function newTask(data) {
    if (data) return oneAtATime(() => makeFrom(data));
    if (!opensInChat()) return oneAtATime(askAndMake);
    const { main } = await loadProject();
    await gitLib.startingBranch(main);
    return chat.showStart();
  }

  // -------------------------------------------------------------------------------------------
  // One task

  /** What the start page offers to begin from. */
  async function branches() {
    const { main } = await loadProject();
    const usual = await gitLib.startingBranch(main);
    return { usual, names: await gitLib.listBranches(main.path) };
  }

  async function openAgent(row) {
    const working = agentAtWork(row.task.folder);
    if (working) return working.show();

    const { task, main } = await reload(row);
    const agent = await resolveAgent(task);
    if (!agent) return;
    if (inChat(agent)) return unlessAtWork(task.folder, () => chat.showChat(task, agent));
    const start = async (run) => {
      // A terminal never says that it is working, so opening one ends "done".
      await notes.set(task.folder, main.path, { done: false });
      return unlessAtWork(task.folder, run);
    };
    const resume = { label: 'Continue last conversation' };
    const fresh = { label: 'Start fresh' };
    const choice = await dialogs.pick([resume, fresh], { title: `${AGENTS[agent].label}: ${titleOf(task)}` });
    if (choice === resume) return start(() => tabs.startAgent(task, agent, 'continue'));
    if (choice !== fresh) return;
    // What a new task was to be told, if the agent was not started after its setup.
    const description = await askDescription('Start fresh: description (optional)', memory.get(UNSENT)?.[task.folder]);
    if (description === undefined) return;
    await unsent(task.folder);
    return start(() => startInTerminal(task, agent, shortName(task), description));
  }

  /** Shows changes in the panel: what `commit` has next to what is on disk now. */
  const showChanges = (title, task, changes) => chat.showChanges(viewOf(title, task, changes));

  function viewOf(title, task, changes) {
    const { folder } = task;
    const { commit } = changes;
    const files = changes.files.map(({ path: file, status, noDiff }) => ({ path: file, status, ...(noDiff && { note: NO_DIFF }) }));
    return createView(title, files, {
      task, // Its agent gets the notes on lines.
      before: ({ path: file }) => gitLib.readOriginal(folder, { commit, file }),
      after: ({ path: file }) => readOnDisk(folder, file),
      openInEditor: () => showDiffs(title, folder, changes),
    });
  }

  /** The same in VS Code's own diff editor, when the user asks for that. */
  function showDiffs(title, folder, { commit, files: all }) {
    const files = all.filter((file) => !file.noDiff);
    explainMissingDiffs(all, files);
    if (!files.length) return undefined;
    const resources = files.slice(0, MAX_DIFFS).map(({ path: file, status }) => {
      const modified = vscode.Uri.file(path.join(folder, file));
      const original = originalUri(folder, commit, file);
      return [modified, status === 'A' ? undefined : original, status === 'D' ? undefined : modified];
    });
    return vscode.commands.executeCommand('vscode.changes', title, resources);
  }

  function explainMissingDiffs(all, diffs) {
    const skipped = all.filter((file) => file.noDiff).map((file) => file.path);
    if (skipped.length) {
      const names = skipped.slice(0, 5).join(', ') + (skipped.length > 5 ? ` and ${skipped.length - 5} more` : '');
      dialogs.tell('warning', `Changed, but not shown: ${names}. Submodules, and files whose names are not valid UTF-8, cannot be opened as a diff.`);
    }
    if (diffs.length > MAX_DIFFS) {
      dialogs.tell('warning', `Showing the first ${MAX_DIFFS} of ${diffs.length} changed files, because opening all of them could freeze VS Code. If most are new files made by a tool, add their folder to .gitignore.`);
    }
  }

  /** The task's changes, or null after telling the user that there are none. */
  async function changesOf(task, main) {
    const changes = await gitLib.listChanges(task, main);
    if (changes.files.length) return changes;
    dialogs.tell('info', `"${titleOf(task)}" has no changes yet.`);
    return null;
  }

  /** The Changes view of a task: all it changed and what is not committed. Undefined if there is nothing. */
  async function taskView(task, main) {
    const { folder } = task;
    // Before the lists: a file that changes from here on stops the commit.
    const shown = await gitLib.commitState(folder).catch((error) => ({ error: error.message }));
    const [all, open] = await Promise.all([gitLib.listChanges(task, main), gitLib.listUncommitted(task)]);
    if (!all.files.length && !open.files.length) return undefined;
    const title = `Changes: ${titleOf(task)}`;
    const view = viewOf(title, task, all);
    view.head = viewOf(title, task, open);
    if (!open.files.length) view.head.detail = 'Everything is committed.';
    await reviewed.track(view, folder);
    view.commit = () => commit(task, shown);
    return view;
  }

  async function reviewChanges(row) {
    const { task, main } = await reload(row);
    const view = await taskView(task, main);
    if (!view) return dialogs.tell('info', `"${titleOf(task)}" has no changes yet.`);
    await chat.showChanges(view);
  }

  /** What changed since one message of a chat. */
  async function changesSince(row, id) {
    const { task } = await reload(row);
    const changes = await gitLib.changesSince(task.folder, id);
    if (!changes.files.length) return dialogs.tell('info', 'Nothing changed since that message.');
    return showChanges(`Since that message: ${titleOf(task)}`, task, changes);
  }

  async function handOver(row) {
    const { task, main } = await reload(row);
    const agent = await resolveAgent(task);
    if (!agent) return;
    const reviewer = agentsLib.otherAgent(agent);
    const reviewTab = () => tabs.findTab(reviewer, task.folder, true);
    if (reviewTab()) return reviewTab().show();

    const useChat = opensInChat();
    // Unlike findChat, getChat also opens a saved review.
    const review = useChat ? chat.getChat(task, reviewer, true) : chat.findChat(reviewer, task.folder, true);
    if (review && review.status() !== 'idle') return review.show();
    if (useChat && review.log().events().some((event) => event.type === 'user')) {
      const last = { label: 'Show the last review' };
      const again = { label: 'Review again' };
      const choice = await dialogs.pick([last, again], { title: `${AGENTS[reviewer].label} review: ${titleOf(task)}` });
      if (choice === last) return review.show();
      if (choice !== again) return;
    }

    const changes = await changesOf(task, main);
    if (!changes) return;
    const prompt = agentsLib.reviewPrompt({ branch: task.branch, commit: changes.commit });
    if (reviewTab()) return reviewTab().show();
    if (useChat) await chat.startChat(task, reviewer, true, { text: 'Review the changes in this task.', prompt });
    else tabs.startAgent(task, reviewer, 'review', prompt);
  }

  async function stop(row) {
    const { folder } = row.task;
    const busy = [...chatsOf(folder, false), ...chatsOf(folder, true)].filter((c) => c.status() !== 'idle');
    if (!busy.length) return dialogs.tell('info', 'Nothing is running in a chat of this task. A terminal is stopped in its own tab.');
    return Promise.all(busy.map((c) => c.stop()));
  }

  async function rename(row) {
    const { task, main } = await reload(row);
    const title = await dialogs.input({
      title: 'Rename Task',
      prompt: `Only the title in this list changes. The branch stays "${task.branch}". Leave empty to use its name again.`,
      value: titleOf(task),
    });
    if (title === undefined) return;
    await notes.set(task.folder, main.path, { title: title.trim() });
    chat.redrawTitles();
  }

  const note = (patch) => async (row) => {
    const { task, main } = await reload(row);
    await notes.set(task.folder, main.path, patch);
  };

  async function markUnread(row) {
    const { task } = await reload(row);
    const agent = await resolveAgent(task);
    if (agent) chat.getChat(task, agent).markUnread();
  }

  async function openTerminal(row) {
    const picked = row || await pickTask('Open a terminal in which task?');
    if (!picked) return;
    const { task } = await reload(picked);
    tabs.openPlain(`Terminal: ${titleOf(task)}`, task.folder);
  }

  async function openFolder(row) {
    const { task } = await reload(row);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(task.folder), { forceNewWindow: true });
  }

  // -------------------------------------------------------------------------------------------
  // The commands of the user. Only what is typed here is ever run, never what a project or an agent says.

  /** Asks for one of the user's commands, and keeps it. Resolves with it, '' if removed, or undefined. */
  async function askCommand(main, kind) {
    const saved = checks.commandFor(memory, main.path, kind);
    const suggestion = saved ? '' : checks.suggest(main.path, kind);
    const { title, what } = COMMANDS[kind];
    const text = await dialogs.input({
      title,
      prompt: [
        `${what} It runs on this computer, in the task's folder, with your rights, and it also runs what an AI wrote there.`,
        'One command per line, without a shell (Shift+Enter for a new line). Leave empty to have none.',
        suggestion && 'The text in the box is a suggestion from the files of this project. It is used only if you press OK.',
      ].filter(Boolean).join('\n\n'),
      value: saved || suggestion,
      lines: true,
      validate(typed) {
        try {
          userCommand.parse(typed);
        } catch (error) {
          return error.message;
        }
      },
    });
    if (text === undefined) return undefined;
    const command = userCommand.parse(text).length ? text.trim() : '';
    await checks.setCommand(memory, main.path, kind, command);
    return command;
  }

  const commandOf = (kind) => async () => {
    const { main } = await loadProject();
    await askCommand(main, kind);
  };

  /** Resolves once the run has begun: its card in the chat says how it ends. */
  async function runChecks(row) {
    const { task, main } = await reload(row);
    const inTheWay = () => blocked(task, false, `The checks of "${titleOf(task)}" cannot run now.`);
    if (await inTheWay()) return;
    const agent = await resolveAgent(task);
    if (!agent) return;
    const command = checks.commandFor(memory, main.path, 'checks') || await askCommand(main, 'checks');
    if (!command) return;
    const shown = chat.getChat(task, agent);
    await shown.show();
    await copied(task.folder); // What the command writes is not what the last answer changed.
    if (await inTheWay()) return; // Much can have happened while the questions were open.
    checks.start({ storage, memory, folder: task.folder, kind: 'checks', command, onCard: (event) => chat.card(shown, event) })
      .then(() => chat.changed(shown))
      .catch((error) => dialogs.tell('error', error.message));
    chat.changed(shown);
  }

  /** Resolves once the app has begun: its card in the chat shows what it prints, and Stop. */
  async function runApp(row) {
    const { task, main } = await reload(row);
    const agent = await resolveAgent(task);
    if (!agent) return;
    const isRunning = runAppLib.isRunning(task.folder);
    const command = isRunning || checks.commandFor(memory, main.path, 'app') || await askCommand(main, 'app');
    if (!command) return;
    const shown = chat.getChat(task, agent);
    await shown.show();
    if (isRunning) return;
    await copied(task.folder); // What the app writes is not what the last answer changed.
    if (chat.isClosing()) return;
    const tell = () => chat.appChanged(task.folder);
    runAppLib.start({
      storage, folder: task.folder, command, onOutput: tell,
      onStatus: () => {
        tell();
        chat.redrawTasks();
      },
    });
  }

  // -------------------------------------------------------------------------------------------
  // Finishing a task: merging its branch into the main folder, then removing its folder. Every step
  // asks first, and nothing is forced. Nothing here pushes.

  /** Says why something cannot be done, with one helpful button or none. */
  async function say(message, detail, button) {
    const answer = await dialogs.confirm(message, detail, button ? [button.label] : []);
    if (button && answer === button.label) await button.run();
  }

  /**
   * Who works in the folder, or undefined. A program that only waits for the next message is not at
   * work. Reviews change nothing, so they only matter when the folder is to be removed.
   */
  function atWork(folder, isRemoval, isOurs) {
    const terminal = tabs.workingTab(folder) || (isRemoval && Object.keys(AGENTS)
      .map((agent) => tabs.findTab(agent, folder, true)).find(Boolean));
    if (terminal) return { why: 'A terminal tab of an agent is open in this task. Close that tab first.', show: () => terminal.show() };
    // A program that was told to end may still be there for a moment, and write.
    const busy = [...chatsOf(folder, false), ...(isRemoval ? chatsOf(folder, true) : [])]
      .find((c) => c.status() !== 'idle' || c.isSwitching || c.isEnding?.());
    if (busy) {
      const why = busy.status() === 'background' ? `${agentsLib.helpersAtWork(busy.agent)} Wait until they are done, or stop them.`
        : `${AGENTS[busy.agent].label} is still busy with this task. Wait until it is done, or stop it.`;
      return { why, show: () => busy.show() };
    }
    // An app that runs is in the way of a removal only: a merge does not touch this folder.
    const app = isRemoval && runAppLib.inTheWay(storage, folder);
    if (app) return { why: app };
    if (!isOurs && folderLock.isReserved(folder)) return { why: folderLock.reasonFor(folder) };
    const elsewhere = [false, ...(isRemoval ? [true] : [])].some((isReview) => folderLock.isTaken(storage, { folder, isReview }));
    return elsewhere ? { why: 'Another VS Code window has an agent open on this task. Close it there first.' } : undefined;
  }

  /** True, after saying why, when something is in the way. */
  async function blocked(task, isRemoval, what = `"${titleOf(task)}" cannot be ${isRemoval ? 'removed' : 'merged'} yet.`) {
    const working = atWork(task.folder, isRemoval);
    if (!working) return false;
    await say(what, working.why,
      working.show && { label: 'Show Agent', run: working.show });
    return true;
  }

  /**
   * Does `act` with the folder reserved, so that no agent can start in it meanwhile. Resolves with
   * false, after saying why, when one is in the way.
   */
  async function whileReserved(task, isRemoval, act, what) {
    if (await blocked(task, isRemoval, what)) return false;
    const release = folderLock.reserve(storage, task.folder);
    try {
      // Once more, now that nothing new can start.
      if (!atWork(task.folder, isRemoval, true)) {
        await act();
        return true;
      }
    } finally {
      release();
    }
    await blocked(task, isRemoval, what);
    return false;
  }

  let isCommitting = false;
  /**
   * Commit, from the Changes view. `shown` is the branch, commit and files that view stands for.
   * Resolves with a new view when the old one is out of date, else undefined.
   */
  async function commit(task, shown) {
    if (isCommitting) return undefined;
    isCommitting = true;
    try {
      return await askAndCommit(task, shown);
    } finally {
      isCommitting = false;
    }
  }

  async function askAndCommit(row, shown) {
    const { task, main } = await reload({ task: row });
    const what = `"${titleOf(task)}" cannot be committed yet.`;
    if (await blocked(task, false, what)) return undefined;
    if (shown.error) return say(what, shown.error);
    const check = await gitLib.commitCheck(main, task, shown);
    if (check.code === 'stale') {
      dialogs.tell('warning', check.reason);
      return taskView(task, main);
    }
    if (!check.ok) return say(what, check.reason);
    const count = `${check.files} ${check.files === 1 ? 'file' : 'files'}`;
    const message = await dialogs.input({
      title: `Commit ${count}`,
      prompt: [
        `All ${count} that are not committed go into the branch "${shown.branch}". Nothing is uploaded by Agent Board. Type the message.`,
        check.privates.length && `Warning: these new files may hold passwords or keys:\n${check.privates.slice(0, MAX_NAMES).join('\n')}${check.privates.length > MAX_NAMES ? `\nand ${check.privates.length - MAX_NAMES} more` : ''}`,
        check.hooks.length && `The project's Git hooks run too: ${check.hooks.join(', ')}.`,
        check.isSigned && 'Git signs the commit, as you set it up. Your signing program may ask for its passphrase.',
      ].filter(Boolean).join('\n\n'),
      value: titleOf(task),
      button: 'Commit',
      validate: (text) => (text.trim() && !text.includes('\0') ? undefined : 'Type a message.'),
    });
    if (message === undefined) return undefined;
    let done;
    const act = async () => { done = await gitLib.commit(main, task, shown, message.trim()); };
    try {
      if (!await whileReserved(task, false, act, what)) return undefined;
    } catch (error) {
      dialogs.tell('error', error.message);
      return taskView(task, main);
    }
    const made = `Committed ${done.files} ${done.files === 1 ? 'file' : 'files'} on ${shown.branch}.`;
    // A hook can do anything, also upload.
    const uploaded = done.hooks.length ? "Agent Board uploaded nothing. The project's hooks ran." : 'Nothing was uploaded.';
    dialogs.tell(done.byHook ? 'warning' : 'info',
      `${made} ${uploaded}${done.byHook ? ' A hook changed what went in: look at the commit.' : ''}`);
    return taskView(task, main);
  }

  /** Puts a request in the message box. It is for the user to send. */
  async function ask(task, text) {
    const agent = await resolveAgent(task);
    if (!agent) return;
    await chat.showChat(task, agent);
    await chat.insert(text);
  }

  /** Says why Git refuses, with a button that helps where there is one. */
  function refusal({ code, reason }, task, main, isRemoval) {
    const base = task.base || main.branch;
    const agentButton = (label, text) => (opensInChat()
      ? { label, run: () => ask(task, text) }
      : { label: 'Show Agent', run: () => openAgent({ task }) });
    const source = { label: 'Show Source Control', run: () => vscode.commands.executeCommand('workbench.view.scm') };
    const buttons = {
      uncommitted: agentButton('Ask the Agent to Commit', COMMIT),
      conflict: agentButton('Ask the Agent', `Merge the branch ${base} into your branch, resolve the conflicts, and commit. Do not push.`),
      nothing: { label: 'Remove Folder and Branch…', run: () => removeFolder(task, main) },
      unmerged: { label: 'Finish Task…', run: () => finish({ task }) },
      mainDirty: source, mainElsewhere: source, busy: source,
    };
    return say(`"${titleOf(task)}" cannot be ${isRemoval ? 'removed' : 'merged'}.`, reason, buttons[code]);
  }

  async function finish(row) {
    const picked = row || await pickTask('Finish which task?');
    if (!picked) return;
    const { task, main } = await reload(picked);
    if (await blocked(task)) return;
    const check = await gitLib.mergeCheck(main, task);
    if (!check.ok) return refusal(check, task, main);
    const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const merge = 'Merge';
    const verdict = checks.verdict(memory, main.path, task.folder, await gitLib.commitTree(task.folder, check.commit));
    const detail = [
      `${count(check.commits, 'commit')} with ${count(check.files, 'changed file')} go into the branch "${check.base}" in the main folder. Nothing is sent anywhere.`,
      verdict?.text,
      ...await alsoChanged(task.folder),
    ];
    const answer = await dialogs.confirm(
      `Merge "${titleOf(task)}" into "${check.base}"?`,
      detail.filter(Boolean).join('\n\n'),
      [merge, ...(verdict && !verdict.passed ? [RUN_FIRST] : [])],
    );
    if (answer === RUN_FIRST) return runChecks({ task });
    if (answer !== merge || !await whileReserved(task, false, () => gitLib.merge(main, task, check.commit))) return;
    dialogs.tell('info', `"${titleOf(task)}" is now part of "${check.base}".`);
    await removeFolder(task, main);
  }

  function ignoredList(ignored) {
    if (!ignored.length) return 'There are no ignored files in the folder.';
    const more = ignored.length > MAX_NAMES ? `\nand ${ignored.length - MAX_NAMES} more` : '';
    return `These files are ignored by Git, so they are saved nowhere else and are removed too:\n${ignored.slice(0, MAX_NAMES).join('\n')}${more}`;
  }

  function droppedLater(folder) {
    const n = chat.laterCount(folder);
    if (!n) return '';
    return n === 1 ? '1 message set to send later is dropped too.' : `${n} messages set to send later are dropped too.`;
  }

  async function removeFolder(task, main) {
    if (projectFolder() === task.folder) {
      return say('This window has the folder of this task open.', 'Open the main folder of the project to remove it.');
    }
    const check = await gitLib.removalCheck(main, task);
    if (!check.ok) return refusal(check, task, main, true);
    if (await blocked(task, true)) return;
    const remove = 'Remove Folder and Branch';
    const later = droppedLater(task.folder);
    const answer = await dialogs.confirm(
      `Also remove the folder and branch of "${titleOf(task)}"?`,
      `Its work is part of "${check.base}".\n\nFolder: ${task.folder}\nBranch: ${task.branch}\n\n${later && `${later}\n\n`}${ignoredList(check.ignored)}`,
      [{ label: remove, danger: true }],
      'Keep Them',
    );
    if (answer !== remove) return;
    await whileReserved(task, true, () => takeAway(main, task, check));
  }

  /** Removes a task whose folder is reserved. `shown` is what the user saw and agreed to. */
  async function takeAway(main, task, { commit, ignored }) {
    await chat.endTask(task.folder);
    const working = atWork(task.folder, true, true);
    if (working) throw new Error(working.why);
    await gitLib.removeTask(main, task, { commit, ignored });
    await reviewed.forget(task.folder);
    chat.teamRemoved(task.folder);
    tabs.closeIdle(task.folder);
  }

  async function removeTask(row) {
    const picked = row || await pickTask('Remove the folder and branch of which task?');
    if (!picked) return;
    const { task, main } = await reload(picked);
    if (!await blocked(task, true)) await removeFolder(task, main);
  }

  // -------------------------------------------------------------------------------------------
  // Cleaning up: the removal above for several tasks, with one question. Nothing is removed any other way.

  /** `{ check }` when the task can be removed now, else `{ why }`, a key of KEPT_BECAUSE. */
  async function removable(main, task) {
    if (projectFolder() === task.folder) return { why: 'open' };
    const check = await gitLib.removalCheck(main, task).catch(() => ({ code: 'unreadable' }));
    if (!check.ok) return { why: check.code };
    return atWork(task.folder, true) ? { why: 'atWork' } : { check };
  }

  /** Like the removal of one task, but says nothing itself: it throws why the task stays. */
  async function removeQuietly(main, task, shown) {
    const stopIf = (working) => { if (working) throw new Error(working.why); };
    stopIf(atWork(task.folder, true));
    const release = folderLock.reserve(storage, task.folder);
    try {
      stopIf(atWork(task.folder, true, true));
      const now = await gitLib.removalCheck(main, task); // Before its chats are ended for nothing.
      if (!now.ok) throw new Error(now.reason);
      await takeAway(main, task, shown);
    } finally {
      release();
    }
  }

  async function cleanUp() {
    const { main, tasks } = await loadProject();
    if (!tasks.length) return dialogs.tell('info', 'There are no tasks yet.');
    const free = [];
    const counts = new Map(); // why -> how many
    for (const task of tasks) {
      const { check, why } = await removable(main, task);
      if (check) free.push({ label: titleOf(task), description: task.branch, task, check });
      else counts.set(why, (counts.get(why) || 0) + 1);
    }
    const stay = tasks.length - free.length;
    const reasons = [...counts].map(([why, n]) => `${n} ${KEPT_BECAUSE[why] || 'for another reason'}`).join(', ');
    const rest = stay ? `${stay} ${stay === 1 ? 'task' : 'tasks'} cannot be removed now: ${reasons}.` : '';
    if (!free.length) return say('No task can be removed now.', rest);
    const chosen = await dialogs.pick(free, {
      title: 'Clean up finished tasks', detail: rest || undefined, many: true, button: 'Next',
    });
    if (!chosen?.length) return;

    const one = chosen.length === 1;
    const remove = one ? 'Remove Folder and Branch' : 'Remove Folders and Branches';
    const blocks = chosen.map(({ label, task, check }) =>
      [`"${label}"`, `Folder: ${task.folder}`, `Branch: ${task.branch}`, droppedLater(task.folder), ignoredList(check.ignored)].filter(Boolean).join('\n'));
    const answer = await dialogs.confirm(
      one ? `Remove the folder and branch of "${chosen[0].label}"?` : `Remove the folders and branches of ${chosen.length} tasks?`,
      [`${one ? 'Its' : 'Their'} work is part of the branch ${one ? 'it' : 'each'} started from.`, ...blocks].join('\n\n'),
      [{ label: remove, danger: true }],
      one ? 'Keep It' : 'Keep Them',
    );
    if (answer !== remove) return;

    let removed = 0;
    for (const { label, task, check } of chosen) {
      try {
        await removeQuietly(main, task, check);
        removed += 1;
      } catch (error) {
        dialogs.tell('error', `"${label}" was not removed. ${error.message}`);
      }
    }
    if (removed) dialogs.tell('info', `Removed ${removed} ${removed === 1 ? 'task' : 'tasks'}.`);
  }

  /** The next task of the list (`step` 1) or the one before (-1), from the one looked at last. */
  async function stepTask(step) {
    const ids = await listOrder();
    if (!ids.length) return dialogs.tell('info', 'There are no tasks yet.');
    const at = ids.indexOf(chat.currentFolder());
    const from = at < 0 && step < 0 ? 0 : at;
    const row = await rowOf(ids[(from + step + ids.length) % ids.length]);
    if (row) await openAgent(row);
  }

  // -------------------------------------------------------------------------------------------
  // Several tasks

  async function compare(row) {
    const first = row || await pickTask('Compare which task?');
    if (!first) return;
    const { task, main } = await reload(first);
    const second = await pickTask(`Compare "${titleOf(task)}" with`, task.folder);
    if (!second) return;
    const other = second.task;
    const files = (await gitLib.compareFiles(main, task, other)).filter((file) => !file.path.includes('\uFFFD'));
    const names = `${titleOf(task)} and ${titleOf(other)}`;
    if (!files.length) return dialogs.tell('info', `${names} have no files that differ.`);
    const status = ({ inA, inB }) => (inA && inB ? 'M' : inB ? 'A' : 'D');
    await chat.showChanges(createView(`Compare: ${names}`, files.map((file) => ({ path: file.path, status: status(file) })), {
      before: ({ path: file }) => readOnDisk(task.folder, file),
      after: ({ path: file }) => readOnDisk(other.folder, file),
      openInEditor: () => compareInEditor(names, task, other, files),
    }));
  }

  function compareInEditor(names, task, other, files) {
    if (files.length > MAX_DIFFS) dialogs.tell('warning', `Showing the first ${MAX_DIFFS} of ${files.length} files that differ.`);
    const resources = files.slice(0, MAX_DIFFS).map(({ path: file, inA, inB }) => {
      const at = (folder) => vscode.Uri.file(path.join(folder, file));
      return [at(inB ? other.folder : task.folder), inA ? at(task.folder) : undefined, inB ? at(other.folder) : undefined];
    });
    return vscode.commands.executeCommand('vscode.changes', `Compare: ${names}`, resources);
  }

  async function sideBySide() {
    const { tasks } = await loadProject();
    const items = tasks.flatMap((task) => {
      const agent = agentAtWork(task.folder)?.agent || agentsLib.agentFor(task);
      const work = agent ? [{ label: titleOf(task), description: AGENTS[agent].label, task, agent, isReview: false }] : [];
      const reviews = chatsOf(task.folder, true).map((review) => ({
        label: `${titleOf(task)} (review)`, description: AGENTS[review.agent].label, task, agent: review.agent, isReview: true,
      }));
      return [...work, ...reviews];
    });
    if (!items.length) return dialogs.tell('info', 'There are no tasks yet.');
    const picked = await dialogs.pick(items, {
      title: 'Show agents side by side in the editor', many: true, most: MAX_SIDE_BY_SIDE,
    });
    if (!picked?.length) return;
    await chat.openSideBySide(picked.map(({ task, agent, isReview }) => ({ task, agent, isReview })));
  }

  let lastAsked; // So that the command goes round all of them.
  async function nextQuestion() {
    const { tasks } = await loadProject();
    const asking = tasks
      .flatMap((task) => [...chatsOf(task.folder, false), ...chatsOf(task.folder, true)])
      .filter((c) => c.status() === 'needs you');
    if (!asking.length) return dialogs.tell('info', 'No agent is waiting for an answer.');
    lastAsked = asking[(asking.indexOf(lastAsked) + 1) % asking.length];
    await lastAsked.show();
  }

  // -------------------------------------------------------------------------------------------
  // Add to Chat

  /** The path as the agent should read it: from the top of the task or project it is in. */
  async function mention(file) {
    let roots = [];
    try {
      const { main, tasks } = await loadProject();
      roots = [main.path, ...tasks.map((t) => t.folder)];
    } catch {} // Without a project the whole path says it.
    const root = roots.filter((r) => file.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
    return root ? path.relative(root, file) : file;
  }

  /** From the Explorer `all` lists the chosen files; in an editor the selection counts. */
  async function addToChat(uri, all) {
    const insert = async (text) => {
      if (await chat.insert(text) === false) dialogs.tell('info', 'Open a chat first, then add to it.');
    };
    const editor = vscode.window.activeTextEditor;
    const fromExplorer = Array.isArray(all);
    const chosen = fromExplorer ? all : [uri || editor?.document.uri].filter(Boolean);
    const files = chosen.filter((u) => u.scheme === 'file');
    if (!files.length) return dialogs.tell('info', 'Choose a file, a folder or some text to add to the chat.');

    const { selection } = editor || {};
    if (!fromExplorer && selection && !selection.isEmpty && editor.document.uri.fsPath === files[0].fsPath) {
      const text = editor.document.getText(selection);
      // A fence longer than any in the text cannot be closed by it.
      const fence = '`'.repeat(Math.max(3, ...(text.match(/`+/g) || []).map((run) => run.length + 1)));
      // A selection that ends at the start of a line does not include that line.
      const end = selection.end.line + (selection.end.character === 0 && selection.end.line > selection.start.line ? 0 : 1);
      return insert(`@${await mention(files[0].fsPath)} lines ${selection.start.line + 1}-${end}:\n${fence}\n${text.replace(/\n$/, '')}\n${fence}\n`);
    }
    const names = [];
    for (const { fsPath } of files) names.push(`@${await mention(fsPath)}`);
    return insert(`${names.join(' ')} `);
  }

  async function usage() {
    await vscode.window.withProgress({ location: { viewId: VIEW } }, () => chat.refreshLimits());
    await dialogs.confirm('Plan usage', usageLines().map((line) => [line.label, line.description].filter(Boolean).join(', ')).join('\n'));
  }

  return {
    currentTask: async (task) => (await reload({ task })).task,
    newTask, branches, openAgent, reviewChanges, changesSince, handOver, stop, rename,
    pin: note({ pinned: true }), unpin: note({ pinned: false }),
    markDone: note({ done: true }), restore: note({ done: false }), markUnread,
    openTerminal, openFolder, compare, sideBySide, nextQuestion, cleanUp, nextTask: () => stepTask(1), previousTask: () => stepTask(-1), addToChat, usage, finish, removeTask,
    runChecks, checksCommand: commandOf('checks'), setupCommand: commandOf('setup'),
    runApp, appCommand: commandOf('app'),
  };
}

// The left side of a diff is not a file on disk. Its address says what to read from Git.
const originalUri = (folder, commit, file) =>
  vscode.Uri.from({ scheme: ORIGINAL_SCHEME, path: `/${file}`, query: JSON.stringify({ folder, commit, file }) });

const readAddress = (uri) => {
  const { folder, ...original } = JSON.parse(uri.query);
  return [folder, original];
};

const refuse = () => {
  throw new Error('Agent Board only reads original files.');
};

// Hands out bytes, not text, so VS Code decodes both sides of a diff in the same way.
const originals = {
  onDidChangeFile: () => ({ dispose() {} }), // What is in a commit never changes.
  watch: () => ({ dispose() {} }),
  readFile: (uri) => gitLib.readOriginal(...readAddress(uri)),
  stat: async (uri) =>
    ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: await gitLib.originalSize(...readAddress(uri)) }),
  // VS Code does not accept a file system without these.
  readDirectory: refuse,
  createDirectory: refuse,
  writeFile: refuse,
  delete: refuse,
  rename: refuse,
};

module.exports = { createCommands, originals, ORIGINAL_SCHEME };
