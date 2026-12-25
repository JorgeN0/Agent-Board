'use strict';

// Asks and tells the user something, always in the page of the side bar. The messages are described
// in docs/chat-panel.md.

const crypto = require('node:crypto');
const vscode = require('vscode');

const MAX_TEXT = 10_000;

let panel; // The page: { post: (message) => boolean, reveal: () => any, isVisible: () => boolean }
let open; // The question that is shown: { message, read, resolve }
const waiting = []; // One question at a time; these come after it.
const unsent = []; // Short messages from before the page was there.
const buttons = new Map(); // id of a short message -> { run, about }: its button, and the chat it is about

const connect = (page) => { panel = page; };

function next() {
  open = waiting.shift();
  if (!open) return;
  panel?.reveal(); // First, because this moves the focus, and the question needs it.
  panel?.post(open.message);
}

/** `read` turns an answer into { value } or { error }, or returns nothing if it was not offered. */
function ask(message, read) {
  return new Promise((resolve) => {
    waiting.push({ message: { type: 'dialog', id: crypto.randomUUID(), ...message }, read, resolve });
    if (!open) next();
  });
}

/** What the page answered. Only what was offered counts. */
function answer({ id, value }) {
  if (!open || open.message.id !== id) return;
  const { message, read, resolve } = open;
  const result = value === null ? { value: undefined } : read(value);
  if (!result) return;
  if (result.error) {
    open.message = { ...message, value, error: result.error };
    panel.post(open.message);
    return;
  }
  resolve(result.value);
  next();
}

/**
 * Asks before something is done. Resolves with the label of the button, or undefined for Cancel.
 * A button is its label or { label, danger }. Without any, it only says something.
 */
function confirm(title, detail, given = [], cancel = given.length ? 'Cancel' : 'Close') {
  const offered = given.map((one, index) => ({ id: String(index), ...(typeof one === 'string' ? { label: one } : one) }));
  return ask({ kind: 'confirm', title, detail, buttons: offered, cancel }, (value) => {
    const chosen = offered.find((one) => one.id === value);
    return chosen && { value: chosen.label };
  });
}

/** Lets the user choose one of `items` ({ label, description }), or with `many` a list of them. */
function pick(items, { title, detail, many, most, button }) {
  const offered = items.map(({ label, description }, index) => ({ id: String(index), label, detail: description }));
  const find = (id) => items[offered.findIndex((one) => one.id === id)];
  return ask({ kind: 'pick', title, detail, items: offered, many, most, button }, (value) => {
    if (!many) return find(value) && { value: find(value) };
    const chosen = Array.isArray(value) ? [...new Set(value)].map(find) : [undefined];
    return chosen.every(Boolean) && chosen.length <= (most ?? Infinity) ? { value: chosen } : undefined;
  });
}

/** Asks for a line of text, or with `lines` for several. `validate` returns what is wrong with it, if anything. */
function input({ title, prompt, value, placeholder, validate, lines, button }) {
  return ask({ kind: 'input', title, detail: prompt, value, placeholder, lines, button }, (text) => {
    if (typeof text !== 'string') return undefined;
    const line = text.slice(0, MAX_TEXT);
    const error = validate?.(line);
    return error ? { error } : { value: line };
  });
}

/** Says something short about what the user just did. `level` is info, warning or error. */
function tell(level, text, button, about) {
  const message = { type: 'toast', id: crypto.randomUUID(), level, text, ...(button && { button: button.label }) };
  if (button) buttons.set(message.id, { run: button.run, about });
  if (!panel?.post(message)) unsent.push(message);
  panel?.reveal();
}

/** The button of a short message was pressed. */
function pressed({ id }) {
  const button = buttons.get(id);
  buttons.delete(id);
  return button?.run();
}

/** The user sees this chat now, so what was said about it has had its use. */
function seen(about) {
  for (const [id, button] of buttons) {
    if (button.about !== about) continue;
    buttons.delete(id);
    panel?.post({ type: 'toastGone', id });
  }
}

/**
 * News that nobody asked for, about a chat (its key). It opens nothing: with the panel hidden, VS Code
 * shows it.
 */
async function news(text, button, about) {
  if (panel?.isVisible()) return tell('info', text, button, about);
  if (await vscode.window.showInformationMessage(text, button.label) === button.label) return button.run();
}

/** The page is there (again) and has forgotten everything. */
function redraw() {
  if (open) panel.post(open.message);
  for (const message of unsent.splice(0)) if (!message.button || buttons.has(message.id)) panel.post(message);
}

/** Whether a question is open. If so, the user gets to see it. */
function showOpen() {
  if (open) panel?.reveal();
  return Boolean(open);
}

/** Answers everything with Cancel, for when VS Code closes. */
function cancelAll() {
  for (const { resolve } of [open, ...waiting.splice(0)].filter(Boolean)) resolve(undefined);
  open = undefined;
  unsent.length = 0;
  buttons.clear();
}

module.exports = { connect, answer, pressed, redraw, showOpen, cancelAll, confirm, pick, input, tell, news, seen };
