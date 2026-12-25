'use strict';

// What the user does in a page.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const checks = require('./checks');
const content = require('./chat-content');
const changesView = require('./changes-view');
const { copied } = require('./conversation');
const dialogs = require('./dialogs');
const { listLogs } = require('./chat-log');
const folderLock = require('./folder-lock');
const gitLib = require('./git');
const later = require('./later');
const runApp = require('./run-app');
const tabs = require('./tabs');

const { AGENTS, ALLOW_ALL } = agentsLib;
const MODES = ['ask', 'plan', 'edits', 'auto'];
const NAME = /^\w[\w.:/[\]-]{0,100}$/; // A model or effort: never something a program could read as an option.
const MAX_COPIED = 100_000;
const FORWARDED = ['reviewChanges', 'handOver', 'finish', 'runChecks', 'runApp']; // What the board does for a page.
const FILES_FRESH = 3000;
const SIDES = ['added', 'removed', 'same'];
const UNDONE = 'Note: the files in this folder were changed back to how they were before an earlier message. Look at them again before you go on.';
const BROUGHT_BACK = 'Note: the last undo was taken back, so the files in this folder changed again. Look at them again before you go on.';

const confirm = async (question, detail, yes) => await dialogs.confirm(question, detail, [yes]) === (yes.label ?? yes);

// Commands of Claude Code that are billed beyond the plan, or lead to that.
const COSTS = /^\s*\/(ultrareview|fast|usage-credits|extra-usage)(\s|$)/i;
const costsMoney = (text) => COSTS.test(text) || (/^\s*\/code-review(\s|$)/i.test(text) && /\bultra\b/i.test(text));
const MAX_GOAL = 2000;

const needsAsking = (agents, text) => agents.some((agent) => AGENTS[agent]?.kind === 'claude') && costsMoney(text);

/** Asks before agents may do everything without asking. `where`: "this chat", or the new tasks. */
function mayAllowAll(agents, where = 'this chat') {
  const names = agents.map((agent) => AGENTS[agent].label);
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const detail = `${who} will run any command, change or delete any file, also outside the task's folder, and use the internet, `
    + 'without asking you. A mistake, or a harmful text in something it reads, can do damage that Undo cannot bring back. '
    + `Its questions and plans still come to you. This is for ${where} only, until you pick another mode or close VS Code.`;
  return confirm(`Allow everything in ${where}?`, detail, { label: 'Allow All', danger: true });
}

/** Asks before a message that can cost money is sent. */
async function mayCost(text) {
  const detail = `"${text.trim().split(/\s+/)[0]}" can cost money beyond your Claude plan.`;
  return await dialogs.confirm('Send a command that can cost money?', detail, [{ label: 'Send Anyway', danger: true }]) === 'Send Anyway';
}

/**
 * Only the options that are known and safe to pass on. A review has no mode. `styles` were offered.
 * "Allow all" is dropped unless the user has confirmed it, or is asked by who gets the options.
 */
function cleanOptions(options, isReview = false, styles = [], isConfirmed = false) {
  const clean = {};
  for (const key of ['model', 'effort']) {
    const value = options?.[key];
    if (value === null || (typeof value === 'string' && NAME.test(value))) clean[key] = value;
  }
  if (!isReview && MODES.includes(options?.mode)) clean.mode = options.mode;
  if (!isReview && isConfirmed && options?.mode === ALLOW_ALL) clean.mode = ALLOW_ALL;
  if (typeof options?.fast === 'boolean') clean.fast = options.fast;
  if (options?.style === null || styles.includes(options?.style)) clean.style = options.style;
  return clean;
}

/** What goes with the answer to a question. Anything else a page sends is dropped. */
function cleanMore({ answers, text }) {
  const more = {};
  if (typeof text === 'string' && text) more.text = text.slice(0, MAX_COPIED);
  if (answers && typeof answers === 'object') {
    more.answers = Object.fromEntries(Object.entries(answers)
      .filter(([, list]) => Array.isArray(list))
      .map(([id, list]) => [id, list.filter((item) => typeof item === 'string')]));
  }
  return more;
}

/**
 * @param {{storage: string, pages: object, getChat: Function, chatsIn: (folder: string) => object[],
 *   switchAgent: (chat: object, to: {agent: any, model: any}) => Promise<void>,
 *   onAction: Function, onChange: Function, remember: (agent: string, options: object) => void,
 *   openSideBySide: Function, titleOf: (task: object) => string}} app
 */
function createActions(app) {
  const { storage, pages, getChat, chatsIn } = app;
  const imageFolder = path.join(storage, 'images');
  const listed = new Map(); // folder -> { at, files }
  let isMaking = false; // A task is being made from the start page.

  /** `later` is one of the choices of "Send later". The time itself is made here. */
  async function sendLater(chat, text, pictures, choice, page) {
    let at;
    if (choice?.when === 'time') {
      const typed = await dialogs.input({
        title: 'Send at what time?', prompt: 'HH:MM, for example 14:30. It is sent the next time the clock shows it.',
        validate: (line) => (later.typedTime(line, Date.now()) ? undefined : 'Type a time as HH:MM, for example 14:30.'),
      });
      at = typed === undefined ? undefined : later.typedTime(typed, Date.now());
    } else {
      at = later.offeredTime(choice, Date.now(), app.windows(chat.agent));
      if (!at) throw new Error('That time cannot be chosen any more. Try again.');
    }
    const isWanted = at && !chat.isLeft() && (!needsAsking([chat.agent], text) || await mayCost(text));
    if (!isWanted) return page.post({ type: 'notSent', key: chat.key, text });
    return chat.schedule(text, { images: content.saveImages(imageFolder, pictures) }, at);
  }

  async function send(chat, { text, images, later: choice }, page) {
    if (typeof text !== 'string') return;
    const pictures = content.readImages(images);
    if (!text.trim() && !pictures.length) return;
    if (choice !== undefined) return sendLater(chat, text, pictures, choice, page);
    chat.check(); // Before anything is written.
    // Asked only when needed: a message must be on its way before anything else can happen.
    if ((needsAsking([chat.agent], text) && !await mayCost(text))
      || !await chat.send(text, { images: content.saveImages(imageFolder, pictures) })) {
      page.post({ type: 'notSent', key: chat.key, text });
    }
  }

  async function setOptions(chat, { options }) {
    const wantsAll = !chat.isReview && options?.mode === ALLOW_ALL;
    if (wantsAll && chat.options().mode !== ALLOW_ALL && !await mayAllowAll([chat.agent])) {
      chat.setOptions({}); // The page shows it already: it is told how things are.
      return;
    }
    if (wantsAll && chat.movedTo) return; // Another agent got the chat while the question was open.
    const clean = cleanOptions(options, chat.isReview, app.about(chat.agent)?.styles, wantsAll);
    if (!Object.keys(clean).length) return;
    // A page sends all of its options: only what the user changed becomes the default for new chats.
    // `fast` and `style` belong to this chat only, which `remember` sees to.
    const changed = Object.fromEntries(Object.entries(clean).filter(([key, value]) => value !== chat.options()[key]));
    chat.setOptions(clean);
    app.remember(chat.agent, changed);
  }

  async function complete(chat, { seq, query }, page) {
    const { folder } = chat.task;
    let known = listed.get(folder);
    if (!known || Date.now() - known.at > FILES_FRESH) {
      known = { at: Date.now(), files: gitLib.listFiles(folder) };
      listed.set(folder, known);
    }
    const items = content.findFiles(await known.files, String(query ?? '')).map((file) => ({
      label: path.posix.basename(file),
      insert: `@${file} `,
      detail: file,
    }));
    page.post({ type: 'completions', key: chat.key, seq, items });
  }

  async function queue(chat, { name, id }, page) {
    const item = await chat.queued(name, id);
    if (!item || name !== 'edit') return;
    const images = content.asSent(imageFolder, item.images || []);
    page.post({ type: 'insert', key: chat.key, text: item.text, ...(images.length && { images }) });
  }

  // -------------------------------------------------------------------------------------------
  // The files before a message

  /** Only a copy that this conversation itself names can be used, whatever the page asks for. */
  function copyOf(chat, id) {
    const events = chat.log().events();
    // The note of an undo comes first: the copy it names can be that of a message too.
    const found = events.find((e) => e.type === 'notice' && e.undo === id && id)
      || events.find((e) => e.type === 'user' && e.checkpoint && (e.id === id || e.checkpoint === id))
      // A turn that the agent began by itself: its card stands for the message.
      || events.find((e) => e.type === 'changes' && e.message === e.id && e.id === id);
    if (!found) throw new Error('No copy of the files was saved there.');
    return { copy: found.checkpoint || found.undo || found.from, isUndone: found.type === 'notice' };
  }

  function requireQuiet(folder) {
    if (folderLock.isReserved(folder)) throw new Error(folderLock.reasonFor(folder));
    const app = runApp.inTheWay(storage, folder);
    if (app) throw new Error(app);
    // A program that was told to end may still be there for a moment, and write.
    const busy = chatsIn(folder).find((chat) => chat.status() !== 'idle' || chat.isSwitching || chat.isEnding());
    if (busy?.status() === 'background') {
      throw new Error(`${agentsLib.helpersAtWork(busy.agent)} Stop them, or wait until they are done.`);
    }
    if (busy) throw new Error(`${AGENTS[busy.agent].label} is working on this task. Stop it, or wait until it has finished.`);
    if (tabs.workingTab(folder) || Object.keys(AGENTS).some((agent) => tabs.findTab(agent, folder, true))) {
      throw new Error('This task is open in a terminal tab. Close that tab first.');
    }
    if ([false, true].some((isReview) => folderLock.isTaken(storage, { folder, isReview }))) {
      throw new Error('Another VS Code window has an agent working on this task.');
    }
  }

  async function undo(chat, { id }) {
    const { folder } = chat.task;
    const { copy, isUndone } = copyOf(chat, id);
    requireQuiet(folder);
    const [question, detail, yes] = isUndone
      ? ['Get the files back that the last undo changed?', 'The files go back to how they were before that undo. A copy of the files as they are now is saved first. Commits stay.', 'Get Files Back']
      : ['Change the files back?', 'The files go back to how they were before that message. A copy of the files as they are now is saved first, so you can get them back. Commits stay.', 'Change Files Back'];
    if (!await confirm(question, detail, yes)) return;
    await copied(folder); // The copy after the last answer must not see the undone files.
    if (chat.isLeft()) return; // The agent was switched meanwhile: the note would be lost.
    requireQuiet(folder); // Someone may have started while the question was open.
    const release = folderLock.reserve(storage, folder);
    let result;
    try {
      app.onChange(chat);
      result = await gitLib.restore(folder, copy);
    } finally {
      release();
    }
    const count = Array.isArray(result.files) ? result.files.length : result.files;
    chat.tellNext(isUndone ? BROUGHT_BACK : UNDONE);
    chat.note({
      type: 'notice', level: 'info', undo: result.saved,
      text: `${isUndone ? 'The files are back' : 'The files were changed back'} (${count} ${count === 1 ? 'file' : 'files'}). Commits stayed. The files as they were before are saved. The agent is told with your next message.`,
    });
    app.onChange(chat);
  }

  /** The lines of one file of a card of changes. The page only says which card: the copies are the log's. */
  async function turnDiff(chat, { id, path: name }, page) {
    const card = chat.log().events().find((e) => e.type === 'changes' && e.id === id);
    if (!card) return;
    const { folder } = chat.task;
    const at = (commit) => async ({ path: file }) => {
      const what = { commit, file };
      if (await gitLib.originalSize(folder, what) > changesView.MAX_BYTES) return { isLarge: true };
      return gitLib.readOriginal(folder, what);
    };
    let found;
    try {
      found = await changesView.diffFor({ files: card.files, before: at(card.from), after: at(card.to) }, name);
    } catch (error) {
      const isThere = (commit) => gitLib.git(folder, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
      const isGone = await Promise.all([isThere(card.from), isThere(card.to)]).then(() => false, () => true);
      found = { note: isGone ? gitLib.GONE : `This could not be read: ${error.message}` };
    }
    if (found) page.post({ type: 'turnDiff', key: chat.key, id, path: name, ...found });
  }

  // -------------------------------------------------------------------------------------------
  // Notes on a line of a diff

  /** The message of a note about one of these files. Undefined for anything a page of ours does not send. */
  function readNote({ name, seq, path: file, line, side, content: code, text }, files) {
    if (!['send', 'insert'].includes(name) || !Number.isSafeInteger(seq)) return undefined;
    if (!files.some((one) => one.path === file && !one.note)) return undefined;
    if (!Number.isSafeInteger(line) || line < 1 || !SIDES.includes(side)) return undefined;
    if (typeof code !== 'string' || code.length > MAX_COPIED || typeof text !== 'string' || !text.trim()) return undefined;
    return content.noteText({ path: file, line, side, content: code, text: text.slice(0, MAX_COPIED) });
  }

  /** Puts text at the end of a chat's message box. `asked` is the page the user is on. */
  function addToBox(chat, text, asked) {
    const inTabs = vscode.workspace.getConfiguration('agentBoard').get('openIn') === 'tab';
    // Else the side bar keeps it as the draft of that chat, shown or not.
    const page = asked.chat === chat ? asked : pages.tabOf(chat) || (!inTabs && asked);
    if (page && page.isReady) page.post({ type: 'insert', key: chat.key, text, add: true });
    else chat.inserts.push({ text, add: true });
  }

  /** Sends a note or adds it to the box, and tells the page that asked how it went. */
  async function passNote(page, { seq, name }, text, findChat) {
    let error;
    try {
      const chat = await findChat();
      const { folder } = chat.task;
      if (!fs.existsSync(folder)) throw new Error('The folder of this task is gone.');
      if (tabs.workingTab(folder)) throw new Error('This task is open in a terminal tab. Close that tab first to go on here.');
      pages.used(chat);
      if (name === 'insert') addToBox(chat, text, page);
      else {
        chat.check();
        if (!await chat.send(text, { images: [] })) throw new Error('It was not sent. Try again.');
      }
    } catch (failure) {
      error = failure.message;
    }
    page.post({ type: 'noted', seq, name, ...(error && { error }) });
  }

  /** A note on a card of changes, which is in the chat of the page. */
  async function note(chat, message, page) {
    const card = chat.log().events().find((e) => e.type === 'changes' && e.id === message.id);
    const text = card && readNote(message, card.files);
    if (text) await passNote(page, message, text, () => chat);
  }

  /** A note in the Changes view. `view` is the one the page has open, if any. */
  async function noteOnView(page, message, view) {
    if (!view || view.id !== message.view) {
      const error = 'This list of changes is out of date. Open Changes again.';
      if (Number.isSafeInteger(message.seq)) page.post({ type: 'noted', seq: message.seq, name: message.name, error });
      return;
    }
    // Only the changes of one task take notes, not a comparison of two.
    const text = view.task && readNote(message, [...view.files, ...(view.head?.files || [])]);
    if (!text) return;
    await passNote(page, message, text, async () => {
      const task = await app.onAction('currentTask', view.task);
      const agent = workerOf(task);
      if (!agent) throw new Error('It is not known which agent works on this task. Open the task from the list first.');
      return getChat(task, agent);
    });
  }

  /** What the Changes view of a task needs to offer notes. */
  const notesOf = (task) => ({ of: task.folder, agent: AGENTS[workerOf(task)]?.label || 'the agent' });

  // -------------------------------------------------------------------------------------------
  // Goals, reviews and connected tools, where the agent has them

  const hasAll = ({ agent }) => AGENTS[agent].kind === 'codex' && !AGENTS[agent].isLocal;

  function requireGoals(chat) {
    const { label, kind } = AGENTS[chat.agent];
    if (kind !== 'claude' && !hasAll(chat)) throw new Error(`${label} cannot work towards a goal.`);
    if (chat.isReview) throw new Error('A review only reads, so it cannot have a goal.');
    if (app.isTeamMember(chat)) throw new Error('A chat in a team cannot have a goal. End the team first.');
  }

  async function goal(chat) {
    requireGoals(chat);
    const { label } = AGENTS[chat.agent];
    // The first message gives the agent the rules of the task, such as never to push.
    const requireStarted = () => {
      if (!chat.log().sessionId() || chat.log().handover) throw new Error(`Send ${label} a message first, then set the goal.`);
    };
    requireStarted();
    const text = await dialogs.input({
      title: 'Set a Goal',
      prompt: `${label} goes on by itself until the goal is reached. That uses your plan the whole time. Stop ends it.`,
      placeholder: 'For example: all tests pass',
      validate(typed) {
        const goalText = typed.trim();
        if (!goalText) return 'Say what the goal is.';
        if (/[\r\n]/.test(goalText)) return 'Write the goal on one line.';
        if (goalText.length > MAX_GOAL) return `Use at most ${MAX_GOAL} characters.`;
      },
    });
    if (text === undefined || chat.isLeft()) return;
    requireGoals(chat); // Much can have happened while the question was open.
    requireStarted();
    const aim = text.trim();
    await chat.command(`/goal ${aim}`, (session) => session.setGoal(aim));
  }

  async function ownReview(chat) {
    const { label } = AGENTS[chat.agent];
    if (!hasAll(chat) || chat.isReview) throw new Error(`${label} has no review of its own here.`);
    const { main, tasks } = await gitLib.listTasks(chat.task.folder);
    const base = tasks.find((one) => one.folder === chat.task.folder)?.base || main.branch;
    const uncommitted = { label: 'The uncommitted changes' };
    const all = { label: `All of the task, compared with ${base}` };
    const picked = await dialogs.pick([uncommitted, all], { title: `What should ${label} review?` });
    if (!picked || chat.isLeft()) return;
    const [text, target] = picked === uncommitted
      ? ['Review the uncommitted changes.', 'uncommitted']
      : [`Review all changes of this task, compared with ${base}.`, { branch: base }];
    await chat.command(text, (session) => session.review(target));
  }

  async function tools(chat, page) {
    const { label, kind } = AGENTS[chat.agent];
    try {
      if (kind !== 'claude' && !hasAll(chat)) throw new Error(`${label} does not say which tools are connected.`);
      page.post({ type: 'tools', key: chat.key, tools: await chat.tools() });
    } catch (error) {
      page.post({ type: 'tools', key: chat.key, error: error.message });
    }
  }

  async function toggleSuggestions() {
    const config = vscode.workspace.getConfiguration('agentBoard');
    await config.update('suggestions', config.get('suggestions') === false, vscode.ConfigurationTarget.Global);
    app.redrawAll(); // A program that runs gets it with its next start.
  }

  const changesSince = (chat, { id }) => app.onAction('changesSince', chat.task, { id: copyOf(chat, id).copy });

  // -------------------------------------------------------------------------------------------
  // The other agent, earlier conversations and the export

  /**
   * The agent that did the work of a task: who has its work chat, or else who the task is for. A
   * review does not say, because every agent but Claude is reviewed by Claude.
   */
  function workerOf(task) {
    const assigned = agentsLib.agentFor(task);
    const worked = chatsIn(task.folder).filter((chat) => !chat.isReview);
    return (worked.find((chat) => chat.agent === assigned) || worked[0])?.agent || assigned;
  }

  /** Puts an answer into the other agent's box. Sending it is the user's decision. */
  async function toOther(chat, { text }) {
    if (typeof text !== 'string' || !text.trim()) return;
    const worker = workerOf(chat.task);
    const toReview = !chat.isReview && (!worker || worker === chat.agent);
    const target = toReview || !worker
      ? getChat(chat.task, agentsLib.otherAgent(chat.agent), toReview)
      : getChat(chat.task, worker);
    target.inserts.push(text.slice(0, MAX_COPIED));
    await pages.show(target);
    // A page that was open already is not drawn again, so hand the text over now.
    for (const page of pages.of(target)) {
      if (!page.isReady) continue;
      for (const one of target.inserts.splice(0)) page.post({ type: 'insert', key: target.key, ...(typeof one === 'string' ? { text: one } : one) });
    }
  }

  async function newChat(chat) {
    if (chat.isReview) return app.onAction('handOver', chat.task);
    const { label } = AGENTS[chat.agent];
    const stops = chat.status() === 'background' ? `${agentsLib.helpersAtWork(chat.agent)} They are stopped. ` : `${label} stops working. `;
    const detail = `${chat.status() === 'idle' ? '' : stops}The files stay as they are. This conversation stays in the history.`;
    if (!await confirm(`Start a new conversation with ${label}?`, detail, 'New Conversation')) return;
    await chat.startOver();
    chat.redraw();
  }

  async function history(chat) {
    const { agent, task: { folder }, isReview } = chat;
    const items = listLogs(storage, { agent, folder, isReview })
      .filter((entry) => entry.id !== chat.log().id)
      .map((entry) => ({
        id: entry.id,
        label: entry.title,
        description: `${new Date(entry.at).toLocaleString()} · ${entry.messages} ${entry.messages === 1 ? 'message' : 'messages'}`,
      }));
    if (!items.length) return dialogs.tell('info', 'There are no earlier conversations here.');
    const choice = await dialogs.pick(items, { title: `Earlier conversations with ${AGENTS[agent].label}` });
    if (!choice) return;
    const stops = chat.status() === 'background' ? `${agentsLib.helpersAtWork(agent)} They are stopped when another conversation is opened.`
      : `${AGENTS[agent].label} stops working when another conversation is opened.`;
    if (chat.status() !== 'idle' && !await confirm('Open the other conversation?', stops, 'Stop and Open')) return;
    await chat.open(choice.id);
    chat.redraw();
  }

  async function exportChat(chat) {
    const events = chat.log().events();
    if (!events.some((event) => event.type === 'user')) throw new Error('There is nothing to export yet.');
    const name = app.titleOf(chat.task);
    const file = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `${name.replace(/[\\/:*?"<>|]/g, '-')}-${chat.agent}.md`)),
      filters: { Markdown: ['md'] },
      saveLabel: 'Export',
    });
    if (!file) return;
    const { label } = AGENTS[chat.agent];
    await fs.promises.writeFile(file.fsPath, content.toMarkdown(events, { title: `${label}: ${name}`, label }));
  }

  async function moveToTerminal(chat) {
    const { task, agent, isReview } = chat;
    const { label, hasTerminal } = AGENTS[agent];
    if (!hasTerminal) throw new Error(`${label} can only be used in a chat.`);
    if (chat.log().handover) throw new Error(`Send a message first, so that ${label} gets the conversation.`);
    const id = chat.log().sessionId();
    // A copy that has not been used yet still carries the id of the original.
    if (!id || chat.log().fork) throw new Error('There is no conversation to move yet. Send a message first.');
    chat.check();
    if (chat.status() !== 'idle') {
      const isAway = chat.status() === 'background';
      const detail = `${isAway ? 'They stop' : 'It stops'} now, and the conversation continues in a terminal.`;
      const question = isAway ? agentsLib.helpersAtWork(agent) : `${AGENTS[agent].label} is still working.`;
      if (!await confirm(question, detail, 'Stop and Move')) return;
      if (chat.isMoving || chat.isLeft()) return;
    }
    // Two programs in one conversation would lose messages, so this one has to end first.
    chat.isMoving = true;
    try {
      await chat.pause('This conversation went on in a terminal. What was said there is not shown here.');
      tabs.resumeInTerminal(task, agent, id, isReview);
    } finally {
      chat.isMoving = false;
    }
    chat.redraw();
  }

  function openFile(chat, { path: file }) {
    const { folder } = chat.task;
    const name = String(file);
    // A file elsewhere is opened only if a step or a question in this conversation names it.
    const isNamed = chat.log().events().some((event) => event.files?.some((one) => one.path === name));
    const found = agentsLib.placeOf(name, folder);
    if (!isNamed && found.outside) throw new Error('That file is outside the task folder, so it is not opened.');
    // The path that was checked is the one that is opened.
    return vscode.window.showTextDocument(vscode.Uri.file(path.resolve(folder, isNamed ? name : found.path)));
  }

  const actions = {
    newTask: () => pages.showStart(), // Running chats go on.
    openInTab: (chat) => (pages.tabOf(chat) ? pages.tabOf(chat).reveal() : pages.openTab(chat)),
    openInTerminal: moveToTerminal,
    newChat,
    workChat: ({ task, agent }) => pages.show(getChat(task, workerOf(task) || agentsLib.otherAgent(agent))),
    history,
    async fork(chat) {
      const { kind, label } = AGENTS[chat.agent];
      if (kind === 'acp') throw new Error(`${label} cannot go on in a copy of a conversation.`);
      await chat.fork();
      chat.redraw();
    },
    export: exportChat,
    stopChecks: ({ task }) => checks.stop(task.folder),
    stopApp: ({ task }) => runApp.stop(task.folder),
    compact: (chat) => chat.compact(),
    goal,
    clearGoal: (chat) => chat.clearGoal(),
    ownReview,
    tools,
    toggleSuggestions: () => toggleSuggestions(),
    sideBySide({ task, agent, isReview }) {
      const partner = (isReview && workerOf(task)) || agentsLib.otherAgent(agent);
      const other = { task, agent: partner, isReview: !isReview };
      const own = { task, agent, isReview };
      return app.openSideBySide(isReview ? [other, own] : [own, other]);
    },
  };

  const fromPage = {
    send,
    stop: (chat) => chat.stop(),
    answer: (chat, message) => chat.answer(message.id, message.choice, cleanMore(message)),
    setOptions,
    switchAgent: (chat, { agent, model }) => app.switchAgent(chat, { agent, model }),
    checkWith: (chat, { agent }) => app.checkWith(chat, agent),
    team: (chat, { name, member }) => app.team(chat, { name, member }),
    complete,
    queue,
    undo,
    changesSince,
    turnDiff,
    note,
    toOther,
    openFile,
    openLink(chat, { url }) {
      const link = vscode.Uri.parse(String(url), true);
      if (['http', 'https'].includes(link.scheme)) return vscode.env.openExternal(link);
    },
    openApp({ task }, { url }) {
      // Only the address that the card was given, never one that the page made up.
      if (url && url === runApp.describe(task.folder)?.url) return vscode.env.openExternal(vscode.Uri.parse(url, true));
    },
    action(chat, { name }, page) {
      if (Object.hasOwn(actions, name)) return actions[name](chat, page);
      if (FORWARDED.includes(name)) return app.onAction(name, chat.task);
    },
  };

  /** The start page, which has no chat yet. */
  async function fromStart(page, { type, name, text, agents, options, models, images, together, lead, base, background }) {
    if (type === 'action' && name === 'newTask') return app.onAction('newTask');
    if (type === 'branches') return page.post({ type: 'branches', ...await app.onAction('branches') });
    if (type !== 'newTask' || typeof text !== 'string') return;
    if (isMaking) return; // Enter pressed twice.
    content.readImages(images); // Refused here, before a task is made.
    const task = {
      text, agents, options: cleanOptions(options, false, [], true), images: images || [],
      ...(typeof name === 'string' && name.trim() && { name: name.slice(0, 100) }),
      ...(models && typeof models === 'object' && { models }),
      ...(together !== undefined && { together, lead }),
      ...(typeof base === 'string' && { base }),
      ...(background === true && { background }),
    };
    isMaking = true;
    try {
      if (Array.isArray(agents) && !together && needsAsking(agents, text) && !await mayCost(text)) {
        page.post({ type: 'notSent', key: '', text });
        return;
      }
      // False: the user answered a question with no. The text goes back, and that is all.
      const made = await app.onAction('newTask', undefined, task);
      if (made === false) page.post({ type: 'notSent', key: '', text });
      // The start page stays: it is told to empty its box.
      else if (made && task.background) page.post({ type: 'started' });
    } finally {
      isMaking = false;
    }
  }

  async function receive(page, message) {
    try {
      if (!page.chat) {
        if (!message?.key) await fromStart(page, message || {});
        return;
      }
      // A click or text meant for the chat that was shown a moment ago must not reach this one.
      if (message?.key !== page.chat.key || !Object.hasOwn(fromPage, message.type)) return;
      pages.used(page.chat);
      await fromPage[message.type](page.chat, message, page);
    } catch (error) {
      if (message.type === 'send' || message.type === 'newTask') {
        page.post({ type: 'notSent', key: message.key ?? '', text: message.text });
      }
      dialogs.tell('error', error.message);
    }
  }

  return { receive, noteOnView, notesOf };
}

module.exports = { createActions, cleanOptions, mayAllowAll };
