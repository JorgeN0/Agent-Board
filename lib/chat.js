'use strict';

// The chats as the user sees them. A chat is a conversation (lib/conversation.js) that goes on by
// itself. A page only shows it (lib/chat-pages.js): the page in the side bar shows the chat the user
// picked last, and any chat can also be opened in an editor tab. lib/chat-actions.js does what the
// user asks for in a page. docs/chat-panel.md describes the messages.

const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const { createActions, cleanOptions } = require('./chat-actions');
const { createKnowledge } = require('./chat-agents');
const { createConnect } = require('./connect');
const content = require('./chat-content');
const dialogs = require('./dialogs');
const folderLock = require('./folder-lock');
const { createPages } = require('./chat-pages');
const { openConversation } = require('./conversation');
const ollama = require('./ollama');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const DEFAULTS = 'agentBoard.defaults';
const MAX_SIDE_BY_SIDE = 4;
// The agents whose program says how much of a plan is used.
const PLANS = Object.keys(AGENTS).filter((id) => AGENTS[id].kind !== 'acp' && !AGENTS[id].isLocal);

const chats = new Map(); // key -> chat
let storage; // Where conversations are saved.
let global; // What is remembered for every window.
let onAction; // Runs a command of the board for a task.
let onChange; // Tells the board that a chat's state changed.
let onLimits;
let titleOf; // The name of a task, as the list shows it.
let listTasks; // The list for the page in the side bar.
let runOnTask; // Runs a command of the list for that page.
let onShown; // The view in the side bar was made or is visible again.
let pages;
let knowledge;
let connect; // The Connect page, and which agents can be picked.

function setUp(context, handlers) {
  storage = path.join(context.globalStorageUri.fsPath, 'chats');
  global = context.globalState;
  ({ onAction, onChange, onLimits, titleOf = agentsLib.shortName, listTasks, runOnTask, onShown = () => {} } = handlers);
  knowledge = createKnowledge({
    memory: global,
    folder: context.globalStorageUri.fsPath,
    settings: tabs.launchSettings,
    onLearn(agent, event) {
      for (const page of pages.all()) {
        // Every page shows both subscriptions; what a program offers matters only where it can be picked.
        if (event.type === 'limits' || !page.chat || page.chat.agent === agent) page.post({ type: 'event', event });
      }
      if (event.type === 'limits') onLimits?.();
    },
  });
  const actions = createActions({
    storage, getChat, openSideBySide,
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
    remember(agent, { model, effort }) {
      if (model === undefined && effort === undefined) return;
      const all = global.get(DEFAULTS) || {};
      global.update(DEFAULTS, { ...all, [agent]: { ...all[agent], ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) } });
    },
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
      for (const page of pages.all()) if (!page.chat) page.draw();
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
    onConnect: (message) => connect.receive(message),
    restore: restoreChat,
    async receive(page, message) {
      if (message?.type !== 'ready') return actions.receive(page, message);
      page.isReady = true;
      page.draw();
      learnAbout(page.chat ? [page.chat.agent] : connect.available());
    },
  });
  return pages.register();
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
  const conversation = openConversation(chat, {
    storage,
    settings: tabs.launchSettings,
    mayStart: () => mayStart(chat),
    isShown,
    onEvent(event) {
      post(withImages([event])[0]);
      if (event.type === 'ask' && !isShown()) tellUser(chat, event);
      if (event.type === 'end' && event.signIn) {
        dialogs.tell('warning', `${AGENTS[agent].label} is not signed in.`, { label: 'Connect', run: openConnect });
      }
    },
    onStatus: () => onChange(chat),
    onLearn: (event) => knowledge.learn(agent, event),
    onQueue: () => post(queueEvent(chat)),
    wantsLimits: () => knowledge.mayAsk(agent),
    defaults: () => ({ model: null, effort: null, ...global.get(DEFAULTS)?.[agent] }),
    firstPrompt(description) {
      // A new task may have no description, and an empty message would explain nothing.
      return agentsLib.taskPrompt({ ...chat.task, name: agentsLib.shortName(chat.task), description });
    },
  });
  Object.assign(chat, conversation, {
    show: () => pages.show(chat),
    redraw: () => showing().forEach((page) => page.draw()),
    isReady: () => showing().some((page) => page.isReady),
  });
  chats.set(key, chat);
  return chat;
}

/** The one rule of Agent Board: never two agents working in one folder. */
function mayStart(chat) {
  const { task, agent, isReview } = chat;
  // A branch made by hand, or an older chat, can name an agent that the user has not said yes to.
  if (!connect.available().includes(agent)) {
    throw new Error(`${AGENTS[agent].label} is not turned on in Agent Board. You can do that under Connect AI Models.`);
  }
  tabs.requireProgram(agent);
  if (chat.isMoving) throw new Error('This conversation is moving to a terminal.');
  if (!fs.existsSync(task.folder)) throw new Error('The folder of this task is gone.');
  if (folderLock.isReserved(task.folder)) throw new Error('The files of this task are being changed right now. Try again in a moment.');
  const others = chatsIn(task.folder);
  const terminal = isReview ? tabs.findTab(agent, task.folder, true) : tabs.workingTab(task.folder);
  if (terminal) throw new Error('This task is open in a terminal tab. Close that tab first to go on here.');
  const other = !isReview && others.find((o) => o !== chat && !o.isReview && (o.isRunning() || o.isEnding()));
  if (other) throw new Error(`${AGENTS[other.agent].label} is already working on this task.`);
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

const withImages = (events) => content.withSources(path.join(storage, 'images'), events);

const queueEvent = (chat) => ({
  type: 'queue',
  items: chat.queue().map(({ id, text, images = [] }) => withImages([{ id, text, images }])[0]),
});

/** Everything a page needs to draw a chat from the start. Without a chat it is the start page. */
function describe(chat, place) {
  const agents = connect.available().map((id) => ({ id, label: AGENTS[id].label, ...(AGENTS[id].isLocal && { isLocal: true }) }));
  const shared = { limits: knowledge.limits(), agents };
  if (!chat) {
    const about = Object.fromEntries(agents.map(({ id }) => [id, knowledge.about(id)]));
    return { type: 'init', place, key: '', events: [], about, options: null, ...shared };
  }
  const { key, task, agent, isReview } = chat;
  const { label, hasTerminal, kind } = AGENTS[agent];
  const named = {
    name: titleOf(task), branch: task.branch, agent, agentLabel: label, isReview,
    canTerminal: Boolean(hasTerminal), canCopy: kind !== 'acp',
  };
  const events = withImages(chat.log().events());
  if (chat.queue().length) events.push(queueEvent(chat));
  return {
    type: 'init', place, key, task: named, chat: { task, agent, isReview }, events,
    about: knowledge.about(agent), options: chat.options(), ...shared,
  };
}

// ---------------------------------------------------------------------------------------------
// What the board asks for

/** Shows the last conversation with this agent about this task, or an empty one. */
const showChat = (task, agent, isReview) => pages.show(getChat(task, agent, isReview));

/** Begins a new conversation. It shows `text`; `prompt`, if given, is what the agent gets. */
async function startChat(task, agent, isReview, { text = '', prompt, options, images } = {}) {
  tabs.requireProgram(agent);
  const pictures = content.readImages(images);
  const wanted = cleanOptions(options, isReview);
  agentsLib.checkOptions(agent, wanted);
  const chat = getChat(task, agent, isReview);
  chat.check(); // Before the last conversation is put away.
  await chat.startOver(wanted);
  chat.redraw();
  await chat.show();
  await chat.send(text || `Task: ${agentsLib.shortName(task)}`, {
    prompt, description: text, images: content.saveImages(path.join(storage, 'images'), pictures),
  });
}

const showStart = () => pages.showStart();

/** Shows the Connect page in the panel. It does not wait for the programs to be checked. */
async function openConnect() {
  await pages.openPanel();
  connect.open(true).catch((error) => dialogs.tell('error', error.message));
}

/** False only when what is known of the agent's program says that this model takes no pictures. */
function canSee(agent, model) {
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
  for (const chat of ended) chats.delete(chat.key);
}

/** How much of each subscription is used, as last heard. */
const limits = () => knowledge.limits();

/** Asks running programs again, and starts a short one for an agent that has none. */
async function refreshLimits() {
  await Promise.all(PLANS.map((agent) => {
    const asked = [...chats.values()].some((chat) => chat.agent === agent && chat.refresh());
    return asked ? undefined : knowledge.probe(agent);
  }));
}

/** Ends every program at once: after a window reload none may still be working. */
const closeAll = () => {
  dialogs.cancelAll();
  return Promise.all([connect?.dispose(), knowledge?.close(), ...[...chats.values()].map((chat) => chat.close())]);
};

module.exports = {
  setUp, getChat, findChat, workingChat, waiting, showChat, startChat, showStart, openSideBySide, insert,
  endTask, closeAll, limits, refreshLimits, redrawTitles, redrawTasks, showChanges, openConnect, setBadge, available, canSee, PLANS,
};
