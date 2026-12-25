'use strict';

// One entry of the conversation: a message, an answer, a step, a to-do list or a note.

(() => {
  const ui = window.AgentBoardUI;
  const {
    h, icon, button, iconButton, post, ICONS, visible, pathButton, setText, patch, renderMarkdown, diffLines, diffs, warnings,
    disclosure, fileRow,
  } = ui;
  const OPEN_DIFF_LINES = 20;
  const OPEN_CARD_LINES = 80; // Small changes of an answer are open from the start, up to this many lines.
  const AROUND = 6; // The unchanged lines that are shown around a change.
  const IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,/;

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
        // Reading the position lays out the whole page: with many steps, opening a chat took half a
        // minute. A closed step has no position to keep.
        const atEnd = !body.hidden && output.scrollHeight - output.scrollTop - output.clientHeight < 8;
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

  const rows = new Map(); // card and path -> its row, which waits for the lines
  window.addEventListener('message', ({ data }) => {
    if (data.type === 'init') rows.clear();
    else if (data.type === 'turnDiff' && data.key === ui.key) rows.get(JSON.stringify([data.id, data.path]))?.fill(data);
  });

  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

  /** What one answer changed. It is made once: what the user unfolds stays. */
  function changesView(entry) {
    const node = h('section', 'turnchanges');
    const { files = [], more = 0, added, removed } = entry;
    const head = h('div', 'cardtotal');
    const title = `${plural(files.length + more, 'file')} changed`;
    const shown = [h('strong', '', title), h('span', 'added', `+${added}`), h('span', 'removed', `−${removed}`)];
    for (const part of shown) part.setAttribute('aria-hidden', 'true');
    head.append(...shown, h('span', 'sr', `${title}, ${plural(added, 'line')} added, ${removed} removed`));
    const list = h('ul');
    const small = [];
    let lines = 0;
    for (const file of files) {
      const row = fileRow(file, () => post('turnDiff', { id: entry.id, path: file.path }), { id: entry.id, label: () => ui.agentLabel() });
      rows.set(JSON.stringify([entry.id, file.path]), row);
      list.append(row.box);
      if (file.note) continue;
      lines += file.added + file.removed + AROUND;
      if (lines < OPEN_CARD_LINES) small.push(row);
    }
    const actions = h('div', 'choices');
    const undo = button('secondary', 'Undo', () => post('undo', { id: entry.message }));
    undo.title = 'Change the files back to how they were before this answer';
    actions.append(button('secondary', 'All changes of this task', () => post('action', { name: 'reviewChanges' })), undo);
    node.append(head, list, ...(more ? [h('p', 'muted', `and ${plural(more, 'more file')}, not listed here`)] : []), actions);
    const open = () => small.forEach((row) => row.set(true));
    // Only a card that comes into view reads its files: a long conversation has many.
    if (window.IntersectionObserver) {
      const seen = new window.IntersectionObserver((found) => {
        if (!found.some((one) => one.isIntersecting)) return;
        seen.disconnect();
        open();
      }, { rootMargin: '200px' });
      seen.observe(node);
    } else open();
    return { node, update() {} };
  }

  let latestUndo; // Only the last undo can be taken back.

  function lineView(entry) {
    const node = h('div', 'note');
    if (entry.type === 'agent') {
      node.classList.add('mark');
      node.classList.add('handover');
      node.setAttribute('role', 'heading'); // What follows is the new agent's.
      node.setAttribute('aria-level', '3');
      node.textContent = visible(entry.text || '');
    } else if (entry.type === 'notice') {
      node.classList.add(entry.level);
      const word = { warning: 'Warning: ', error: 'Error: ' }[entry.level] || '';
      node.textContent = word + entry.text;
      if (entry.undo) {
        latestUndo?.remove();
        // It stays when pressed: the user may still say no.
        latestUndo = button('secondary undoundo', 'Get the files back', () => post('undo', { id: entry.undo }));
        node.append(' ', latestUndo);
      }
    } else if (entry.type === 'turn') {
      node.classList.add(entry.status === 'failed' ? 'error' : 'mark');
      node.textContent = entry.status === 'failed' ? `The turn failed${entry.error ? `: ${entry.error}` : '.'}` : 'Stopped';
    } else {
      node.classList.add(entry.error ? 'error' : 'mark');
      node.textContent = entry.error ? `Conversation ended: ${entry.error}` : 'Conversation ended';
      // Only the side bar can show the page where one signs in.
      if (entry.signIn?.length && document.body.classList.contains('sideBar')) {
        node.classList.add('signin');
        node.append(button('secondary', 'Connect AI models', () => ui.openConnect()));
      }
    }
    return { node, update() {} };
  }

  /** The agent summed up the conversation, to make room: a quiet line across it. */
  function compactView(entry) {
    const node = h('div', 'note mark compaction');
    const room = (used) => `${Math.round(Math.min(1, Math.max(0, 1 - used / entry.size)) * 100)}%`;
    return {
      node,
      update() {
        const { status, auto, error, before, after, size } = entry;
        const done = auto ? `${ui.writerOf(entry)} summed up the conversation by itself, because it was full`
          : 'The conversation was summed up to make room';
        setText(node, visible({
          running: 'Summing up the conversation to make room…',
          done: [before, after, size].every(Number.isFinite) ? `${done} · room left: ${room(before)} → ${room(after)}` : done,
          failed: `The conversation could not be summed up${error ? `: ${error}` : ''}`,
          stopped: 'Summing up was stopped',
        }[status] || ''));
      },
    };
  }

  const CHECK = { running: 'Running…', passed: 'Passed', failed: 'Failed', stopped: 'Stopped' };
  const GIVEN = 4000; // Characters from the end of the output that go into the message.

  /** A message for the agent about a command that failed, with what it printed in fences it cannot close. */
  function failure({ kind, command, note, output }) {
    const parts = [command, (output || '').slice(-GIVEN)].map((text) => visible(text).replace(/\n$/, ''));
    // A fence longer than any run of backticks inside cannot be closed by it.
    const fence = '`'.repeat(Math.max(3, ...(parts.join('\n').match(/`+/g) || []).map((run) => run.length + 1)));
    const fenced = (text) => `${fence}\n${text}\n${fence}`;
    const what = { setup: 'The setup command', app: 'My app' }[kind] || 'My checks';
    return `${what} failed in this task. Please find out why and fix it.\n\nCommand:\n${fenced(parts[0])}\n\n`
      + `${visible(note || '')}\nThe end of the output:\n${fenced(parts[1])}\n`;
  }

  /** A command of the user that runs or ran in the folder. What it printed is only ever text. */
  function checkView(entry) {
    const node = h('section', 'check');
    const head = h('div', 'cardhead');
    const title = h('strong');
    const state = h('span', 'outcome');
    const command = h('pre', 'command');
    const note = h('p', 'muted');
    const toggle = button('quiet toggle');
    const output = h('pre', 'output');
    const choices = h('div', 'choices');
    command.tabIndex = 0;
    output.tabIndex = 0;
    toggle.append(icon('chevron'), h('span', '', 'Output'));
    head.append(icon('command'), title, state);
    node.append(head, command, note, toggle, output, choices);
    const isApp = entry.kind === 'app'; // It goes on, so its output is open and the end of it is in view.
    disclosure(toggle, output)(isApp);
    // Kept while the app runs: a button that is made again would lose the focus.
    const open = button('secondary', 'Open page', () => post('openApp', { url: entry.url }));
    const lasted = (seconds) => (seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`);
    let clock;
    let shown;
    return {
      node,
      update() {
        const { kind, status, seconds } = entry;
        title.textContent = { setup: 'Setup', app: 'App' }[kind] || 'Checks';
        state.dataset.status = status;
        const word = isApp && status === 'passed' ? 'Ended' : CHECK[status] || '';
        const say = (took) => { state.textContent = `${word}${status === 'running' && !isApp ? '' : ` · ${lasted(took)}`}`; };
        say(seconds);
        clearTimeout(clock);
        if (isApp && status === 'running') {
          const from = Date.now() - seconds * 1000; // It can print nothing for a long time.
          const tick = () => {
            if (node.isConnected === false) return; // Another chat is shown.
            say(Math.round((Date.now() - from) / 1000));
            clock = setTimeout(tick, 1000);
          };
          clock = setTimeout(tick, 1000);
        }
        const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 8;
        setText(command, visible(entry.command || ''));
        setText(note, visible(entry.note || ''));
        setText(output, visible(entry.output || '', /\p{Bidi_Control}/gu));
        toggle.hidden = !entry.output;
        output.hidden = !entry.output || toggle.getAttribute('aria-expanded') !== 'true';
        if (isApp && atEnd) output.scrollTop = output.scrollHeight;
        open.hidden = !entry.url;
        if (entry.url) name(open, `Open ${visible(entry.url)} in your browser`);
        const label = ui.agentLabel();
        if (shown === `${status}\n${label}`) return;
        shown = `${status}\n${label}`;
        const give = status === 'failed' ? [button('secondary', `Give this to ${label}`, () => ui.give(failure(entry)))] : [];
        choices.replaceChildren(...(status === 'running'
          ? [button('secondary', 'Stop', () => post('action', { name: isApp ? 'stopApp' : 'stopChecks' })), ...(isApp ? [open] : [])]
          : [...give, ...(isApp ? [button('secondary', 'Run again', () => post('action', { name: 'runApp' }))] : [])]));
      },
    };
  }

  function userView(entry) {
    const node = h('div', 'message');
    const bubble = h('div', 'user');
    const actions = h('div', 'msgactions');
    node.append(bubble, actions);
    let made;
    return {
      node,
      update() {
        const next = JSON.stringify([entry.text, entry.checkpoint, entry.images?.length]);
        if (next === made) return;
        made = next;
        node.classList.toggle('has-actions', !!entry.checkpoint && entry.id !== undefined);
        // Not typed by the user: a team sends its own messages.
        bubble.replaceChildren(...(entry.team ? [h('span', 'fromteam muted', 'Sent by the team')] : []), h('span', 'words', entry.text));
        const images = (entry.images || []).filter((image) => IMAGE.test(image.src));
        if (images.length) {
          const thumbs = h('div', 'thumbs');
          for (const image of images) {
            const img = h('img');
            img.src = image.src;
            img.alt = image.name || 'Attached image';
            thumbs.append(img);
          }
          bubble.append(thumbs);
        }
        actions.replaceChildren();
        if (!entry.checkpoint || entry.id === undefined) return;
        actions.append(
          iconButton('undo', 'Undo the files to before this message', () => post('undo', { id: entry.id }), 'quiet small undo'),
          iconButton('changes', 'Changes since this message', () => post('changesSince', { id: entry.id }), 'quiet small since'),
        );
      },
    };
  }

  function answerView(entry) {
    const node = h('div', 'reply');
    const text = h('div', 'answer');
    const actions = h('div', 'msgactions');
    const copy = iconButton('copy', 'Copy', async () => {
      let done = 'Copied';
      try {
        await navigator.clipboard.writeText(entry.text || '');
      } catch {
        done = 'Could not copy';
      }
      name(copy, done, done === 'Copied' ? 'check' : 'warning');
      setTimeout(() => name(copy, 'Copy', 'copy'), 1500);
    }, 'quiet small copyanswer');
    const send = iconButton('pass', 'Send', () => post('toOther', { text: entry.text || '' }), 'quiet small toother');
    actions.append(copy, send);
    node.append(text, actions);
    return {
      node,
      update() {
        name(send, `Send to ${ui.otherLabel()}`);
        renderMarkdown(text, entry.text || '');
      },
    };
  }

  function name(control, label, picture) {
    control.title = label;
    control.setAttribute('aria-label', label);
    if (picture) control.replaceChildren(icon(picture));
  }

  /** The card of the app of this task. It is not part of the conversation: each chat of the task has it. */
  ui.appCard = (box) => {
    let card;
    return (app) => {
      if (!app) {
        card = undefined;
        return box.replaceChildren();
      }
      if (card?.entry.id !== app.id) {
        const entry = { ...app, type: 'check', kind: 'app' };
        card = { entry, view: checkView(entry) };
        box.replaceChildren(card.view.node);
      } else Object.assign(card.entry, app);
      card.view.update();
    };
  };

  ui.createView = (entry) => {
    const make = {
      user: userView, text: answerView, thinking: thinkingView, tool: toolView, plan: planView, ask: ui.askView,
      compact: compactView, check: checkView, changes: changesView,
    }[entry.type] || lineView;
    return make(entry);
  };
})();
