'use strict';

// Draws the conversation and sends what the user does to the host. Everything an agent writes is
// untrusted, so it only ever reaches the page through textContent.

(() => {
  const vscode = acquireVsCodeApi();
  const markdown = window.AgentBoardMarkdown;
  const transcript = window.AgentBoardTranscript;
  const byId = (id) => document.getElementById(id);
  const scroller = byId('scroll');
  const log = byId('log');
  const pinned = byId('pinned');
  const input = byId('input');
  const send = byId('send');
  const jump = byId('jump');

  const OPEN_DIFF_LINES = 20;
  const MAX_DIFF_LINES = 600;
  const ICONS = {
    changes: 'M4 2h5l3 3v9H4zM8 6v4M6 8h4M6 12h4',
    handover: 'M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4zM8 6.5a1.5 1.5 0 100 3 1.5 1.5 0 100-3z',
    terminal: 'M2 3h12v10H2zM4.5 6l2 2-2 2M8 10.5h3.5',
    down: 'M8 3v10M4 9l4 4 4-4',
    at: 'M10.5 8a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zm0 0v1a2 2 0 004 0V8a6.5 6.5 0 10-3 5.5',
    send: 'M8 13V3M4 7l4-4 4 4',
    stop: 'M5 5h6v6H5z',
    chevron: 'M6 4l4 4-4 4',
    command: 'M3 4l4 4-4 4M8.5 12H13',
    edit: 'M3 13l1-3 7-7 2 2-7 7zM9.5 4.5l2 2',
    read: 'M4 2h5l3 3v9H4zM6 7h4M6 9.5h4',
    other: 'M8 3l5 5-5 5-5-5z',
    shield: 'M8 2l5 2v4c0 3.2-2.3 5.2-5 6-2.7-.8-5-2.8-5-6V4z',
    check: 'M3 8.5l3.5 3.5L13 4.5',
  };

  let task = { name: '', agentLabel: 'the agent', isReview: false };
  let state = transcript.create();
  const views = new Map(); // entry -> its node and the function that brings it up to date
  const pins = new Map(); // ask entry -> its copy above the message box
  const answered = new Set();
  const dirty = new Set();
  let frame = 0;
  let follow = true;

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', `icon icon-${name}`);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function button(className, text, onClick) {
    const node = h('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  const post = (type, more) => vscode.postMessage({ type, ...more });
  const pathButton = (path) => {
    const node = button('path', path, () => post('openFile', { path }));
    node.title = `Open ${path}`;
    return node;
  };

  // ---------------------------------------------------------------- Markdown

  function inline(parent, nodes) {
    for (const node of nodes) {
      if (node.type === 'text') parent.append(node.text);
      else if (node.type === 'br') parent.append(h('br'));
      else if (node.type === 'code') parent.append(h('code', '', node.text));
      else if (node.type === 'link') {
        // href stays "#" so that neither the browser nor VS Code follows it by itself.
        const link = h('a');
        link.href = '#';
        link.title = node.href;
        link.addEventListener('click', (event) => {
          event.preventDefault();
          post('openLink', { url: node.href });
        });
        inline(link, node.children);
        parent.append(link);
      } else {
        const wrap = h(node.type === 'strong' ? 'strong' : 'em');
        inline(wrap, node.children);
        parent.append(wrap);
      }
    }
    return parent;
  }

  function codeBlock(text, lang) {
    const box = h('div', 'codeblock');
    const bar = h('div', 'codebar');
    const copy = button('quiet copy', 'Copy', async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Could not copy';
      }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    bar.append(h('span', 'lang', lang), copy);
    const pre = h('pre');
    pre.tabIndex = 0;
    pre.append(h('code', '', text));
    box.append(bar, pre);
    return box;
  }

  function block(node, tight) {
    switch (node.type) {
      case 'paragraph': return inline(h(tight ? 'span' : 'p'), node.children);
      case 'heading': return inline(h(`h${node.level}`), node.children);
      case 'hr': return h('hr');
      case 'code': return codeBlock(node.text, node.lang);
      case 'quote': {
        const quote = h('blockquote');
        quote.append(...node.children.map((child) => block(child)));
        return quote;
      }
      case 'list': {
        const list = h(node.ordered ? 'ol' : 'ul');
        if (node.ordered) list.start = node.start;
        for (const item of node.items) {
          const li = h('li');
          if (item.task !== null) {
            li.className = 'task';
            const box = h('span', `box${item.task ? ' checked' : ''}`);
            box.setAttribute('role', 'img');
            box.setAttribute('aria-label', item.task ? 'done' : 'not done');
            if (item.task) box.append(icon('check'));
            li.append(box);
          }
          li.append(...item.children.map((child, i) => block(child, i === 0)));
          list.append(li);
        }
        return list;
      }
      default: {
        const wrap = h('div', 'tablewrap');
        const table = h('table');
        const row = (cells, tag) => {
          const tr = h('tr');
          cells.forEach((cell, i) => {
            const td = inline(h(tag), cell);
            td.style.textAlign = node.align[i];
            tr.append(td);
          });
          return tr;
        };
        const head = h('thead');
        head.append(row(node.head, 'th'));
        const body = h('tbody');
        body.append(...node.rows.map((cells) => row(cells, 'td')));
        table.append(head, body);
        wrap.append(table);
        return wrap;
      }
    }
  }

  /** Redraws only the blocks that changed, so streaming does not disturb what is already there. */
  function renderMarkdown(parent, source) {
    const blocks = markdown.parse(source);
    blocks.forEach((tree, i) => {
      const key = JSON.stringify(tree);
      const old = parent.children[i];
      if (old?.dataset.key === key) return;
      const node = block(tree);
      node.dataset.key = key;
      if (old) old.replaceWith(node);
      else parent.append(node);
    });
    while (parent.children.length > blocks.length) parent.lastElementChild.remove();
  }

  // ---------------------------------------------------------------- Entries

  const diffLines = (diff) => (diff ? diff.replace(/\n$/, '').split('\n') : []);

  function diffs(files, withPaths) {
    const all = h('div', 'diffs');
    for (const file of files) {
      const lines = diffLines(file.diff);
      if (!lines.length && !withPaths) continue;
      const box = h('div', 'diff');
      if (withPaths) {
        const head = h('div', 'diffhead');
        head.append(pathButton(file.path));
        if (lines.length) {
          head.append(
            h('span', 'added', `+${lines.filter((l) => l[0] === '+').length}`),
            h('span', 'removed', `−${lines.filter((l) => l[0] === '-').length}`),
          );
        }
        box.append(head);
      }
      if (lines.length) {
        const pre = h('pre');
        pre.tabIndex = 0;
        const code = h('code');
        for (const line of lines.slice(0, MAX_DIFF_LINES)) {
          const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : '';
          code.append(h('span', `line ${kind}`, line || ' '));
        }
        if (lines.length > MAX_DIFF_LINES) code.append(h('span', 'line hunk', `${lines.length - MAX_DIFF_LINES} more lines not shown`));
        pre.append(code);
        box.append(pre);
      }
      all.append(box);
    }
    return all;
  }

  /** A button that shows and hides `body`. */
  function disclosure(toggle, body, onOpen) {
    const set = (open) => {
      toggle.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
      if (open) onOpen?.();
    };
    toggle.addEventListener('click', () => {
      follow = false; // What was clicked should stay where it is.
      set(body.hidden);
    });
    return set;
  }

  function thinkingView(entry) {
    const node = h('div', 'thinking');
    const toggle = button('quiet toggle');
    const label = h('span');
    const body = h('div', 'thought');
    toggle.append(icon('chevron'), label);
    node.append(toggle, body);
    const fill = () => { body.textContent = entry.text || ''; };
    disclosure(toggle, body, fill)(false);
    return {
      node,
      update() {
        label.textContent = entry.done === false ? 'Thinking…' : 'Thought';
        if (!body.hidden) fill();
      },
    };
  }

  const STATUS = { running: 'Running', done: 'Done', failed: 'Failed', declined: 'Declined' };

  function toolView(entry) {
    const node = h('div', 'tool');
    const row = h('div', 'row');
    const toggle = button('quiet toggle');
    const label = h('span', 'name');
    const file = h('span', 'file');
    const status = h('span', 'status');
    const body = h('div', 'body');
    const detail = h('pre', 'detail');
    const changes = h('div');
    const output = h('pre', 'output');
    detail.tabIndex = 0;
    output.tabIndex = 0;
    body.append(detail, changes, output);
    row.append(toggle, file, status);
    node.append(row, body);
    let chosen = false; // Whether it has been opened or closed already, by the user or by default.
    const set = disclosure(toggle, body);
    toggle.addEventListener('click', () => { chosen = true; });
    set(false);
    let files;
    let head;

    return {
      node,
      update() {
        const list = entry.files || [];
        const only = list.length === 1 && String(entry.title).endsWith(list[0].path) ? list[0].path : '';
        const name = only ? entry.title.slice(0, -only.length).trim() : entry.title;
        const newHead = `${entry.kind}\n${name}\n${only}`;
        if (newHead !== head) {
          head = newHead;
          label.textContent = name;
          toggle.replaceChildren(icon('chevron'), icon(ICONS[entry.kind] ? entry.kind : 'other'), label);
          file.replaceChildren(...(only ? [pathButton(only)] : []));
        }
        node.dataset.status = entry.status;
        status.textContent = STATUS[entry.status] || '';

        detail.textContent = entry.detail || '';
        detail.hidden = !entry.detail || entry.detail === entry.title;
        output.hidden = !entry.output;
        const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 8;
        output.textContent = entry.output || '';
        if (atEnd) output.scrollTop = output.scrollHeight;
        if (entry.files !== files) {
          files = entry.files;
          changes.replaceChildren(diffs(list, !only));
        }
        const count = list.reduce((sum, f) => sum + diffLines(f.diff).length, 0);
        const empty = detail.hidden && output.hidden && !count && (only || !list.length);
        toggle.disabled = !!empty;
        node.classList.toggle('empty-tool', !!empty);
        if (!chosen && entry.kind === 'edit' && count) {
          chosen = true;
          set(count <= OPEN_DIFF_LINES);
        }
      },
    };
  }

  const PLAN = { pending: 'to do', active: 'in progress', done: 'done' };

  function planView(entry) {
    const node = h('section', 'plan');
    return {
      node,
      update() {
        const steps = entry.steps || [];
        const head = h('div', 'planhead');
        head.append(h('strong', '', 'Plan'), h('span', 'muted', `${steps.filter((s) => s.status === 'done').length} of ${steps.length}`));
        const list = h('ul');
        for (const step of steps) {
          const li = h('li', step.status);
          const box = h('span', `box${step.status === 'done' ? ' checked' : ''}`);
          box.setAttribute('aria-hidden', 'true');
          if (step.status === 'done') box.append(icon('check'));
          li.append(box, h('span', 'step', step.text), h('span', step.status === 'active' ? 'now' : 'sr', PLAN[step.status] || ''));
          list.append(li);
        }
        node.replaceChildren(head, list);
      },
    };
  }

  function answer(id, choice) {
    if (answered.has(id)) return;
    answered.add(id);
    post('answer', { id, choice });
    for (const node of document.querySelectorAll('.card')) {
      if (node.dataset.id !== String(id)) continue;
      // aria-disabled and not disabled, so that the focus is not thrown away before the reply.
      for (const choiceButton of node.querySelectorAll('.choices button')) choiceButton.setAttribute('aria-disabled', 'true');
    }
  }

  function askCard(entry) {
    const node = h('section', 'card');
    node.dataset.id = String(entry.id);
    const head = h('div', 'cardhead');
    head.append(icon('shield'), h('strong', '', entry.title), h('span', 'outcome'));
    const body = h('div', 'cardbody');
    if (entry.detail) {
      const pre = h('pre', 'detail', entry.detail);
      pre.tabIndex = 0;
      body.append(pre);
    }
    if (entry.reason) body.append(h('p', 'reason', entry.reason));
    if (entry.files?.length) body.append(diffs(entry.files, true));
    const choices = h('div', 'choices');
    for (const choice of entry.choices || []) {
      const item = button(choice.id === 'allow' ? 'primary' : 'secondary', choice.label, (event) => {
        // The second click of a double click must not answer the question that moved into place.
        if (event.detail < 2) answer(entry.id, choice.id);
      });
      item.addEventListener('keydown', (event) => {
        if (event.repeat) event.preventDefault(); // A key held down answers nothing.
      });
      if (answered.has(entry.id)) item.setAttribute('aria-disabled', 'true');
      choices.append(item);
    }
    node.append(head, body, choices);
    return node;
  }

  /** What remains of a question in the conversation: one line, with the answer. */
  function askView(entry) {
    const node = askCard(entry);
    node.classList.add('resolved');
    node.querySelector('.cardbody').hidden = true;
    node.querySelector('.choices').hidden = true;
    return {
      node,
      update() {
        node.hidden = entry.choice === undefined; // Until then it is shown above the message box.
        const outcome = node.querySelector('.outcome');
        const label = entry.choices?.find((c) => c.id === entry.choice)?.label;
        outcome.textContent = entry.choice === 'deny' ? 'Denied' : entry.choice === 'allow' ? 'Allowed' : label || 'Allowed';
        outcome.dataset.choice = entry.choice || '';
      },
    };
  }

  function lineView(entry) {
    const node = h('div', 'note');
    if (entry.type === 'notice') {
      node.classList.add(entry.level);
      const word = { warning: 'Warning: ', error: 'Error: ' }[entry.level] || '';
      node.textContent = word + entry.text;
    } else if (entry.type === 'turn') {
      node.classList.add(entry.status === 'failed' ? 'error' : 'mark');
      node.textContent = entry.status === 'failed' ? `The turn failed${entry.error ? `: ${entry.error}` : '.'}` : 'Stopped';
    } else {
      node.classList.add(entry.error ? 'error' : 'mark');
      node.textContent = entry.error ? `Conversation ended: ${entry.error}` : 'Conversation ended';
    }
    return { node, update() {} };
  }

  function createView(entry) {
    if (entry.type === 'user') return { node: h('div', 'user', entry.text), update() {} };
    if (entry.type === 'text') {
      const node = h('div', 'answer');
      return { node, update: () => renderMarkdown(node, entry.text || '') };
    }
    const make = { thinking: thinkingView, tool: toolView, plan: planView, ask: askView }[entry.type] || lineView;
    return make(entry);
  }

  // ---------------------------------------------------------------- The page around them

  function draw(entry) {
    let view = views.get(entry);
    if (!view) {
      view = createView(entry);
      view.node.classList.add('entry');
      views.set(entry, view);
      log.append(view.node);
    }
    view.update();
  }

  function drawPins() {
    const open = transcript.openAsks(state);
    for (const [entry, node] of pins) {
      if (open.includes(entry)) continue;
      const hadFocus = node.contains(document.activeElement);
      node.remove();
      pins.delete(entry);
      if (hadFocus) input.focus();
    }
    for (const entry of open) {
      if (pins.has(entry)) continue;
      const node = askCard(entry);
      pins.set(entry, node);
      pinned.append(node);
      byId('live').textContent = `Permission needed: ${entry.title}`;
    }
    pinned.hidden = !open.length;
    if (!open.length) byId('live').textContent = '';
  }

  function drawChrome() {
    const [name, word] = state.ended ? ['ended', 'Ended'] : pins.size ? ['ask', 'Needs you']
      : state.busy ? ['working', 'Working'] : ['idle', 'Idle'];
    byId('state').dataset.state = name;
    byId('state-word').textContent = word;

    const empty = byId('empty');
    empty.hidden = !!state.entries.length;
    empty.textContent = task.isReview ? `Ask ${task.agentLabel} what to look at in these changes.`
      : `Tell ${task.agentLabel} what to do in this task.`;

    const text = input.value.trim();
    input.placeholder = `Message ${task.agentLabel}`;
    const stop = state.busy && !text;
    const action = stop ? 'Stop' : 'Send';
    if (send.dataset.mode !== action) {
      send.dataset.mode = action;
      send.replaceChildren(icon(stop ? 'stop' : 'send'));
      send.setAttribute('aria-label', action);
      send.title = stop ? 'Stop (Esc)' : 'Send (Enter)';
    }
    send.disabled = !stop && !text;

    byId('hint').textContent = state.ended ? `${task.agentLabel}'s program has stopped. A message starts it again.`
      : !state.busy ? 'Enter to send · Shift+Enter for a new line'
        : text ? 'Will be queued until this turn ends · Esc to stop' : 'Esc to stop';
    const { used, size } = state.usage || {};
    byId('context').textContent = size ? `Context ${Math.min(100, Math.round((used / size) * 100))}%` : '';
  }

  const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

  function flush() {
    cancelAnimationFrame(frame);
    frame = 0;
    for (const entry of dirty) draw(entry);
    const added = dirty.size > 0;
    dirty.clear();
    drawPins();
    drawChrome();
    if (follow) toBottom();
    else if (added) jump.hidden = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  }

  const schedule = () => { frame ||= requestAnimationFrame(flush); };

  function receive(event) {
    for (const entry of transcript.apply(state, event)) dirty.add(entry);
  }

  function init(message) {
    task = message.task;
    vscode.setState({ ...vscode.getState(), chat: message.chat });
    state = transcript.create();
    views.clear();
    pins.clear();
    answered.clear();
    dirty.clear();
    log.replaceChildren();
    pinned.replaceChildren();
    byId('title').textContent = `${task.agentLabel} · ${task.name}`;
    byId('title').title = byId('title').textContent;
    byId('branch').textContent = task.branch;
    byId('branch').title = task.branch;
    byId('review').hidden = !task.isReview;
    document.querySelector('[data-action="handOver"]').hidden = task.isReview;
    for (const event of message.events || []) receive(event);
    follow = true;
    jump.hidden = true;
    flush();
  }

  // ---------------------------------------------------------------- What the user does

  function fit() {
    input.style.height = 'auto';
    const style = getComputedStyle(input);
    const extra = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const most = parseFloat(style.lineHeight) * 10 + extra;
    input.style.height = `${Math.min(input.scrollHeight, most)}px`;
    input.style.overflowY = input.scrollHeight > most ? 'auto' : 'hidden';
  }

  function edited() {
    vscode.setState({ ...vscode.getState(), draft: input.value });
    fit();
    drawChrome();
  }

  function submit() {
    const text = input.value.trim();
    if (!text) return;
    post('send', { text });
    input.value = '';
    follow = true;
    edited();
    toBottom();
  }

  input.addEventListener('input', edited);
  input.addEventListener('keydown', (event) => {
    // keyCode 229: the Enter that only finishes composing a character in an input method.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.busy && !event.isComposing && !event.repeat) post('stop');
  });
  send.addEventListener('click', (event) => {
    // After sending, this button becomes Stop: the second click of a double click must not stop.
    if (event.detail > 1) return;
    if (send.dataset.mode === 'Stop') post('stop');
    else submit();
    input.focus();
  });
  byId('file').addEventListener('click', () => post('pickFile'));
  for (const node of document.querySelectorAll('[data-action]')) {
    if (node !== send) node.addEventListener('click', () => post('action', { name: node.dataset.action }));
  }
  for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));

  scroller.addEventListener('scroll', () => {
    follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    if (follow) jump.hidden = true;
  });
  jump.addEventListener('click', () => {
    follow = true;
    jump.hidden = true;
    toBottom();
  });
  // The message box growing or a question appearing must not hide the newest text.
  const resized = new ResizeObserver(() => { if (follow) toBottom(); });
  resized.observe(scroller);
  resized.observe(log);
  window.addEventListener('resize', fit);

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'init') init(data);
    else if (data.type === 'event') {
      receive(data.event);
      schedule();
    } else if (data.type === 'insert') {
      input.setRangeText(data.text, input.selectionStart, input.selectionEnd, 'end');
      input.focus();
      edited();
    }
  });

  input.value = vscode.getState()?.draft || '';
  fit();
  drawChrome();
  post('ready');
})();
