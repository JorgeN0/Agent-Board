'use strict';

// The pages that show chats: the one in the side bar and the tabs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const vscode = require('vscode');
const agentsLib = require('./agents');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const VIEW = 'agentBoard.chat';
const TAB = 'agentBoard.chatTab';
const PICKED = 'agentBoard.pickedChat';
const MAX_COLUMN = 9; // VS Code has no more editor groups with a number.
// A tab of ours: merging the group it is in loses the user nothing.
const isChatTab = (tab) => String(tab.input?.viewType).includes(TAB);
// The editor areas for chats side by side: in a row, or two by two.
const row = (size) => Array.from({ length: size }, () => ({}));
const grid = (count) => (count < 4
  ? { orientation: 0, groups: row(count) }
  : { orientation: 0, groups: [{ groups: row(2) }, { groups: row(2) }] });

/**
 * @param {{media: object, memory: object, describe: (chat: object|undefined, place: string) => object,
 *   restore: (about: object) => object|undefined, receive: (page: object, message: any) => any,
 *   titleOf: (task: object) => string}} host
 */
function createPages({ media, memory, describe, restore, receive, titleOf }) {
  const pages = new Set();
  let sideBar; // The page in the side bar, once it has been opened.
  let focusStart = false; // The start page is to get the cursor as soon as it is there.
  let picked = restore(memory.get(PICKED)); // The chat the side bar shows.
  let last = picked; // The chat that was shown most recently, anywhere.

  const of = (chat) => [...pages].filter((page) => page.chat === chat);
  const tabOf = (chat) => of(chat).find((page) => page !== sideBar);
  const label = ({ agent, isReview }) => `${AGENTS[agent].label}${isReview ? ' review' : ''}`;
  const tabTitle = (chat) => `${label(chat)}: ${titleOf(chat.task)}`;

  function pick(chat) {
    picked = chat;
    memory.update(PICKED, chat && { task: chat.task, agent: chat.agent, isReview: chat.isReview });
    sideBar?.show(chat);
    return vscode.commands.executeCommand(`${VIEW}.focus`);
  }

  function show(chat) {
    last = chat;
    const tab = tabOf(chat);
    if (tab) return tab.reveal();
    if (vscode.workspace.getConfiguration('agentBoard').get('openIn') === 'tab') return openTab(chat);
    return pick(chat);
  }

  function resolveWebviewView(view) {
    const page = createPage(view.webview, 'sideBar', () => view.visible);
    sideBar = page;
    page.reveal = () => view.show();
    page.onShow = (chat) => {
      view.title = chat ? `${label(chat)} · ${titleOf(chat.task)}` : 'Chat';
    };
    page.show(picked);
    view.onDidChangeVisibility(() => { if (!view.visible) page.isReady = false; });
    view.onDidDispose(() => {
      pages.delete(page);
      if (sideBar === page) sideBar = undefined;
    });
  }

  function openTab(chat, at) {
    const { agent, task } = chat;
    const others = [...pages].filter((page) => page !== sideBar && page.chat.agent !== agent).map((page) => page.chat);
    let column = at ?? tabs.columnFor(agent, task.folder, others.filter((o) => o.task.folder === task.folder).map(tabTitle));
    // VS Code lists a new tab a moment after it is made. Until then only this knows about it.
    if (column === vscode.ViewColumn.Active && others.length) column = vscode.ViewColumn.Beside;
    const panel = vscode.window.createWebviewPanel(
      TAB, tabTitle(chat), column, { enableScripts: true },
    );
    connectTab(panel, chat);
  }

  /** After a window reload VS Code brings the tab back with what its page had stored. */
  async function deserializeWebviewPanel(panel, state) {
    const chat = restore(state?.chat);
    if (chat) connectTab(panel, chat);
    else panel.dispose();
  }

  function connectTab(panel, chat) {
    panel.iconPath = vscode.Uri.joinPath(media, 'chat.svg');
    const page = createPage(panel.webview, 'tab', () => panel.visible);
    page.reveal = (column) => panel.reveal(column);
    page.close = () => panel.dispose();
    page.onShow = () => { panel.title = tabTitle(chat); };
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
      draw() {
        if (!page.isReady) return;
        const { chat } = page;
        page.name = chat && titleOf(chat.task);
        page.post(describe(chat, place));
        if (!chat) {
          if (focusStart) page.post({ type: 'insert', key: '', text: '' }); // The page focuses the box.
          focusStart = false;
          return;
        }
        for (const text of chat.inserts.splice(0)) page.post({ type: 'insert', key: chat.key, text });
        if (isVisible()) chat.markRead();
      },
    };
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.onDidReceiveMessage((message) => receive(page, message));
    webview.html = pageHtml(webview);
    pages.add(page);
    return page;
  }

  function pageHtml(webview) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const address = (file) => webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    const body = fs.readFileSync(vscode.Uri.joinPath(media, 'chat-body.html').fsPath, 'utf8');
    const scripts = JSON.parse(fs.readFileSync(vscode.Uri.joinPath(media, 'scripts.json').fsPath, 'utf8'));
    const tags = scripts.map((file) => `<script nonce="${nonce}" src="${address(file)}"></script>`).join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${address('chat.css')}">
</head>
<body>
${body}
${tags}
</body>
</html>`;
  }

  return {
    show,
    openTab,
    tabOf,
    of,
    all: () => [...pages],
    /** The page without a chat, where a new task begins. */
    async showStart() {
      focusStart = true;
      await pick(undefined);
    },
    openOwnTab(chat) {
      last = chat;
      return tabOf(chat) ? tabOf(chat).reveal() : openTab(chat);
    },
    /** A title changed: the pages that show it are drawn again. */
    redrawTitles() {
      for (const page of pages) {
        if (!page.chat || page.name === titleOf(page.chat.task)) continue;
        page.onShow?.(page.chat);
        page.draw();
      }
    },
    async sideBySide(chats) {
      // Groups with files of the user's stay as they are: a new layout could merge them.
      const taken = vscode.window.tabGroups.all
        .filter((group) => group.tabs.some((tab) => !isChatTab(tab)))
        .map((group) => group.viewColumn);
      const after = Math.max(0, ...taken);
      if (!after) await vscode.commands.executeCommand('vscode.setEditorLayout', grid(chats.length));
      chats.forEach((chat, index) => {
        const column = Math.min(MAX_COLUMN, after + index + 1);
        const tab = tabOf(chat);
        if (tab) tab.reveal(column);
        else openTab(chat, column);
        last = chat;
      });
    },
    async insert(text) {
      const chat = last;
      if (!chat) return false;
      await show(chat);
      const page = tabOf(chat) || of(chat)[0];
      if (page?.isReady) page.post({ type: 'insert', key: chat.key, text });
      else chat.inserts.push(text); // Handed over once the page is there.
      return true;
    },
    used(chat) { last = chat; },
    /** Closes what shows these chats. */
    forget(chats) {
      for (const page of [...pages]) if (page !== sideBar && chats.includes(page.chat)) page.close();
      if (chats.includes(picked)) {
        picked = undefined;
        memory.update(PICKED, undefined);
        sideBar?.show(undefined);
      }
      if (chats.includes(last)) last = picked;
    },
    register: () => vscode.Disposable.from(
      vscode.window.registerWebviewViewProvider(VIEW, { resolveWebviewView }),
      vscode.window.registerWebviewPanelSerializer(TAB, { deserializeWebviewPanel }),
    ),
  };
}

module.exports = { createPages };
