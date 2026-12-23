'use strict';

// One entry of the conversation: a message, an answer, a step, a to-do list or a note.

(() => {
  const ui = window.AgentBoardUI;
  const {
    h, icon, button, post, ICONS, visible, pathButton, setText, patch, renderMarkdown, diffLines, diffs, warnings,
    disclosure, copyButton,
  } = ui;
  const OPEN_DIFF_LINES = 20;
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

  const undone = new Set(); // Copies already asked back, however often the page is drawn again.

  function lineView(entry) {
    const node = h('div', 'note');
    if (entry.type === 'notice') {
      node.classList.add(entry.level);
      const word = { warning: 'Warning: ', error: 'Error: ' }[entry.level] || '';
      node.textContent = word + entry.text;
      if (entry.undo && !undone.has(entry.undo)) {
        const back = button('secondary undoundo', 'Undo the undo', () => {
          undone.add(entry.undo);
          post('undo', { id: entry.undo });
          back.remove();
        });
        node.append(' ', back);
      }
    } else if (entry.type === 'turn') {
      node.classList.add(entry.status === 'failed' ? 'error' : 'mark');
      node.textContent = entry.status === 'failed' ? `The turn failed${entry.error ? `: ${entry.error}` : '.'}` : 'Stopped';
    } else {
      node.classList.add(entry.error ? 'error' : 'mark');
      node.textContent = entry.error ? `Conversation ended: ${entry.error}` : 'Conversation ended';
    }
    return { node, update() {} };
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
        bubble.replaceChildren(h('span', 'words', entry.text));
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
          button('quiet undo', 'Undo the files to before this message', () => post('undo', { id: entry.id })),
          button('quiet since', 'Changes since this message', () => post('changesSince', { id: entry.id })),
        );
      },
    };
  }

  function answerView(entry) {
    const node = h('div', 'reply');
    const text = h('div', 'answer');
    const actions = h('div', 'msgactions');
    const send = button('quiet toother', undefined, () => post('toOther', { text: entry.text || '' }));
    actions.append(copyButton('quiet copyanswer', () => entry.text || ''), send);
    node.append(text, actions);
    return {
      node,
      update() {
        setText(send, `Send to ${ui.otherLabel()}`);
        renderMarkdown(text, entry.text || '');
      },
    };
  }

  ui.createView = (entry) => {
    const make = {
      user: userView, text: answerView, thinking: thinkingView, tool: toolView, plan: planView, ask: ui.askView,
    }[entry.type] || lineView;
    return make(entry);
  };
})();
