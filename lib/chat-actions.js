'use strict';

// What the user does in a page.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const agentsLib = require('./agents');
const content = require('./chat-content');
const { listLogs } = require('./chat-log');
const folderLock = require('./folder-lock');
const gitLib = require('./git');
const tabs = require('./tabs');

const { AGENTS } = agentsLib;
const MODES = ['ask', 'plan', 'edits', 'auto'];
const NAME = /^\w[\w.:/[\]-]{0,100}$/; // A model or effort: never something a program could read as an option.
const MAX_COPIED = 100_000;
const FORWARDED = ['reviewChanges', 'handOver', 'finish']; // What the board does for a page.
const FILES_FRESH = 3000;
const UNDONE = 'Note: the files in this folder were changed back to how they were before an earlier message. Look at them again before you go on.';

const confirm = async (question, detail, yes) =>
  await vscode.window.showWarningMessage(question, { modal: true, detail }, yes) === yes;

/** Only the options that are known and safe to pass on. A review has no mode. */
function cleanOptions(options, isReview = false) {
  const clean = {};
  for (const key of ['model', 'effort']) {
    const value = options?.[key];
    if (value === null || (typeof value === 'string' && NAME.test(value))) clean[key] = value;
  }
  if (!isReview && MODES.includes(options?.mode)) clean.mode = options.mode;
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
 *   onAction: Function, onChange: Function, remember: (agent: string, options: object) => void,
 *   openSideBySide: Function}} app
 */
function createActions(app) {
  const { storage, pages, getChat, chatsIn } = app;
  const imageFolder = path.join(storage, 'images');
  const listed = new Map(); // folder -> { at, files }

  async function send(chat, { text, images }, page) {
    if (typeof text !== 'string') return;
    const pictures = content.readImages(images);
    if (!text.trim() && !pictures.length) return;
    chat.check(); // Before anything is written.
    if (!await chat.send(text, { images: content.saveImages(imageFolder, pictures) })) {
      page.post({ type: 'notSent', key: chat.key, text });
    }
  }

  function setOptions(chat, { options }) {
    const clean = cleanOptions(options, chat.isReview);
    if (!Object.keys(clean).length) return;
    // A page sends all of its options: only what the user changed becomes the default for new chats.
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

  async function pickFile({ task: { folder } }, message, page) {
    const files = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(folder), '**/*'), '**/node_modules/**', 5000);
    const names = files.map((uri) => path.relative(folder, uri.fsPath)).sort();
    const name = await vscode.window.showQuickPick(names, { title: 'Mention a file' });
    if (name) page.post({ type: 'insert', key: message.key, text: `@${name} ` });
  }

  // -------------------------------------------------------------------------------------------
  // The files before a message

  /** Only a copy that this conversation itself names can be used, whatever the page asks for. */
  function copyOf(chat, id) {
    const found = chat.log().events().find((e) =>
      (e.type === 'user' && e.checkpoint && (e.id === id || e.checkpoint === id)) || (e.type === 'notice' && e.undo === id && id));
    if (!found) throw new Error('No copy of the files was saved there.');
    return found.checkpoint || found.undo;
  }

  function requireQuiet(folder) {
    const busy = chatsIn(folder).find((chat) => chat.status() !== 'idle' || chat.isUndoing);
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
    const copy = copyOf(chat, id);
    requireQuiet(folder);
    const detail = 'The files go back to how they were before that message. A copy of the files as they are now is saved first, so you can get them back. Commits stay.';
    if (!await confirm('Change the files back?', detail, 'Change Files Back')) return;
    await restore(chat, copy);
  }

  /** Changes the files back to a saved copy, after the user has agreed. */
  async function restore(chat, copy) {
    const { folder } = chat.task;
    requireQuiet(folder); // Someone may have started while the question was open.
    chat.isUndoing = true;
    const locks = [false, true].map((isReview) => folderLock.take(storage, { folder, isReview }));
    let result;
    try {
      result = await gitLib.restore(folder, copy);
    } finally {
      locks.forEach((release) => release());
      chat.isUndoing = false;
    }
    const count = Array.isArray(result.files) ? result.files.length : result.files;
    chat.tellNext(UNDONE);
    chat.note({
      type: 'notice', level: 'info', undo: result.saved,
      text: `The files were changed back (${count} ${count === 1 ? 'file' : 'files'}). Commits stayed. The files as they were before are saved.`,
    });
    app.onChange(chat);
    offerBack(chat, result.saved);
  }

  /** The way to take an undo back, right after it. The note in the chat keeps the copy's id too. */
  async function offerBack(chat, saved) {
    const back = 'Get Them Back';
    if (await vscode.window.showInformationMessage('The files were changed back.', back) !== back) return;
    try {
      await restore(chat, saved);
    } catch (error) {
      vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
    }
  }

  const changesSince = (chat, { id }) => app.onAction('changesSince', chat.task, { id: copyOf(chat, id) });

  // -------------------------------------------------------------------------------------------
  // The other agent, earlier conversations and the export

  async function toOther(chat, { text }) {
    if (typeof text !== 'string' || !text.trim()) return;
    const other = agentsLib.otherAgent(chat.agent);
    const assigned = agentsLib.agentFor(chat.task);
    const isReview = assigned ? other !== assigned : !chat.isReview;
    const target = getChat(chat.task, other, isReview);
    const isEmpty = () => !target.log().events().some((event) => event.type === 'user');
    if (isReview && isEmpty()) {
      await app.onAction('handOver', chat.task);
      if (isEmpty()) return; // Nothing to review, or the user said no.
    }
    target.inserts.push(text.slice(0, MAX_COPIED));
    await pages.show(target);
    // A page that was open already is not drawn again, so hand the text over now.
    for (const page of pages.of(target)) {
      if (!page.isReady) continue;
      for (const waiting of target.inserts.splice(0)) page.post({ type: 'insert', key: target.key, text: waiting });
    }
  }

  async function newChat(chat) {
    if (chat.isReview) return app.onAction('handOver', chat.task);
    const { label } = AGENTS[chat.agent];
    const detail = `${chat.status() === 'idle' ? '' : `${label} stops working. `}The files stay as they are. This conversation stays in the history.`;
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
    if (!items.length) return vscode.window.showInformationMessage('There are no earlier conversations here.');
    const choice = await vscode.window.showQuickPick(items, { title: `Earlier conversations with ${AGENTS[agent].label}` });
    if (!choice) return;
    const stops = `${AGENTS[agent].label} stops working when another conversation is opened.`;
    if (chat.status() !== 'idle' && !await confirm('Open the other conversation?', stops, 'Stop and Open')) return;
    await chat.open(choice.id);
    chat.redraw();
  }

  async function exportChat(chat) {
    const events = chat.log().events();
    if (!events.some((event) => event.type === 'user')) throw new Error('There is nothing to export yet.');
    const name = agentsLib.shortName(chat.task);
    const file = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(os.homedir(), `${name.replaceAll('/', '-')}-${chat.agent}.md`)),
      filters: { Markdown: ['md'] },
      saveLabel: 'Export',
    });
    if (!file) return;
    const { label } = AGENTS[chat.agent];
    await fs.promises.writeFile(file.fsPath, content.toMarkdown(events, { title: `${label}: ${name}`, label }));
  }

  async function moveToTerminal(chat) {
    const { task, agent, isReview } = chat;
    const id = chat.log().sessionId();
    // A copy that has not been used yet still carries the id of the original.
    if (!id || chat.log().fork) throw new Error('There is no conversation to move yet. Send a message first.');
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

  const actions = {
    openInTab: (chat) => (pages.tabOf(chat) ? pages.tabOf(chat).reveal() : pages.openTab(chat)),
    openInTerminal: moveToTerminal,
    newChat,
    workChat: ({ task, agent }) => pages.show(getChat(task, agentsLib.otherAgent(agent))),
    history,
    async fork(chat) {
      await chat.fork();
      chat.redraw();
    },
    export: exportChat,
    compact: (chat) => chat.compact(),
    sideBySide({ task, agent, isReview }) {
      const other = { task, agent: agentsLib.otherAgent(agent), isReview: !isReview };
      const own = { task, agent, isReview };
      return app.openSideBySide(isReview ? [other, own] : [own, other]);
    },
  };

  const fromPage = {
    send,
    stop: (chat) => chat.stop(),
    answer: (chat, message) => chat.answer(message.id, message.choice, cleanMore(message)),
    setOptions,
    complete,
    queue,
    undo,
    changesSince,
    toOther,
    pickFile,
    openFile: ({ task }, { path: file }) => vscode.window.showTextDocument(vscode.Uri.file(path.resolve(task.folder, String(file)))),
    openLink(chat, { url }) {
      const link = vscode.Uri.parse(String(url), true);
      if (['http', 'https'].includes(link.scheme)) return vscode.env.openExternal(link);
    },
    action(chat, { name }) {
      if (Object.hasOwn(actions, name)) return actions[name](chat);
      if (FORWARDED.includes(name)) return app.onAction(name, chat.task);
    },
  };

  /** The start page, which has no chat yet. */
  function fromStart({ type, name, text, agent, options, images }) {
    if (type === 'action' && name === 'newTask') return app.onAction('newTask');
    if (type !== 'newTask' || typeof text !== 'string' || ![...Object.keys(AGENTS), 'both'].includes(agent)) return;
    content.readImages(images); // Refused here, before a task is made.
    return app.onAction('newTask', undefined, { text, agent, options: cleanOptions(options), images: images || [] });
  }

  async function receive(page, message) {
    try {
      if (!page.chat) {
        if (!message?.key) await fromStart(message || {});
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
      vscode.window.showErrorMessage(`Agent Board: ${error.message}`);
    }
  }

  return { receive };
}

module.exports = { createActions, cleanOptions };
