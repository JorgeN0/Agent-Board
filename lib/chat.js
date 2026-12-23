'use strict';

// The chat panels. Each is an editor tab with a page in it, connected to an agent's program.
// docs/chat-panel.md describes the messages.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const { createLog, saveLog, loadLog } = require('./chat-log');
const { startClaudeSession } = require('./claude-session');
const { startCodexSession } = require('./codex-session');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const VIEW_TYPE = 'agentBoard.chat';
const SAVE_DELAY = 1000;
const startSession = { claude: startClaudeSession, astra: startCodexSession };

const chats = new Set();
let media; // Where the page's files are.
let storage; // Where conversations are saved.
let onAction; // Runs a command of the board for a task.
let onChange; // Tells the board that a chat's state changed.

function setUp(context, handlers) {
  media = vscode.Uri.joinPath(context.extensionUri, 'media');
  storage = path.join(context.globalStorageUri.fsPath, 'chats');
  ({ onAction, onChange } = handlers);
  return vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, { deserializeWebviewPanel: restore });
}

const findChat = (agent, folder, isReview = false) =>
  [...chats].find((chat) => chat.agent === agent && chat.folder === folder && chat.isReview === isReview);

/**
 * The chat of the agent that works (not reviews) in this folder. It counts as long as its tab is open,
 * also when its program has ended, because the next message starts that again.
 */
const workingChat = (folder) => [...chats].find((chat) => chat.folder === folder && !chat.isReview);

const canContinue = (agent, folder) => loadLog(storage, { agent, folder, isReview: false }) !== null;

/** Opens a new conversation that begins with `prompt`. */
function startChat(task, agent, prompt, isReview = false) {
  tabs.requireProgram(agent);
  openChat({ task, agent, isReview }).send(prompt);
}

/** Opens the last conversation again. The program only starts when the user sends something. */
function continueChat(task, agent) {
  const log = loadLog(storage, { agent, folder: task.folder, isReview: false });
  log.settle();
  openChat({ task, agent, isReview: false, log });
}

/** After a window reload VS Code brings the tab back, but the program behind it has ended. */
async function restore(panel, state) {
  const { task, agent, isReview } = state?.chat || {};
  const log = task && AGENTS[agent] && loadLog(storage, { agent, folder: task.folder, isReview });
  // A tab in the background only comes back when it is shown. The task may be open elsewhere by then.
  const isTaken = log && (isReview ? findChat(agent, task.folder, true) : workingChat(task.folder) || tabs.workingTab(task.folder));
  if (!log || isTaken) return panel.dispose();
  const wasBusy = log.isBusy();
  log.settle();
  if (wasBusy) {
    const text = `${AGENTS[agent].label} was stopped because the window was reloaded. Send a message to continue.`;
    log.add({ type: 'notice', level: 'warning', text });
  }
  openChat({ task, agent, isReview, log, panel });
}

function createPanel(task, agent, isReview) {
  return vscode.window.createWebviewPanel(
    VIEW_TYPE, agentsLib.tabName(agent, task.folder, isReview), tabs.columnFor(agent, task.folder), { enableScripts: true },
  );
}

function openChat({ task, agent, isReview, log = createLog(), panel = createPanel(task, agent, isReview) }) {
  const { folder } = task;
  const { label } = AGENTS[agent];
  let session;
  let pageIsReady = false;
  let isLeaving = false; // The conversation is moving to a terminal.
  let saveTimer;

  const post = (message) => { if (pageIsReady) panel.webview.postMessage(message); };
  const save = () => {
    clearTimeout(saveTimer);
    saveLog(storage, { agent, folder, isReview }, log);
  };

  function status() {
    if (log.openAsks().length) return 'needs you';
    return log.isBusy() ? 'working' : 'idle';
  }

  function showStatus() {
    const icon = status() === 'needs you' ? 'chat-attention.svg' : 'chat.svg';
    panel.iconPath = vscode.Uri.joinPath(media, icon);
    onChange();
  }

  function handle(event) {
    const before = status();
    log.add(event);
    post({ type: 'event', event });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, SAVE_DELAY);
    if (event.type === 'end') session = undefined;
    if (event.type === 'ask' && !panel.visible) tellUser(event);
    if (status() !== before) showStatus();
  }

  async function tellUser(ask) {
    const show = 'Show';
    const answer = await vscode.window.showInformationMessage(`${label} needs your answer: ${ask.title}`, show);
    if (answer === show && chats.has(chat)) panel.reveal();
  }

  function start() {
    tabs.requireProgram(agent);
    const resume = log.sessionId();
    const launch = agentsLib.buildChatLaunch(agent, { isReview, resume }, tabs.launchSettings());
    session = startSession[agent]({ ...launch, cwd: folder, isReview, resume, onEvent: handle });
  }

  function send(text) {
    if (isLeaving) return;
    if (!session) start();
    handle({ type: 'user', text });
    session?.send(text);
  }

  async function moveToTerminal() {
    const id = log.sessionId();
    if (!id) throw new Error('There is no conversation to move yet. Send a message first.');
    tabs.requireProgram(agent);
    if (status() !== 'idle') {
      const go = 'Stop and Move';
      const answer = await vscode.window.showWarningMessage(
        `${label} is still working.`, { modal: true, detail: 'It stops now, and the conversation continues in a terminal.' }, go,
      );
      if (answer !== go) return;
    }
    if (isLeaving) return;
    isLeaving = true;
    // Two programs in one conversation would lose messages, so this one has to end first.
    await session?.dispose(true);
    log.settle();
    log.add({ type: 'notice', level: 'info', text: 'This conversation went on in a terminal. What was said there is not shown here.' });
    panel.dispose();
    tabs.resumeInTerminal(task, agent, id, isReview);
  }

  async function pickFile() {
    const files = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(folder), '**/*'), '**/node_modules/**', 5000);
    const names = files.map((uri) => path.relative(folder, uri.fsPath)).sort();
    const name = await vscode.window.showQuickPick(names, { title: 'Mention a file' });
    if (name) post({ type: 'insert', text: `@${name} ` });
  }

  const fromPage = {
    ready() {
      pageIsReady = true;
      const about = { name: agentsLib.shortName(task), branch: task.branch, agent, agentLabel: label, isReview };
      post({ type: 'init', task: about, chat: { task, agent, isReview }, events: log.events() });
    },
    send: ({ text }) => { if (typeof text === 'string' && text.trim()) send(text); },
    stop: () => session?.stop(),
    answer: ({ id, choice }) => {
      const ask = log.openAsks().find((a) => a.id === id);
      if (ask?.choices.some((c) => c.id === choice)) session?.answer(id, choice);
    },
    pickFile,
    openFile: ({ path: file }) => vscode.window.showTextDocument(vscode.Uri.file(path.resolve(folder, String(file)))),
    openLink: ({ url }) => {
      const link = vscode.Uri.parse(String(url), true);
      if (['http', 'https'].includes(link.scheme)) return vscode.env.openExternal(link);
    },
    action: ({ name }) => (name === 'openInTerminal' ? moveToTerminal() : onAction(name, task)),
  };

  async function receive(message) {
    if (!Object.hasOwn(fromPage, message?.type)) return;
    try {
      await fromPage[message.type](message);
    } catch (error) {
      vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
    }
  }

  const chat = {
    agent, folder, isReview, status, send, log,
    show: () => panel.reveal(),
    end: () => { save(); return session?.dispose(true); },
    isReady: () => pageIsReady,
    answer: (id, choice) => receive({ type: 'answer', id, choice }),
  };

  chats.add(chat);
  panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
  panel.webview.onDidReceiveMessage(receive);
  // VS Code throws the page away while it is hidden. It says `ready` again when it is back.
  panel.onDidChangeViewState(() => { if (!panel.visible) pageIsReady = false; });
  panel.onDidDispose(() => {
    chats.delete(chat);
    const wasIdle = status() === 'idle';
    if (!wasIdle) {
      vscode.window.showInformationMessage(`${label} was stopped because its tab was closed. Open the task to continue.`);
    }
    session?.dispose(!wasIdle);
    save();
    onChange();
  });
  panel.webview.html = pageHtml(panel.webview);
  showStatus();
  return chat;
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

/** Ends every program at once: after a window reload none may still be working. */
const closeAll = () => Promise.all([...chats].map((chat) => chat.end()));

module.exports = { setUp, findChat, workingChat, canContinue, startChat, continueChat, closeAll };
