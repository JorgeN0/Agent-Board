'use strict';

// The chats as the user sees them. A chat is a conversation (lib/conversation.js) that goes on by
// itself. A page only shows it (lib/chat-pages.js): the page in the side bar shows the chat the user
// picked last, and any chat can also be opened in an editor tab. lib/chat-actions.js does what the
// user asks for in a page. docs/chat-panel.md describes the messages.

const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const checks = require('./checks');
const runApp = require('./run-app');
const { createActions, cleanOptions } = require('./chat-actions');
const { createKnowledge } = require('./chat-agents');
const { createConnect } = require('./connect');
const { createPrompts } = require('./prompts');
const content = require('./chat-content');
const dialogs = require('./dialogs');
const folderLock = require('./folder-lock');
const { removeOldClaims } = require('./later');
const gitLib = require('./git');
const { createPages } = require('./chat-pages');
const { openConversation } = require('./conversation');
const ollama = require('./ollama');
const tabs = require('./tabs');
const { createTeamChats } = require('./team-chats');
const { createWorkLog } = require('./work-log');

const { AGENTS } = agentsLib;
const DEFAULTS = 'agentBoard.defaults';
const LATER = 'agentBoard.later'; // The chats with a message set for later, to open them after a reload.
const MAX_SIDE_BY_SIDE = 4;
const PLANS = Object.keys(AGENTS).filter((id) => AGENTS[id].hasPlan);

const chats = new Map(); // key -> chat
let storage; // Where conversations are saved.
let global; // What is remembered for every window.
let local; // And for this project.
let onAction; // Runs a command of the board for a task.
let onChange; // Tells the board that a chat's state changed.
let onLimits;
let titleOf; // The name of a task, as the list shows it.
let listTasks; // The list for the page in the side bar.
let liveOf; // What the list says a task does now.
let workLog; // How much each agent did.
let sentBusy; // The agents at work, as the page last heard.
let runOnTask; // Runs a command of the list for that page.
let onShown; // The view in the side bar was made or is visible again.
let pages;
let knowledge;
let connect; // The Connect page, and which agents can be picked.
let prompts; // The saved prompts.
let teams; // The teams that work in these chats.
let isClosing = false; // VS Code is closing: whatever starts now would be cut off.
let clock; // Looks now and then whether the use of the plans has to be read again.

const CLOCK = 30_000;
// How old the use of a plan may be: when a page has just opened, while one is open, and otherwise.
const OPENED_GAP = 60_000;
const OPEN_GAP = 5 * 60_000;
const HIDDEN_GAP = 15 * 60_000;

function setUp(context, handlers) {
  isClosing = false;
  storage = path.join(context.globalStorageUri.fsPath, 'chats');
  removeOldClaims(storage);
  global = context.globalState;
  local = context.workspaceState;
  ({ onAction, onChange, onLimits, titleOf = agentsLib.shortName, listTasks, runOnTask, onShown = () => {}, liveOf = () => ({}) } = handlers);
  workLog = createWorkLog({ memory: context.workspaceState });
  sentBusy = undefined;
  knowledge = createKnowledge({
    memory: global,
    folder: context.globalStorageUri.fsPath,
    settings: tabs.launchSettings,
    onLearn(agent, event) {
      for (const page of pages.all()) {
        // Every page shows both subscriptions, and can pick a model of any agent.
        page.post({ type: 'event', event });
      }
      if (event.type === 'limits') onLimits?.();
      pages.changed(); // The names of the models may be known now.
    },
  });
  const actions = createActions({
    storage, getChat, openSideBySide, switchAgent, remember,
    isTeamMember: (chat) => teams.isMember(chat),
    about: (agent) => knowledge.about(agent),
    windows: (agent) => knowledge.limits()[agent]?.windows,
    redrawAll: () => pages.all().forEach((page) => page.draw()),
    checkWith: (chat, agent) => teams.checkWith(chat, agent),
    team: (chat, message) => teams.command(chat, message),
    chatsIn,
    titleOf: (task) => titleOf(task),
    pages: { // Made below: each needs the other.
      show: (chat) => pages.show(chat),
      openTab: (chat) => pages.openTab(chat),
      tabOf: (chat) => pages.tabOf(chat),
      of: (chat) => pages.of(chat),
      used: (chat) => pages.used(chat),
      showStart: () => pages.showStart(),
    },
    onAction: (...args) => onAction(...args),
    onChange: (chat) => onChange(chat),
  });
  connect = createConnect({
    memory: global,
    settings: tabs.launchSettings,
    folder: context.globalStorageUri.fsPath,
    check: (agent) => knowledge.probe(agent, true),
    confirm: dialogs.confirm,
    openLink: (address) => vscode.env.openExternal(vscode.Uri.parse(address)),
    post: (message) => pages.toSideBar(message),
    removeCopies: () => ollama.removeCopies(),
    // The start page offers the agents, so it is told of the new set.
    onChange() {
      // A program of an agent that was switched off must not be used again. For Local, the copies of the
      // models that it works with are deleted.
      const offered = connect.available();
      for (const chat of chats.values()) if (!offered.includes(chat.agent)) chat.renew();
      for (const page of pages.all()) {
        if (page.chat) page.post({ type: 'agents', ...choices() });
        else page.draw();
      }
      freshenLimits(OPENED_GAP);
    },
  });
  prompts = createPrompts({
    memory: global, confirm: dialogs.confirm, pick: dialogs.pick, input: dialogs.input,
    onChange() {
      for (const page of pages.all()) page.post({ type: 'prompts', prompts: prompts.list() });
    },
  });
  pages = createPages({
    media: vscode.Uri.joinPath(context.extensionUri, 'media'),
    memory: context.workspaceState,
    describe,
    titleOf: (task) => titleOf(task),
    listTasks: () => listTasks(),
    runOnTask: (...args) => runOnTask(...args),
    onShown: () => onShown(),
    liveOf: (folder, agent) => liveOf(folder, agent),
    work: workMessage,
    onConnect: (message) => connect.receive(message),
    onNote: (...args) => actions.noteOnView(...args),
    notesOf: (task) => actions.notesOf(task),
    restore: restoreChat,
    async receive(page, message) {
      if (message?.type === 'prompts') return prompts.receive(message).catch((error) => dialogs.tell('error', error.message));
      if (message?.type !== 'ready') return actions.receive(page, message);
      page.isReady = true;
      page.draw();
      if (page.chat) delete page.chat.cameFrom; // The page has had its chance to move the draft.
      learnAbout(connect.available());
      freshenLimits(OPENED_GAP);
    },
  });
  teams = createTeamChats({
    memory: context.workspaceState,
    keyOf, getChat, findChat, startChat,
    pagesOf: (chat) => pages.of(chat),
    redraw: redrawTasks,
    available,
    inTerminal: (folder, reviewer) => tabs.workingTab(folder) || tabs.findTab(reviewer, folder, true),
    titleOf: (task) => titleOf(task),
    news: (...args) => dialogs.news(...args),
    tell: (...args) => dialogs.tell(...args),
  });
  clearInterval(clock);
  clock = setInterval(() => freshenLimits(), CLOCK);
  clock.unref?.();
  context.subscriptions.push(vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) freshenLimits(); }));
  // A message set for later must go also if nobody opens its chat.
  for (const about of Object.values(local.get(LATER) ?? {})) restoreChat(about);
  return pages.register();
}

/** The model and effort picked last are what a new chat of this agent starts with. */
function remember(agent, { model, effort }) {
  // It sends out helpers and uses far more of the plan: only for the chat where the user picked it.
  if (effort === 'ultracode') effort = undefined;
  if (model === undefined && effort === undefined) return;
  const all = global.get(DEFAULTS) || {};
  global.update(DEFAULTS, { ...all, [agent]: { ...all[agent], ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) } });
}

/** The pickers need to know what a program offers. If nothing is known yet, one is asked once. */
function learnAbout(agents) {
  // One the user has not connected is not started just to look.
  for (const agent of agents.filter((id) => connect.available().includes(id))) {
    const atWork = [...chats.values()].some((chat) => chat.agent === agent && chat.isRunning());
    if (!knowledge.about(agent) && !atWork) knowledge.probe(agent);
  }
}

// ---------------------------------------------------------------------------------------------
// Chats

const keyOf = (agent, folder, isReview) => JSON.stringify([folder, agent, isReview]);
const findChat = (agent, folder, isReview = false) => chats.get(keyOf(agent, folder, isReview));
const chatsIn = (folder) => [...chats.values()].filter((chat) => chat.task.folder === folder);

/** The chat whose program works (not reviews) in this folder. */
const workingChat = (folder) => chatsIn(folder).find((chat) => !chat.isReview && chat.isRunning());

/** How many messages set for later the chats of this folder hold. */
const laterCount = (folder) => chatsIn(folder).reduce((sum, chat) => sum + chat.queue().filter((item) => item.at).length, 0);

/** How many chats wait for an answer. */
const waiting = () => [...chats.values()].filter((chat) => chat.status() === 'needs you').length;

function getChat(task, agent, isReview = false) {
  const key = keyOf(agent, task.folder, isReview);
  // The agent may have switched branches since the chat was opened.
  if (chats.has(key)) return Object.assign(chats.get(key), { task });
  const chat = { key, task, agent, isReview, isMoving: false, inserts: [] };
  const showing = () => pages?.of(chat) ?? [];
  const isShown = () => showing().some((page) => page.isVisible());
  const post = (event) => {
    for (const page of showing()) page.post({ type: 'event', event });
  };
  const counted = new Set(); // The ids of the steps of this turn.
  /** A step is a tool the agent used or an answer it wrote, however many events tell of it. */
  function count({ type, id }) {
    if ((type === 'tool' || type === 'text') && !counted.has(id)) {
      counted.add(id);
      workLog.note(agent);
    } else if (type === 'end' || (type === 'turn' && !chat.log().inBackground())) counted.clear(); // Helpers' steps may still go on.
  }
  const conversation = openConversation(chat, {
    storage,
    settings: tabs.launchSettings,
    mayStart: () => mayStart(chat),
    canSee: (model) => canSee(agent, model),
    isShown,
    wantsSuggestions: () => !teams.isMember(chat),
    inTeam: () => teams.isMember(chat),
    onEvent(event) {
      count(event);
      pages?.changed();
      post(withImages([event])[0]);
      if (event.type === 'ask' && !event.auto && !isShown()) tellUser(chat, event);
      if (event.type === 'end' && event.signIn) {
        dialogs.tell('warning', `${AGENTS[agent].label} is not signed in.`, { label: 'Connect', run: openConnect });
      }
    },
    onStatus() {
      onChange(chat); // First: the list's message about a finished chat depends on the team as it was.
      teams.look(chat);
      pages?.changed();
    },
    onLearn: (event) => knowledge.learn(agent, event),
    onQueue() {
      noteLater(chat);
      post(queueEvent(chat));
      pages?.changed();
      // Later, because the queue changes in the middle of sending.
      setImmediate(() => teams.look(chat));
    },
    wantsLimits() {
      const isTime = knowledge.mayAsk(agent);
      if (isTime && AGENTS[agent].usage) knowledge.readByCommand(agent);
      return isTime;
    },
    defaults: () => ({ model: null, effort: null, ...global.get(DEFAULTS)?.[agent] }),
    firstPrompt(description) {
      // A new task may have no description, and an empty message would explain nothing.
      return agentsLib.taskPrompt({ ...chat.task, name: agentsLib.shortName(chat.task), description });
    },
  });
  Object.assign(chat, conversation, {
    live() {
      const { model, ...live } = conversation.live();
      const known = knowledge.about(agent)?.models?.find((one) => one.id === model);
      return { ...live, ...(model && { model: known?.label || agentsLib.modelName(model) }) };
    },
    // A button from before a switch shows who has the chat now.
    show: () => (chat.movedTo ? chat.movedTo.show() : pages.show(chat)),
    redraw: () => showing().forEach((page) => page.draw()),
    isReady: () => showing().some((page) => page.isReady),
  });
  chats.set(key, chat);
  return chat;
}

function noteLater({ key, task, agent, isReview, queue }) {
  const all = { ...local.get(LATER) };
  const isDue = queue().some((item) => item.at);
  if (!isDue && !all[key]) return;
  if (isDue) all[key] = { task, agent, isReview };
  else delete all[key];
  local.update(LATER, all);
}

/** The one rule of Agent Board: never two agents working in one folder. */
function mayStart(chat) {
  const { task, agent, isReview } = chat;
  if (isClosing) throw new Error('VS Code is closing.');
  // A branch made by hand, or an older chat, can name an agent that the user has not said yes to.
  if (!connect.available().includes(agent)) {
    throw new Error(`${AGENTS[agent].label} is not turned on in Agent Board. You can do that under Connect AI Models.`);
  }
  tabs.requireProgram(agent);
  if (chat.isSwitching) throw new Error('The agent of this chat is being switched. Try again in a moment.');
  if (chat.isMoving) throw new Error('This conversation is moving to a terminal.');
  if (!fs.existsSync(task.folder)) throw new Error('The folder of this task is gone.');
  if (folderLock.isReserved(task.folder)) throw new Error(folderLock.reasonFor(task.folder));
  const others = chatsIn(task.folder);
  const terminal = isReview ? tabs.findTab(agent, task.folder, true) : tabs.workingTab(task.folder);
  if (terminal) throw new Error('This task is open in a terminal tab. Close that tab first to go on here.');
  const other = !isReview && others.find((o) => o !== chat && !o.isReview && (o.isRunning() || o.isEnding()));
  if (other) {
    throw new Error(other.status() === 'background' ? agentsLib.helpersAtWork(other.agent)
      : `${AGENTS[other.agent].label} is already working on this task.`);
  }
}

/**
 * Hands a chat to another agent: the program of the first ends, and the other gets the conversation
 * with the next message. Nothing is started here. What a page asks for is not trusted.
 */
async function switchAgent(chat, { agent, model }) {
  const { isReview } = chat;
  const { folder } = chat.task;
  const wanted = cleanOptions({ model }, isReview);
  function check() {
    if (typeof agent !== 'string' || !connect.available().includes(agent)) {
      throw new Error('That agent is not turned on in Agent Board. You can do that under Connect AI Models.');
    }
    if (isReview && !AGENTS[agent].canReview) throw new Error(`${AGENTS[agent].label} cannot be held to reading only, so it cannot review.`);
    tabs.requireProgram(agent);
    if (model !== undefined && model !== null && wanted.model === undefined) throw new Error('That model cannot be used.');
    agentsLib.checkOptions(agent, { model: wanted.model ?? null });
  }
  check();
  if (agent === chat.agent) {
    if (wanted.model === undefined) return;
    const isNew = wanted.model !== chat.options().model;
    chat.setOptions(wanted);
    if (isNew) remember(agent, wanted);
    return;
  }

  const { label } = AGENTS[agent];
  const key = keyOf(agent, folder, isReview);
  function requireFree() {
    if (chats.get(chat.key) !== chat) throw new Error('This chat has been switched already.');
    if (!fs.existsSync(folder)) throw new Error('The folder of this task is gone.');
    if (folderLock.isReserved(folder)) throw new Error(folderLock.reasonFor(folder));
    if (folderLock.isTaken(storage, { folder, isReview })) throw new Error('Another VS Code window has an agent working on this task.');
    if (isReview ? tabs.findTab(agent, folder, true) : tabs.workingTab(folder)) {
      throw new Error('This task is open in a terminal tab. Close that tab first to go on here.');
    }
    const target = chats.get(key);
    if (chat.isMoving || target?.isMoving) throw new Error('This conversation is moving already.');
    // Helpers go on without anyone being asked to wait for them, so they are never cut off by a switch.
    const helping = [chat, target].find((one) => one?.status() === 'background');
    if (helping) throw new Error(`${agentsLib.helpersAtWork(helping.agent)} Wait until they are done, or press Stop.`);
    if (target && target.status() !== 'idle') throw new Error(`${label} is already working on this task.`);
  }
  requireFree();
  if (chat.status() !== 'idle') {
    const old = AGENTS[chat.agent].label;
    const detail = `${old} stops where it is, and the files stay as they are. ${label} gets the conversation with your next message.`;
    if (!await dialogs.confirm(`Stop ${old} and go on with ${label}?`, detail, ['Stop and Switch'])) return;
    check();
    requireFree(); // Much can have happened while the question was open.
  }

  const target = getChat(chat.task, agent, isReview);
  const mark = (isMoving) => {
    for (const one of [chat, target]) Object.assign(one, { isMoving, isSwitching: isMoving });
  };
  let next = target;
  mark(true);
  try {
    chat.hold(); // Or it would try to leave while the agent is stored, and be refused.
    // First, so that a failure here leaves everything as it was.
    const branch = isReview ? undefined : await storeAgentFor(folder, agent);
    const left = await chat.leave();
    chats.delete(chat.key);
    // The task has another agent now, and every chat of it has to know.
    const retask = (to) => {
      for (const one of chatsIn(folder)) one.task = { ...one.task, branch, agent: to };
    };
    if (branch) retask(agent);
    try {
      await target.takeOver(left, { model: wanted.model });
      chat.forgetQueue();
    } catch (error) {
      // The user must be able to go on where they were.
      if (branch) {
        await storeAgentFor(folder, chat.agent).catch(() => {});
        retask(chat.agent);
      }
      next = getChat(branch ? target.task : chat.task, chat.agent, isReview);
      next.requeue(left.queue);
      throw new Error(`The chat could not be handed to ${label}: ${error.message}`);
    }
    if (wanted.model !== undefined) remember(agent, { model: wanted.model });
  } finally {
    mark(false);
    if (chats.get(chat.key) !== chat) {
      next.inserts.push(...chat.inserts.splice(0));
      next.redraw(); // A tab may show the chat that the new agent had here before.
      next.cameFrom = chat.key;
      chat.movedTo = next;
      dialogs.seen(chat.key);
      pages.replace(chat, next);
      onChange(next);
      // It did not work out, and the old agent has the chat again.
      if (next.agent === chat.agent) teams.look(next);
    }
  }
  teams.switched(chat, next);
}

/** Stores the task's agent, on the branch that Git names now. Returns that branch. */
async function storeAgentFor(folder, agent) {
  const task = (await gitLib.listTasks(folder)).tasks.find((one) => one.folder === folder);
  if (!task) throw new Error('This task cannot be changed right now: its folder is not on a branch (for example during a rebase).');
  await gitLib.storeAgent(folder, task.branch, agent);
  return task.branch;
}

function tellUser(chat, ask) {
  return dialogs.news(
    `${AGENTS[chat.agent].label} needs your answer in "${titleOf(chat.task)}": ${ask.title}`,
    { label: 'Show', run: () => chat.show() },
    chat.key,
  );
}

/** A chat that VS Code remembered. What it hands back can be anything. */
function restoreChat(about) {
  const { task, agent, isReview } = about || {};
  const isUsable = typeof task?.folder === 'string' && Object.hasOwn(AGENTS, agent) && fs.existsSync(task.folder);
  return isUsable ? getChat(task, agent, Boolean(isReview)) : undefined;
}

// ---------------------------------------------------------------------------------------------
// What a page is told

/** How much each agent did: all of it, or what changed since it was last asked. Nothing if nothing did. */
function workMessage(isAll) {
  const atWork = [...chats.values()].filter((chat) => ['working', 'background'].includes(chat.status()));
  const busy = [...new Set(atWork.map((chat) => chat.agent))].sort();
  const changed = workLog.takeChanged();
  const isSame = String(busy) === sentBusy && !Object.keys(changed.minutes).length && !Object.keys(changed.hours).length;
  if (!isAll && isSame) return undefined;
  sentBusy = String(busy);
  return { type: 'work', now: Date.now(), isAll, ...(isAll ? workLog.all() : changed), busy };
}

const withImages = (events) => content.withSources(path.join(storage, 'images'), events);

const queueEvent = (chat) => ({
  type: 'queue',
  items: chat.queue().map(({ id, text, images = [], at, due }) =>
    ({ ...withImages([{ id, text, images }])[0], ...(at && { at }), ...(due && { due }) })),
});

/** The agents that can be picked, what they offer, and `others` that are here but not turned on. */
function choices() {
  const agents = connect.available().map((id) => {
    const { label, canReview, isLocal, hasPlan } = AGENTS[id];
    return { id, label, canReview: Boolean(canReview), ...(isLocal && { isLocal }), ...(hasPlan && { hasPlan }) };
  });
  return {
    agents,
    offers: Object.fromEntries(agents.map(({ id }) => [id, knowledge.about(id)])),
    others: connect.others().map((id) => ({ id, label: AGENTS[id].label })),
  };
}

/** Everything a page needs to draw a chat from the start. Without a chat it is the start page. */
function describe(chat, place) {
  const { offers, ...who } = choices();
  const shared = {
    limits: knowledge.limits(), prompts: prompts.list(), ...who, offers, team: (chat && teams.describe(chat)) || null,
    suggestions: tabs.launchSettings().suggestions !== false,
  };
  if (!chat) return { type: 'init', place, key: '', events: [], about: offers, options: null, ...shared };
  shared.app = runApp.describe(chat.task.folder);
  const { key, task, agent, isReview } = chat;
  const { label, hasTerminal, kind } = AGENTS[agent];
  const named = {
    name: titleOf(task), branch: task.branch, agent, agentLabel: label, isReview,
    canTerminal: Boolean(hasTerminal), canCopy: kind !== 'acp', canCompact: kind !== 'acp',
  };
  const events = withImages(chat.log().events());
  if (chat.queue().length) events.push(queueEvent(chat));
  return {
    type: 'init', place, key, task: named, chat: { task, agent, isReview }, events,
    ...(chat.cameFrom && { cameFrom: chat.cameFrom }),
    about: knowledge.about(agent), options: chat.options(), ...shared,
  };
}

// ---------------------------------------------------------------------------------------------
// What the board asks for

/** Shows the last conversation with this agent about this task, or an empty one. */
const showChat = (task, agent, isReview) => pages.show(getChat(task, agent, isReview));

/**
 * Begins a new conversation. It shows `text`; `prompt`, if given, is what the agent gets. With
 * `quiet` the panel goes on showing what it shows. `team`: a team sends this and not the user.
 * Resolves with false if the message did not leave.
 */
async function startChat(task, agent, isReview, { text = '', prompt, options, images, quiet, team, isWanted } = {}) {
  tabs.requireProgram(agent);
  const pictures = content.readImages(images);
  const wanted = cleanOptions(options, isReview, [], true); // New tasks: asked about in lib/commands.js.
  agentsLib.checkOptions(agent, agentsLib.forProgram(wanted));
  const chat = getChat(task, agent, isReview);
  chat.check(); // Before the last conversation is put away.
  const before = chat.log().events();
  // A new task whose folder was set up has only that card so far, which stays.
  if (before.some((event) => event.type === 'check') && !before.some((event) => event.type === 'user')) chat.setOptions(wanted);
  else await chat.startOver(wanted);
  chat.redraw();
  if (!quiet) await chat.show();
  return chat.send(text || `Task: ${agentsLib.shortName(task)}`, {
    prompt, team, isWanted, description: text, images: content.saveImages(path.join(storage, 'images'), pictures),
  });
}

const showStart = () => pages.showStart();

/** The chat that has this one's conversation now, after a change of agent. */
const nowOf = (chat) => (chat.movedTo ? nowOf(chat.movedTo) : chat);

/** Puts the card of a command of the user into a conversation, or brings it up to date. */
function card(chat, event) {
  const now = nowOf(chat);
  if (now.isSwitching) setTimeout(card, 100, chat, event);
  else now.note(event);
}

/** The app of a task started, printed something or ended: every chat of the task shows it. */
function appChanged(folder) {
  if (isClosing) return;
  const app = runApp.describe(folder);
  for (const chat of chatsIn(folder)) for (const page of pages.of(chat)) page.post({ type: 'app', key: chat.key, app });
}

/** Something about the task of this chat changed that is not its conversation. */
const changed = (chat) => onChange(nowOf(chat));

/**
 * Begins the chat of a new task whose folder is set up first. The first message, if there is one, waits
 * in the queue: whatever happens meanwhile, it is saved with the conversation and can be seen there.
 */
async function prepareChat(task, agent, { text = '', options, images } = {}, hasMessage = true) {
  const chat = getChat(task, agent);
  const pictures = content.readImages(images);
  await chat.startOver(cleanOptions(options, false, [], true));
  const item = hasMessage ? chat.park(text || `Task: ${agentsLib.shortName(task)}`, {
    description: text, images: content.saveImages(path.join(storage, 'images'), pictures),
  }) : undefined;
  const first = chat.log();
  chat.redraw();
  const waits = () => nowOf(chat).queue().some((one) => one.id === item?.id);
  // In the queue, or left behind in the conversation that the user has put away meanwhile.
  const isLeft = () => waits() || (nowOf(chat).log() !== first && Boolean(first.queue?.some((one) => one.id === item?.id)));
  return {
    chat,
    show: () => nowOf(chat).show(),
    /** Takes the message out, to be sent another way. False if the user has dealt with it. */
    async take() {
      if (!isLeft()) return false;
      if (waits()) await nowOf(chat).queued('remove', item.id);
      return true;
    },
    async send() {
      if (waits()) await nowOf(chat).queued('sendNow', item.id);
      else if (isLeft()) await nowOf(chat).send(item.text, { description: item.description, images: item.images });
    },
    /** Puts the message back into the box. Without a page to take it, it stays where it waits. */
    async giveBack() {
      const now = nowOf(chat);
      const page = pages.of(now).find((one) => one.isReady);
      if (!waits() || (!page && item.description)) return;
      await now.queued('remove', item.id);
      if (!item.description && !item.images.length) return;
      const sent = content.asSent(path.join(storage, 'images'), item.images);
      page?.post({ type: 'insert', key: now.key, text: item.description, ...(sent.length && { images: sent }) });
    },
  };
}

/** Shows the Connect page in the panel. It does not wait for the programs to be checked. */
async function openConnect() {
  await pages.openPanel();
  connect.open(true).catch((error) => dialogs.tell('error', error.message));
}

/** False only when what is known of the agent's program says that this model takes no pictures. */
function canSee(agent, model) {
  if (knowledge.about(agent)?.images === false) return false;
  const models = knowledge.about(agent)?.models || [];
  const chosen = models.find((one) => one.id === model);
  return chosen ? chosen.images !== false : !models.length || models.some((one) => one.images !== false);
}

/** The agents that can be picked, in their usual order. */
const available = () => connect.available();

/** How many questions wait, shown on the icon of the view. */
const setBadge = (count) => pages.setBadge(count);

/** To be called when a task's title has changed. */
const redrawTitles = () => pages?.redrawTitles();

/** To be called when the list of tasks may have changed. */
const redrawTasks = () => pages?.drawTasks().catch(() => {}); // The next change draws it again.

/** Shows changes in the panel. `view` comes from changes-view.js. */
const showChanges = (view) => pages.showChanges(view);

/** Opens up to four chats next to each other. */
async function openSideBySide(list) {
  const wanted = list.slice(0, MAX_SIDE_BY_SIDE).map(({ task, agent, isReview }) => getChat(task, agent, Boolean(isReview)));
  if (wanted.length) await pages.sideBySide(wanted);
}

/** Puts text into the message box of the chat shown last. Resolves with false if there is none. */
const insert = (text) => pages.insert(String(text));

/** Ends the task's programs and closes its tabs. */
async function endTask(folder) {
  const ended = chatsIn(folder);
  await Promise.all(ended.map((chat) => chat.end()));
  pages.forget(ended);
  runApp.forget(folder);
  for (const chat of ended) chats.delete(chat.key);
  pages.changed();
}

/** The folder of the task whose chat was shown most recently, if any. */
const currentFolder = () => pages?.current();

/** Begins a team of new tasks; see lib/team-chats.js. */
const startTeam = (about) => teams.start(about);
const teamRemoved = (folder) => teams.removed(folder);
const teamLabel = (folder) => teams.label(folder);
const sameTeam = (a, b) => teams.sameTeam(a, b);
const isTeamStep = (chat) => teams.isStep(chat);

/** How much of each subscription is used, as last heard. */
const limits = () => knowledge.limits();

/** Asks a running program of this agent, or starts a short one. Resolves when the answer is there. */
async function readLimits(agent, mayStart = true) {
  if (AGENTS[agent].usage) {
    if (mayStart) await knowledge.readByCommand(agent);
  } else if ([...chats.values()].some((chat) => chat.agent === agent && chat.refresh())) {
    knowledge.asked(agent);
    await knowledge.nextLimits(agent);
  } else if (mayStart) await knowledge.probe(agent);
}

/** The agents in use that tell how much of a plan is used. No other is started just to look. */
const plans = () => PLANS.filter((agent) => connect.available().includes(agent));

/** Reads the use of every connected plan now. */
const refreshLimits = () => Promise.all(plans().map((agent) => readLimits(agent)));

/**
 * Reads again what is older than `gap`, because the plans are also used outside Agent Board. Nothing is
 * started for it while the user works in another window.
 */
function freshenLimits(gap = [...pages.all()].some((page) => page.isReady) ? OPEN_GAP : HIDDEN_GAP) {
  if (isClosing) return;
  knowledge.expire();
  for (const agent of plans()) if (knowledge.isDue(agent, gap)) readLimits(agent, vscode.window.state.focused);
}

/** Ends every program at once: after a window reload none may still be working. */
const closeAll = () => {
  isClosing = true;
  clearInterval(clock);
  dialogs.cancelAll();
  pages?.dispose();
  workLog?.dispose();
  return Promise.all([checks.stopAll(), runApp.stopAll(), connect?.dispose(), knowledge?.close(), ...[...chats.values()].map((chat) => chat.close())]);
};

module.exports = {
  setUp, getChat, findChat, workingChat, laterCount, waiting, showChat, startChat, showStart, openSideBySide, insert,
  appChanged, card, changed, prepareChat, isClosing: () => isClosing,
  startTeam, teamRemoved, teamLabel, sameTeam, isTeamStep,
  endTask, closeAll, limits, refreshLimits, redrawTitles, redrawTasks, showChanges, openConnect, setBadge, available, canSee, plans,
};
