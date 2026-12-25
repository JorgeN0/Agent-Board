'use strict';

// The extension's own questions, as a card over the page, and its short messages. They belong to
// the page and not to a chat, so they stay when another chat is shown.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, iconButton, tell, visible } = ui;
  const EARLY = 400; // Enter does nothing this long: it was meant for what was there before.
  const FILTER_ABOVE = 8;
  const MAX_TOASTS = 3;
  const TOAST_TIME = 8000;

  let shown; // The question on the page: { id, kind, node, card, cancel, first, since, box? }
  let before; // What had the focus before the first question.
  const typed = new Map(); // id -> the text sent, in case it is refused

  const focusables = (node) => [...node.children].flatMap((child) => {
    if (child.hidden || child.disabled) return [];
    return ['BUTTON', 'INPUT', 'TEXTAREA'].includes(child.nodeName) ? [child] : focusables(child);
  });

  /** Everything else is out of reach while a question is open. */
  function lock(locked) {
    for (const node of document.body.children) {
      if (node === shown?.node) continue;
      if (locked) node.setAttribute('inert', '');
      else node.removeAttribute('inert');
    }
  }

  function close() {
    if (!shown) return;
    lock(false);
    shown.node.remove();
    shown = undefined;
    if (before && document.body.contains(before)) before.focus();
  }

  function answer(value) {
    const { id } = shown;
    close();
    tell('dialog', { id, value });
  }

  /** A button that answers. The second click of a double click answers nothing. */
  function answers(className, text, value) {
    return button(className, text, (event) => {
      if (!(event.detail > 1)) answer(value());
    });
  }

  function pickList(message, body, buttons) {
    const items = message.items || [];
    const list = h('div', 'picks');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', visible(message.title || ''));
    const rows = items.map((item) => {
      const words = h('span', 'words');
      words.append(h('span', '', visible(item.label || '')));
      if (item.detail) words.append(h('span', 'itemdetail muted', visible(item.detail)));
      let row;
      let control;
      if (message.many) {
        row = h('label', 'pickrow');
        control = h('input');
        control.type = 'checkbox';
        row.append(control, words);
      } else {
        row = answers('pickrow', undefined, () => item.id);
        control = row;
        row.append(words);
      }
      list.append(row);
      return { item, row, control, text: `${item.label || ''} ${item.detail || ''}`.toLowerCase() };
    });
    body.append(list);
    let filter;
    if (items.length > FILTER_ABOVE) {
      filter = h('input', 'filter');
      filter.type = 'text';
      filter.placeholder = 'Type to filter';
      filter.setAttribute('aria-label', 'Filter the list');
      filter.addEventListener('input', () => {
        const word = filter.value.trim().toLowerCase();
        for (const row of rows) row.row.hidden = !row.text.includes(word);
      });
    }
    if (message.many) {
      const most = message.most || items.length;
      const show = answers('primary', visible(message.button || 'Show'), () => rows.filter((r) => r.control.checked).map((r) => r.item.id));
      const limit = h('p', 'limitline muted', `Choose at most ${most}.`);
      const count = () => {
        const chosen = rows.filter((r) => r.control.checked).length;
        show.disabled = !chosen || chosen > most;
        limit.classList.toggle('over', chosen > most);
      };
      for (const row of rows) row.control.addEventListener('change', count);
      count();
      if (message.most) body.append(limit);
      buttons.append(show);
    }
    return { filter, controls: () => rows.filter((r) => !r.row.hidden).map((r) => r.control) };
  }

  function ask(message) {
    const { id, kind } = message;
    // The same text box again: it was refused, and what was typed stays.
    if (shown?.id === id) {
      if (shown.error) {
        shown.error.textContent = visible(message.error || '');
        shown.error.hidden = !message.error;
      }
      return;
    }
    if (shown) {
      lock(false);
      shown.node.remove();
    } else before = document.activeElement;

    const node = h('div', 'backdrop');
    const card = h('div', 'dialog');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'dialog-title');
    const title = h('h2', '', visible(message.title || ''));
    title.id = 'dialog-title';
    const body = h('div', 'dialogbody');
    if (message.detail) {
      const detail = h('p', 'dialogdetail', visible(message.detail));
      detail.id = 'dialog-detail';
      card.setAttribute('aria-describedby', 'dialog-detail');
      body.append(detail);
      if (kind === 'confirm') body.tabIndex = 0; // So that a long one can be scrolled by keyboard.
    }
    const buttons = h('div', 'dialogbuttons');
    const cancel = answers('secondary', message.cancel || 'Cancel', () => null);
    buttons.append(cancel);
    card.append(title);
    node.append(card);
    node.addEventListener('mousedown', (event) => {
      if (event.target === node) event.preventDefault(); // The focus stays in the card.
    });
    shown = { id, kind, node, card, cancel, since: performance.now() };
    let first = cancel;

    if (kind === 'pick') {
      const list = pickList(message, body, buttons);
      if (list.filter) card.append(list.filter);
      shown.pick = list;
      first = list.filter || list.controls()[0] || cancel;
    } else if (kind === 'input') {
      const box = h(message.lines ? 'textarea' : 'input');
      if (message.lines) box.rows = 4;
      else box.type = 'text';
      box.value = typed.get(id) ?? message.value ?? '';
      box.placeholder = message.placeholder || '';
      box.setAttribute('aria-labelledby', 'dialog-title');
      const error = h('p', 'dialogerror', visible(message.error || ''));
      error.setAttribute('role', 'alert');
      error.hidden = !message.error;
      const send = () => {
        typed.set(id, box.value);
        return box.value;
      };
      buttons.append(answers('primary', visible(message.button || 'OK'), send));
      body.append(box, error);
      shown.box = box;
      shown.send = send;
      shown.error = error;
      first = box;
    } else {
      let primary = false;
      for (const one of message.buttons || []) {
        const className = one.danger ? 'primary danger' : primary ? 'secondary' : 'primary';
        primary ||= !one.danger;
        buttons.append(answers(className, visible(one.label || ''), () => one.id));
      }
    }
    card.append(body, buttons);
    document.body.append(node);
    lock(true);
    shown.first = first;
    first.focus();
    if (first === shown.box && !message.lines) shown.box.select(); // Selected, one key would erase several lines.
  }

  /**
   * VS Code takes the focus out of the card when it brings the panel forward for a question. It goes
   * back to where it began, which is never a button that does something that cannot be undone.
   */
  function hold() {
    if (shown && !shown.card.contains(document.activeElement)) shown.first.focus();
  }
  window.addEventListener('focus', () => setTimeout(hold));
  document.addEventListener('focusout', () => setTimeout(hold));

  // Loaded before the chat, so that a key that was for a question goes no further.
  document.addEventListener('keydown', (event) => {
    if (!shown || event.defaultPrevented) return;
    const at = document.activeElement;
    if (event.key === 'Escape') {
      event.preventDefault(); // So that it does not stop the agent too.
      if (!event.repeat) answer(null);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      const all = focusables(shown.card);
      const now = all.indexOf(at);
      all[(now + (event.shiftKey ? all.length - 1 : 1)) % all.length]?.focus();
    } else if (event.key === 'Enter') {
      if (event.shiftKey && at === shown.box && at.nodeName === 'TEXTAREA') return; // A new line.
      event.preventDefault();
      if (event.repeat || event.isComposing || performance.now() - shown.since < EARLY) return;
      if (at === shown.box) answer(shown.send());
      else if (at === shown.pick?.filter) shown.pick.controls()[0]?.click();
      else if (shown.card.contains(at)) at.click?.();
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && shown.pick) {
      const all = shown.pick.controls();
      if (!all.length) return;
      event.preventDefault();
      const now = all.indexOf(at);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      all[now < 0 ? 0 : (now + step + all.length) % all.length].focus();
    }
  });

  // ---------------------------------------------------------------- Short messages

  const toasts = new Map(); // id -> { node, remove }

  function toast({ id, level, text, button: label }) {
    toasts.get(id)?.remove();
    const node = h('div', `toast ${level}`);
    node.setAttribute('role', level === 'error' ? 'alert' : 'status');
    const word = { warning: 'Warning: ', error: 'Error: ' }[level] || '';
    let timer;
    const held = new Set();
    const remove = () => {
      clearTimeout(timer);
      toasts.delete(id);
      node.remove();
    };
    const wait = () => {
      clearTimeout(timer);
      if (level === 'info' && !held.size) timer = setTimeout(remove, TOAST_TIME);
    };
    node.append(h('span', 'words', word + visible(text || '')));
    if (label) {
      node.append(button('secondary', visible(label), () => {
        remove();
        tell('toast', { id });
      }));
    }
    node.append(iconButton('close', 'Close this message', remove));
    for (const [on, off] of [['mouseenter', 'mouseleave'], ['focusin', 'focusout']]) {
      node.addEventListener(on, () => { held.add(on); wait(); });
      node.addEventListener(off, () => { held.delete(on); wait(); });
    }
    toasts.set(id, { node, remove, level });
    document.getElementById('toasts').append(node);
    while (toasts.size > MAX_TOASTS) {
      const all = [...toasts.values()];
      (all.find((other) => other.level === 'info') || all[0]).remove();
    }
    node.parentNode?.scrollTo?.({ top: node.parentNode.scrollHeight }); // The newest is in view.
    wait();
  }

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'dialog') ask(data);
    else if (data.type === 'dialogGone') {
      typed.delete(data.id);
      if (shown?.id === data.id) close();
    } else if (data.type === 'toast') toast(data);
    else if (data.type === 'toastGone') toasts.get(data.id)?.remove();
  });

  ui.dialogOpen = () => Boolean(shown);
})();
