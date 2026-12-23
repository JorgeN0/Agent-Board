'use strict';

// The chats as the user sees them. A chat is a conversation (lib/conversation.js) that goes on by
// itself. A page only shows it: the page in the side bar shows the chat the user picked last, and
// any chat can also be opened in an editor tab. docs/chat-panel.md describes the messages.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const { openConversation } = require('./conversation');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const VIEW = 'agentBoard.chat';
const TAB = 'agentBoard.chatTab';
const PICKED = 'agentBoard.pickedChat';

const chats = new Map(); // key -> chat
const pages = new Set();
let media; // Where the page's files are.
let storage; // Where conversations are saved.
let memory; // Remembers which chat the side bar shows.
let onAction; // Runs a command of the board for a task.
let onChange; // Tells the board that a chat's state changed.
let sideBar; // The page in the side bar, once it has been opened.
let picked; // The chat the side bar shows.

function setUp(context, handlers) {
  media = vscode.Uri.joinPath(context.extensionUri, 'media');
  storage = path.join(context.globalStorageUri.fsPath, 'chats');
  memory = context.workspaceState;
  ({ onAction, onChange } = handlers);
  picked = restoreChat(memory.get(PICKED));
  return vscode.Disposable.from(
    vscode.window.registerWebviewViewProvider(VIEW, { resolveWebviewView }),
    vscode.window.registerWebviewPanelSerializer(TAB, { deserializeWebviewPanel }),
  );
}

// ---------------------------------------------------------------------------------------------
// Chats

const keyOf = (agent, folder, isReview) => JSON.stringify([folder, agent, isReview]);
const findChat = (agent, folder, isReview = false) => chats.get(keyOf(agent, folder, isReview));

/** The chat whose program works (not reviews) in this folder. */
const workingChat = (folder) =>
  [...chats.values()].find((chat) => chat.task.folder === folder && !chat.isReview && chat.isRunning());

/** How many chats wait for an answer. */
const waiting = () => [...chats.values()].filter((chat) => chat.status() === 'needs you').length;

function getChat(task, agent, isReview = false) {
  const key = keyOf(agent, task.folder, isReview);
  // The agent may have switched branches since the chat was opened.
  if (chats.has(key)) return Object.assign(chats.get(key), { task });
  const chat = { key, task, agent, isReview, isMoving: false };
  const showing = () => [...pages].filter((page) => page.chat === chat);
  Object.assign(chat, openConversation(chat, {
    storage,
    settings: tabs.launchSettings,
    mayStart: () => mayStart(chat),
    isShown: () => showing().some((page) => page.isVisible()),
    onEvent(event) {
      for (const page of showing()) page.post({ type: 'event', event });
      if (event.type === 'ask' && !showing().some((page) => page.isVisible())) tellUser(chat, event);
    },
    onStatus: () => onChange(chat),
  }), {
    show: () => show(chat),
    redraw: () => showing().forEach((page) => page.draw()),
    isReady: () => showing().some((page) => page.isReady),
  });
  chats.set(key, chat);
  return chat;
}

/** The one rule of Agent Board: never two agents working in one folder. */
function mayStart(chat) {
  const { task, agent, isReview } = chat;
  tabs.requireProgram(agent);
  if (chat.isMoving) throw new Error('This conversation is moving to a terminal.');
  if (!fs.existsSync(task.folder)) throw new Error('The folder of this task is gone.');
  const terminal = isReview ? tabs.findTab(agent, task.folder, true) : tabs.workingTab(task.folder);
  if (terminal) throw new Error('This task is open in a terminal tab. Close that tab first to go on here.');
  const other = !isReview && workingChat(task.folder);
  if (other && other !== chat) throw new Error(`${AGENTS[other.agent].label} is already working on this task.`);
}

async function tellUser(chat, ask) {
  const answer = await vscode.window.showInformationMessage(
    `${AGENTS[chat.agent].label} needs your answer in "${agentsLib.shortName(chat.task)}": ${ask.title}`, 'Show',
  );
  if (answer === 'Show') show(chat);
}

/** A chat that VS Code remembered. What it hands back can be anything. */
function restoreChat(about) {
  const { task, agent, isReview } = about || {};
  const isUsable = typeof task?.folder === 'string' && Object.hasOwn(AGENTS, agent) && fs.existsSync(task.folder);
  return isUsable ? getChat(task, agent, Boolean(isReview)) : undefined;
}

/** Shows the last conversation with this agent about this task, or an empty one. */
const showChat = (task, agent, isReview) => show(getChat(task, agent, isReview));

/** Begins a new conversation. It shows `text`; `prompt` is what the agent gets. */
async function startChat(task, agent, isReview, text, prompt) {
  tabs.requireProgram(agent);
  const chat = getChat(task, agent, isReview);
  chat.check(); // Before the last conversation is thrown away.
  await chat.startOver();
  chat.redraw();
  await show(chat);
  await send(chat, text, prompt);
}

/** The first message of a task goes with the rules for working in its folder. */
function send(chat, text, prompt) {
  // While the first turn runs there may be no id yet, but the rules have gone out.
  const isFirst = !chat.isReview && !chat.log().sessionId() && chat.status() === 'idle';
  const task = { ...chat.task, name: agentsLib.shortName(chat.task), description: text };
  // A new task may have no description, and an empty message would explain nothing.
  return chat.send(text || `Task: ${task.name}`, prompt || (isFirst ? agentsLib.taskPrompt(task) : text));
}

/** Ends every program at once: after a window reload none may still be working. */
const closeAll = () => Promise.all([...chats.values()].map((chat) => chat.close()));

// ---------------------------------------------------------------------------------------------
// Where a chat is shown

function show(chat) {
  const tab = tabOf(chat);
  if (tab) return tab.reveal();
  if (vscode.workspace.getConfiguration('agentBoard').get('openIn') === 'tab') return openTab(chat);
  picked = chat;
  memory.update(PICKED, { task: chat.task, agent: chat.agent, isReview: chat.isReview });
  sideBar?.show(chat);
  return vscode.commands.executeCommand(`${VIEW}.focus`);
}

function resolveWebviewView(view) {
  const page = createPage(view.webview, 'sideBar', () => view.visible);
  sideBar = page;
  page.reveal = () => view.show();
  page.onShow = (chat) => {
    view.title = chat ? `${AGENTS[chat.agent].label}${chat.isReview ? ' review' : ''} · ${agentsLib.shortName(chat.task)}` : 'Chat';
  };
  page.show(picked);
  view.onDidChangeVisibility(() => { if (!view.visible) page.isReady = false; });
  view.onDidDispose(() => {
    pages.delete(page);
    if (sideBar === page) sideBar = undefined;
  });
}

const tabOf = (chat) => [...pages].find((page) => page !== sideBar && page.chat === chat);

function openTab(chat) {
  const { agent, task, isReview } = chat;
  let column = tabs.columnFor(agent, task.folder);
  // VS Code lists a new tab a moment after it is made. Until then only this knows about it.
  const hasOtherTab = [...pages].some((page) => page !== sideBar && page.chat.agent !== agent);
  if (column === vscode.ViewColumn.Active && hasOtherTab) column = vscode.ViewColumn.Beside;
  const panel = vscode.window.createWebviewPanel(
    TAB, agentsLib.tabName(agent, task.folder, isReview), column, { enableScripts: true },
  );
  connectTab(panel, chat);
}

/** After a window reload VS Code brings the tab back with what its page had stored. */
async function deserializeWebviewPanel(panel, state) {
  const chat = restoreChat(state?.chat);
  if (chat) connectTab(panel, chat);
  else panel.dispose();
}

function connectTab(panel, chat) {
  panel.iconPath = vscode.Uri.joinPath(media, 'chat.svg');
  const page = createPage(panel.webview, 'tab', () => panel.visible);
  page.reveal = () => panel.reveal();
  page.show(chat);
  panel.onDidChangeViewState(() => { if (!panel.visible) page.isReady = false; });
  panel.onDidDispose(() => pages.delete(page));
}

/** Connects a page with the chat it shows. `place` is `sideBar` or `tab`. */
function createPage(webview, place, isVisible) {
  const page = {
    chat: undefined,
    isVisible,
    // VS Code throws a page away while it is hidden. It says `ready` again when it is back.
    isReady: false,
    post(message) { if (page.isReady) webview.postMessage(message); },
    show(chat) {
      page.chat = chat;
      page.onShow?.(chat);
      page.draw();
    },
    draw() { page.post(describe(page.chat, place)); },
  };
  webview.options = { enableScripts: true, localResourceRoots: [media] };
  webview.onDidReceiveMessage((message) => receive(page, message));
  webview.html = pageHtml(webview);
  pages.add(page);
  return page;
}

/** Everything a page needs to draw a chat from the start. Without a chat it explains what to do. */
function describe(chat, place) {
  if (!chat) return { type: 'init', place, key: '', events: [] };
  const { key, task, agent, isReview } = chat;
  const about = { name: agentsLib.shortName(task), branch: task.branch, agent, agentLabel: AGENTS[agent].label, isReview };
  return { type: 'init', place, key, task: about, chat: { task, agent, isReview }, events: chat.log().events() };
}

// ---------------------------------------------------------------------------------------------
// What the user does in a page

const fromPage = {
  send: (chat, { text }) => { if (typeof text === 'string' && text.trim()) return send(chat, text); },
  stop: (chat) => chat.stop(),
  answer: (chat, { id, choice }) => chat.answer(id, choice),
  pickFile,
  openFile: ({ task }, { path: file }) => vscode.window.showTextDocument(vscode.Uri.file(path.resolve(task.folder, String(file)))),
  openLink(chat, { url }) {
    const link = vscode.Uri.parse(String(url), true);
    if (['http', 'https'].includes(link.scheme)) return vscode.env.openExternal(link);
  },
  action: (chat, { name }) => (Object.hasOwn(actions, name) ? actions[name](chat) : onAction(name, chat.task)),
};

const actions = {
  openInTab: (chat) => (tabOf(chat) ? tabOf(chat).reveal() : openTab(chat)),
  openInTerminal: moveToTerminal,
  newChat,
  workChat: ({ task, agent }) => showChat(task, agentsLib.otherAgent(agent)),
};

async function receive(page, message) {
  if (message?.type === 'ready') {
    page.isReady = true;
    page.draw();
    return;
  }
  try {
    if (!page.chat) {
      if (message?.type === 'action' && message.name === 'newTask') await onAction('newTask');
      return;
    }
    // A click or text meant for the chat that was shown a moment ago must not reach this one.
    if (message?.key !== page.chat.key || !Object.hasOwn(fromPage, message.type)) return;
    await fromPage[message.type](page.chat, message, page);
  } catch (error) {
    if (message.type === 'send') page.post({ type: 'notSent', key: message.key, text: message.text });
    vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
  }
}

async function pickFile({ task: { folder } }, message, page) {
  const files = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(folder), '**/*'), '**/node_modules/**', 5000);
  const names = files.map((uri) => path.relative(folder, uri.fsPath)).sort();
  const name = await vscode.window.showQuickPick(names, { title: 'Mention a file' });
  if (name) page.post({ type: 'insert', key: message.key, text: `@${name} ` });
}

const confirm = async (question, detail, yes) =>
  await vscode.window.showWarningMessage(question, { modal: true, detail }, yes) === yes;

async function newChat(chat) {
  if (chat.isReview) return onAction('handOver', chat.task);
  const { label } = AGENTS[chat.agent];
  const detail = `${chat.status() === 'idle' ? '' : `${label} stops working. `}The files stay as they are, but this conversation is no longer shown.`;
  if (!await confirm(`Start a new conversation with ${label}?`, detail, 'New Conversation')) return;
  await chat.startOver();
  chat.redraw();
}

async function moveToTerminal(chat) {
  const { task, agent, isReview } = chat;
  const id = chat.log().sessionId();
  if (!id) throw new Error('There is no conversation to move yet. Send a message first.');
  chat.check();
  if (chat.status() !== 'idle') {
    const detail = 'It stops now, and the conversation continues in a terminal.';
    if (!await confirm(`${AGENTS[agent].label} is still working.`, detail, 'Stop and Move')) return;
    if (chat.isMoving) return;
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

function pageHtml(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const address = (file) => webview.asWebviewUri(vscode.Uri.joinPath(media, file));
  const body = fs.readFileSync(vscode.Uri.joinPath(media, 'chat-body.html').fsPath, 'utf8');
  const scripts = ['markdown.js', 'transcript.js', 'chat.js']
    .map((file) => `<script nonce="${nonce}" src="${address(file)}"></script>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${address('chat.css')}">
</head>
<body>
${body}
${scripts}
</body>
</html>`;
}

module.exports = { setUp, getChat, findChat, workingChat, waiting, showChat, startChat, closeAll };
