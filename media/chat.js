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
    back: 'M7 3L2 8l5 5M2 8h12',
    plus: 'M8 3v10M3 8h10',
    tab: 'M9 2h5v5M14 2L7 9M12 9.5V14H2V4h4.5',
    warning: 'M8 2l6.5 12h-13zM8 6.5v3.5M8 12v.1',
  };

  const NO_TASK = { name: '', agentLabel: 'the agent', isReview: false };
  let task = NO_TASK;
  let key = ''; // Which chat is shown.
  let inited = false;
  const drafts = { ...vscode.getState()?.drafts };
  let state = transcript.create();
  const views = new Map(); // entry -> its node and the function that brings it up to date
  let pin; // The first open question, shown above the message box: { entry, node }
  const held = new Map(); // node -> the text it gets when the selection in it is gone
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

  const post = (type, more) => vscode.postMessage({ type, ...(type !== 'ready' && { key }), ...more });
  const { visible } = markdown;
  const pathButton = (path) => {
    const node = button('path', visible(path), () => post('openFile', { path }));
    node.title = `Open ${visible(path)}`;
    return node;
  };

  const selected = (node) => !getSelection().isCollapsed && getSelection().containsNode(node, true);

  /** Changes a node's text without losing what the user has selected in it. */
  function setText(node, text) {
    const old = node.textContent;
    held.delete(node);
    if (text === old) return;
    if (old && node.childNodes.length === 1 && text.startsWith(old)) node.firstChild.appendData(text.slice(old.length));
    else if (old && selected(node)) held.set(node, text);
    else node.textContent = text;
  }

  document.addEventListener('selectionchange', () => {
    for (const [node, text] of held) if (!selected(node)) setText(node, text);
  });

  /** Makes `old` like `fresh`, keeping the nodes that can stay, and with them the selection. */
  function patch(old, fresh) {
    if (old.nodeName !== fresh.nodeName) return old.replaceWith(fresh);
    if (old.nodeType === Node.TEXT_NODE) {
      if (fresh.data === old.data) return;
      if (fresh.data.startsWith(old.data)) old.appendData(fresh.data.slice(old.length));
      else old.data = fresh.data;
      return;
    }
    for (const { name } of [...old.attributes]) if (!fresh.hasAttribute(name)) old.removeAttribute(name);
    for (const { name, value } of fresh.attributes) {
      // The content security policy refuses a style attribute, but not a change through `style`.
      if (name !== 'style' && old.getAttribute(name) !== value) old.setAttribute(name, value);
    }
    if (old.style) old.style.textAlign = fresh.style.textAlign;
    const before = [...old.childNodes];
    const after = [...fresh.childNodes];
    after.forEach((child, i) => (before[i] ? patch(before[i], child) : old.append(child)));
    for (const child of before.slice(after.length)) child.remove();
  }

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
          post('openLink', { url: link.title });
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
    const code = h('code', '', text);
    const copy = button('quiet copy', 'Copy', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Could not copy';
      }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    bar.append(h('span', 'lang', lang), copy);
    const pre = h('pre');
    pre.tabIndex = 0;
    pre.append(code);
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

  const drawn = new WeakMap(); // answer node -> its finished source and how many blocks that made
  const keys = new WeakMap(); // block node -> what it was made from

  /** Parses only what is not finished, and changes only the blocks that differ. */
  function renderMarkdown(parent, source) {
    let { head = '', count = 0 } = drawn.get(parent) || {};
    if (!source.startsWith(head)) [head, count] = ['', 0];
    const { blocks, done, length } = markdown.parseStreaming(source.slice(head.length));
    blocks.forEach((tree, i) => {
      const made = JSON.stringify(tree);
      const old = parent.children[count + i];
      if (old && keys.get(old) === made) return;
      const node = block(tree);
      if (old) patch(old, node);
      else parent.append(node);
      keys.set(parent.children[count + i], made);
    });
    while (parent.children.length > count + blocks.length) parent.lastElementChild.remove();
    drawn.set(parent, { head: source.slice(0, head.length + length), count: count + done });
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
          code.append(h('span', `line ${kind}`, visible(line.replace(/\r$/, '')) || ' '));
        }
        if (lines.length > MAX_DIFF_LINES) code.append(h('span', 'line hunk', `${lines.length - MAX_DIFF_LINES} more lines not shown`));
        pre.append(code);
        box.append(pre);
      }
      all.append(box);
    }
    return all;
  }

  /** What the user should know about a step before allowing it, or after it ran. */
  function warnings(notes) {
    const box = h('div', 'warnings');
    for (const note of notes || []) {
      const line = h('p', 'warn');
      line.append(icon('warning'), h('span', '', visible(note)));
      box.append(line);
    }
    return box;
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
    const fill = () => setText(body, entry.text || '');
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
    const notes = h('div');
    body.append(detail, changes, output);
    row.append(toggle, file, status);
    node.append(row, notes, body);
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
          label.textContent = visible(name);
          toggle.replaceChildren(icon('chevron'), icon(ICONS[entry.kind] ? entry.kind : 'other'), label);
          file.replaceChildren(...(only ? [pathButton(only)] : []));
        }
        node.dataset.status = entry.status;
        status.textContent = STATUS[entry.status] || '';

        if (entry.notes?.length || notes.firstChild) notes.replaceChildren(warnings(entry.notes));
        setText(detail, visible(entry.detail || ''));
        detail.hidden = !entry.detail || entry.detail === entry.title;
        output.hidden = !entry.output;
        const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 8;
        // Only direction marks here: colour codes are common in output, and harmless.
        setText(output, visible(entry.output || '', /\p{Bidi_Control}/gu));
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
        if (node.firstChild) {
          patch(node.firstChild, head);
          patch(node.lastChild, list);
        } else node.append(head, list);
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
    const title = h('strong', '', visible(entry.title));
    title.title = title.textContent;
    head.append(icon('shield'), title, h('span', 'count muted'), h('span', 'outcome'));
    const body = h('div', 'cardbody');
    body.tabIndex = 0;
    if (entry.notes?.length) body.append(warnings(entry.notes));
    if (entry.detail) {
      const pre = h('pre', 'detail', visible(entry.detail));
      pre.tabIndex = 0;
      body.append(pre);
    }
    if (entry.reason) body.append(h('p', 'reason', visible(entry.reason)));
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
    const more = h('span', 'more muted', 'Scroll to see all of it');
    more.hidden = true;
    choices.append(more);
    node.append(head, body, choices);
    // Until the end has been in view, say that there is more.
    let seen = false;
    const check = () => {
      if (!body.clientHeight) return;
      seen ||= body.scrollHeight - body.scrollTop - body.clientHeight < 4;
      more.hidden = seen;
    };
    body.addEventListener('scroll', check);
    new ResizeObserver(check).observe(body);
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
        outcome.textContent = { deny: 'Denied', none: 'Not answered', allow: 'Allowed' }[entry.choice] || label || 'Allowed';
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
    const [first] = open;
    const before = pin;
    if (pin && pin.entry !== first) {
      const hadFocus = pin.node.contains(document.activeElement);
      pin.node.remove();
      pin = undefined;
      if (hadFocus) input.focus();
    }
    if (first && !pin) {
      pin = { entry: first, node: askCard(first) };
      pinned.append(pin.node);
      byId('live').textContent = `Permission needed: ${visible(first.title)}`;
    }
    if (pin) pin.node.querySelector('.count').textContent = open.length > 1 ? `1 of ${open.length}` : '';
    pinned.hidden = !first;
    if (!first) byId('live').textContent = '';
    if (pin !== before) fit();
  }

  function drawChrome() {
    const [name, word] = state.ended ? ['ended', 'Ended'] : pin ? ['ask', 'Needs you']
      : state.busy ? ['working', 'Working'] : ['idle', 'Idle'];
    byId('state').title = word;
    byId('state').dataset.state = name;
    byId('state-word').textContent = word;

    const empty = byId('empty');
    const none = task === NO_TASK;
    empty.hidden = !inited || !!state.entries.length;
    byId('empty-text').textContent = none ? 'Pick a task in the Agent Board list, or make a new one.'
      : task.isReview ? `Ask ${task.agentLabel} what to look at in these changes.`
        : `Tell ${task.agentLabel} what to do in this task.`;
    byId('new-task').hidden = !none;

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
    inited = true;
    task = message.task || NO_TASK;
    key = message.key;
    vscode.setState({ chat: message.chat, drafts });
    state = transcript.create();
    views.clear();
    held.clear();
    pin = undefined;
    answered.clear();
    dirty.clear();
    log.replaceChildren();
    pinned.replaceChildren();
    const sideBar = message.place === 'sideBar';
    document.body.classList.toggle('sideBar', sideBar);
    document.body.classList.toggle('none', !message.task);
    byId('title').textContent = `${task.agentLabel}${sideBar && task.isReview ? ' review' : ''} · ${task.name}`;
    byId('title').title = byId('title').textContent;
    byId('branch').textContent = task.branch || '';
    byId('branch').title = task.branch || '';
    byId('review').hidden = !task.isReview;
    const action = (name) => document.querySelector(`[data-action="${name}"]`);
    action('handOver').hidden = task.isReview;
    action('workChat').hidden = !task.isReview;
    action('openInTab').hidden = !sideBar;
    const again = task.isReview ? 'Review again' : 'New conversation';
    action('newChat').title = again;
    action('newChat').setAttribute('aria-label', again);
    action('newChat').querySelector('.label').textContent = again;
    for (const event of message.events || []) receive(event);
    input.value = drafts[key] || '';
    fit();
    follow = true;
    jump.hidden = true;
    flush();
  }

  // ---------------------------------------------------------------- What the user does

  function fit() {
    input.style.height = 'auto';
    const style = getComputedStyle(input);
    const extra = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const line = parseFloat(style.lineHeight);
    // Ten lines, or 30% of the height if that is less, but always one. A question in a low view
    // needs the room more than a long draft does.
    const most = pin && innerHeight <= 420 ? line + extra
      : Math.max(line + extra, Math.min(line * 10 + extra, innerHeight * 0.3));
    input.style.height = `${Math.min(input.scrollHeight, most)}px`;
    input.style.overflowY = input.scrollHeight > most ? 'auto' : 'hidden';
  }

  function keepDraft(of, text) {
    if (text) drafts[of] = text;
    else delete drafts[of];
    vscode.setState({ ...vscode.getState(), drafts });
  }

  function edited() {
    keepDraft(key, input.value);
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
    } else if (data.type === 'notSent') {
      if (data.key !== key) {
        if (!drafts[data.key]) keepDraft(data.key, data.text);
      } else if (!input.value) {
        input.value = data.text;
        edited();
      }
    } else if (data.type === 'insert' && data.key === key) {
      input.setRangeText(data.text, input.selectionStart, input.selectionEnd, 'end');
      input.focus();
      edited();
    }
  });

  byId('new-task').addEventListener('click', () => post('action', { name: 'newTask' }));
  document.body.classList.add('none');
  fit();
  drawChrome();
  post('ready');
})();
