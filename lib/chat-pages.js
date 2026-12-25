'use strict';

// The pages that show chats: the one in the side bar and the tabs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const vscode = require('vscode');
const agentsLib = require('./agents');
const changesView = require('./changes-view');
const dialogs = require('./dialogs');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const VIEW = 'agentBoard.chat';
const TAB = 'agentBoard.chatTab';
const PICKED = 'agentBoard.pickedChat';
const MAX_COLUMN = 9; // VS Code has no more editor groups with a number.
const NEWS_GAP = 1000; // Between two messages about what the agents do.
// A tab of ours: merging the group it is in loses the user nothing.
const isChatTab = (tab) => String(tab.input?.viewType).includes(TAB);
// The editor areas for chats side by side: in a row, or two by two.
const row = (size) => Array.from({ length: size }, () => ({}));
const grid = (count) => (count < 4
  ? { orientation: 0, groups: row(count) }
  : { orientation: 0, groups: [{ groups: row(2) }, { groups: row(2) }] });

/** Runs `run` at once, or `gap` after the last time: calls in between become one, and none is lost. */
function throttle(run, gap) {
  let timer;
  let last = 0;
  let isDisposed = false;
  const call = () => {
    if (timer || isDisposed) return;
    timer = setTimeout(() => {
      timer = undefined;
      last = Date.now();
      run();
    }, Math.max(0, last + gap - Date.now()));
    timer.unref?.();
  };
  call.dispose = () => {
    isDisposed = true;
    clearTimeout(timer);
  };
  return call;
}

/**
 * @param {{media: object, memory: object, describe: (chat: object|undefined, place: string) => object,
 *   restore: (about: object) => object|undefined, receive: (page: object, message: any) => any,
 *   titleOf: (task: object) => string, listTasks: () => Promise<object>,
 *   runOnTask: (name: string, id?: string) => any, onShown: () => void,
 *   onConnect: (message: object) => any, onNote: (page: object, message: object, view?: object) => any,
 *   notesOf: (task: object) => object, liveOf: (folder: string, agent: string) => object,
 *   work: (isAll: boolean) => object|undefined}} host
 */
function createPages({ media, memory, describe, restore, receive, titleOf, listTasks, runOnTask, onShown, onConnect, onNote, notesOf, liveOf, work }) {
  const pages = new Set();
  let sideBar; // The page in the side bar, once it has been opened.
  let focusStart = false; // The start page is to get the cursor as soon as it is there.
  let picked = restore(memory.get(PICKED)); // The chat the side bar shows.
  let last = picked; // The chat that was shown most recently, anywhere.
  let changes; // The changes that cover the conversation in the side bar.
  let drawn = 0; // How often the list was asked for.
  let sideBarView; // The view that page is in.
  let badge; // Kept, because the view may be made after it was set.
  let held; // The Connect page was asked for before the page in the side bar was there.
  const listed = new Map(); // From a task of the list to its agent and what was last sent of it.
  let owesWork = false; // The page is new: it gets all the work after the list.
  const tellSoon = throttle(tellNews, NEWS_GAP);

  const of = (chat) => [...pages].filter((page) => page.chat === chat);
  const tabOf = (chat) => of(chat).find((page) => page !== sideBar);
  const label = ({ agent, isReview }) => `${AGENTS[agent].label}${isReview ? ' review' : ''}`;
  const tabTitle = (chat) => `${label(chat)}: ${titleOf(chat.task)}`;

  const reveal = () => vscode.commands.executeCommand(`${VIEW}.focus`);
  const inSideBar = (message) => {
    if (!sideBar?.isReady) return false;
    sideBar.post(message);
    return true;
  };
  /** A change of the Connect page is only of use to a page that is there; a call to show it waits. */
  function toSideBar(message) {
    if (inSideBar(message)) held = undefined;
    else if (message.open || held) held = { ...message, open: true };
  }
  dialogs.connect({ post: inSideBar, reveal, isVisible: () => Boolean(sideBar?.isReady && sideBar.isVisible()) });

  const changesMessage = (view) => ({ ...changesView.messageFor(view), ...(view.task && { notes: notesOf(view.task) }) });

  /** The list of tasks, as the page in the side bar shows it. */
  async function drawTasks() {
    if (!sideBar?.isReady) return;
    const mine = ++drawn;
    const { groups, message } = await listTasks();
    if (mine !== drawn) return; // A newer one is on its way.
    const mark = (task) => (task.id === picked?.task.folder ? { ...task, current: true } : task);
    if (!inSideBar({ type: 'tasks', groups: groups.map((group) => ({ ...group, tasks: group.tasks.map(mark) })), message })) return;
    listed.clear();
    for (const task of groups.flatMap((group) => group.tasks)) listed.set(task.id, { agent: task.agent, sent: JSON.stringify(task.live) });
    if (!owesWork) return;
    owesWork = false;
    inSideBar(work(true));
  }

  /** Something that the list or the graph shows may have changed. Cheap: it is called for every event. */
  function changed() {
    if (sideBar?.isReady) tellSoon();
  }

  function tellNews() {
    if (!sideBar?.isReady) return;
    const tasks = [];
    for (const [id, task] of listed) {
      const live = liveOf(id, task.agent);
      const text = JSON.stringify(live);
      if (text === task.sent) continue;
      task.sent = text;
      tasks.push({ id, live });
    }
    if (tasks.length) inSideBar({ type: 'live', tasks });
    const message = !owesWork && work(false);
    if (message) inSideBar(message);
  }

  // What the page in the side bar says that is not about its chat.
  const ownMessages = {
    dialog: dialogs.answer,
    toast: dialogs.pressed,
    board: ({ name, id }) => runOnTask(name, id),
    connect: (message) => onConnect(message),
    note: (message) => onNote(sideBar, message, changes),
    async fileDiff({ id, path, head }) {
      const view = changes;
      const list = head === true ? view?.head : view;
      if (view?.id !== id || !list) return;
      let mark;
      const found = await changesView.diffFor(list, path,
        view.seen && ((hash) => { mark = { reviewable: true, reviewed: view.seen(path, head === true, hash) }; }));
      if (found) inSideBar({ type: 'fileDiff', id, path, ...(head === true && { head }), ...found, ...mark });
    },
    async reviewed({ id, path, head, on }) {
      if (changes?.id !== id || !changes.review) return;
      const other = await changes.review(path, head === true, on === true);
      if (other !== undefined) inSideBar({ type: 'reviewed', id, path, head: head !== true, on: other });
    },
    async commit({ id }) {
      const view = changes;
      if (view?.id !== id || !view.commit) return;
      const next = await view.commit();
      if (next && changes === view) await showChanges(next); // Not if the user has left it.
    },
    openDiffs({ id }) { if (changes?.id === id) return changes.openInEditor(); },
    changesClosed({ id }) { if (changes?.id === id) changes = undefined; },
  };

  async function fromSideBar(message) {
    try {
      await ownMessages[message.type](message);
    } catch (error) {
      if (message.type === 'fileDiff') inSideBar({ type: 'fileDiff', id: message.id, path: message.path, head: message.head === true, note: `This could not be read: ${error.message}` });
      else dialogs.tell('error', error.message);
    }
  }

  function pick(chat) {
    if (chat !== picked) changes = undefined;
    picked = chat;
    memory.update(PICKED, chat && { task: chat.task, agent: chat.agent, isReview: chat.isReview });
    sideBar?.show(chat);
    drawTasks();
    return reveal();
  }

  function show(chat) {
    last = chat;
    const tab = tabOf(chat);
    if (tab) return tab.reveal();
    if (vscode.workspace.getConfiguration('agentBoard').get('openIn') === 'tab') return openTab(chat);
    return pick(chat);
  }

  /** How many questions wait, shown on the icon of the view. */
  function setBadge(count) {
    badge = count ? { value: count, tooltip: `${count} ${count === 1 ? 'question' : 'questions'} for you` } : undefined;
    if (sideBarView) sideBarView.badge = badge;
  }

  function resolveWebviewView(view) {
    const page = createPage(view.webview, 'sideBar', () => view.visible);
    sideBar = page;
    sideBarView = view;
    view.badge = badge;
    page.reveal = () => view.show();
    // The page names the chat itself. VS Code shows this once, because the icon has the same name.
    view.title = 'Agent Board';
    page.show(picked);
    view.onDidChangeVisibility(() => {
      if (view.visible) onShown();
      else page.isReady = false;
    });
    view.onDidDispose(() => {
      pages.delete(page);
      if (sideBar !== page) return;
      sideBar = undefined;
      sideBarView = undefined;
    });
    onShown();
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
    page.onShow = (shown) => { panel.title = tabTitle(shown); };
    page.show(chat);
    panel.onDidChangeViewState(() => { if (!panel.visible) page.isReady = false; });
    panel.onDidDispose(() => pages.delete(page));
  }

  /** Shows changes over the conversation in the side bar. */
  async function showChanges(view) {
    changes = view;
    inSideBar(changesMessage(view)); // Or as soon as the page is there.
    await reveal();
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
        // A string goes in at the cursor; a note says that it goes at the end.
        for (const one of chat.inserts.splice(0)) page.post({ type: 'insert', key: chat.key, ...(typeof one === 'string' ? { text: one } : one) });
        if (!isVisible()) return;
        chat.markRead();
        dialogs.seen(chat.key);
      },
    };
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    webview.onDidReceiveMessage(async (message) => {
      // A note on a card has an id, and belongs to the chat. One without is for the Changes view.
      const isOwn = Object.hasOwn(ownMessages, message?.type) && !(message.type === 'note' && message.id !== undefined);
      if (page === sideBar && isOwn) return fromSideBar(message);
      await receive(page, message);
      if (page !== sideBar || message?.type !== 'ready') return;
      if (changes) inSideBar(changesMessage(changes));
      dialogs.redraw();
      listed.clear();
      owesWork = true;
      drawTasks();
      if (held) toSideBar(held);
    });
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

  /** Every page that showed `old` shows `next` now, in place. */
  function replace(old, next) {
    if (last === old) last = next;
    if (picked === old) {
      picked = next;
      memory.update(PICKED, { task: next.task, agent: next.agent, isReview: next.isReview });
    }
    const showing = of(old);
    for (const page of showing) page.show(next);
    if (showing.some((page) => page.isReady)) delete next.cameFrom; // Said once.
    drawTasks();
    changed();
  }

  return {
    changed,
    dispose: tellSoon.dispose,
    replace,
    show,
    openTab,
    tabOf,
    of,
    all: () => [...pages],
    /** The page without a chat, where a new task begins. */
    async showStart() {
      focusStart = true;
      changes = undefined;
      await pick(undefined);
    },
    drawTasks,
    setBadge,
    toSideBar,
    openPanel: () => (sideBar?.isVisible() ? undefined : reveal()),
    showChanges,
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
        changes = undefined;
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
