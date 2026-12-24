'use strict';

// Markdown, diffs and the other pieces that show what an agent wrote.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, button, post } = ui;
  const markdown = window.AgentBoardMarkdown;
  const held = new Map(); // node -> the text it gets when the selection in it is gone
  const MAX_DIFF_LINES = 600;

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

  function copyButton(className, text) {
    const copy = button(className, 'Copy', async () => {
      try {
        await navigator.clipboard.writeText(text());
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Could not copy';
      }
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    });
    return copy;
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
    const copy = copyButton('quiet copy', () => code.textContent);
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

  const diffLines = (diff) => (diff ? diff.replace(/\n$/, '').split('\n') : []);

  /**
   * `whole` shows every line: what the user is asked to allow must all be there. `numbered` marks each
   * line with its number in the file, a removed line with the one it had before. With `noted` the
   * numbered lines can be picked, to write a note on one.
   */
  function diffs(files, withPaths, whole, numbered, noted) {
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
        let old = 1;
        let now = 1;
        const add = (some) => {
          for (const line of some) {
            const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line.startsWith('@@') ? 'hunk' : '';
            const node = h('span', `line ${kind}`, visible(line.replace(/\r$/, '')) || ' ');
            const hunk = numbered && kind === 'hunk' && /^@@ -(\d+)\S* \+(\d+)/.exec(line);
            if (hunk) [old, now] = [Number(hunk[1]), Number(hunk[2])];
            else if (numbered) {
              node.dataset.line = String(kind === 'del' ? old : now);
              if (noted) {
                node.tabIndex = -1;
                node.setAttribute('role', 'button');
                const what = { add: 'Added line', del: 'Removed line' }[kind] || 'Line';
                node.setAttribute('aria-label', `${what} ${node.dataset.line}: ${node.textContent.slice(1)}`);
              }
              if (kind !== 'add') old += 1;
              if (kind !== 'del') now += 1;
            }
            code.append(node);
          }
        };
        add(whole ? lines : lines.slice(0, MAX_DIFF_LINES));
        pre.append(code);
        box.append(pre);
        if (!whole && lines.length > MAX_DIFF_LINES) {
          const rest = button('quiet showall', `Show all ${lines.length} lines`, () => {
            add(lines.slice(MAX_DIFF_LINES));
            rest.remove();
          });
          box.append(rest);
        }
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
      ui.holdStill(); // What was clicked should stay where it is.
      set(body.hidden);
    });
    return set;
  }

  const STATUS = { A: 'Added', M: 'Changed', D: 'Deleted' };

  /**
   * A changed file as a row that unfolds to its changed lines. `load` asks the host for them, the first
   * time it is opened; `fill` takes the answer. `added` and `removed` are shown if the file says them.
   * With `notes` (see notes.js) a line can get a note.
   */
  function fileRow(file, load, notes) {
    const box = h('li', 'changed');
    const toggle = button('quiet toggle');
    const status = h('span', `letter ${file.status}`, file.status);
    status.title = STATUS[file.status] || '';
    const counts = h('span', 'counts');
    const count = (added, removed) => counts.replaceChildren(h('span', 'added', `+${added}`), h('span', 'removed', `−${removed}`));
    const isCounted = file.added !== undefined && !file.note;
    if (isCounted) count(file.added, file.removed);
    const body = h('div', 'filebody');
    toggle.append(icon('chevron'), status, h('span', 'sr', STATUS[file.status] || ''),
      h('span', 'filepath', visible(file.path)), counts);
    toggle.title = visible(file.path);
    box.append(toggle, body);
    let asked = false;
    const open = () => {
      if (asked || file.note) return;
      asked = true;
      body.append(h('p', 'muted', 'Loading…'));
      load();
    };
    if (file.note) body.append(h('p', 'muted', visible(file.note)));
    const set = disclosure(toggle, body, open);
    set(false);
    return {
      box,
      set,
      text: String(file.path).toLowerCase(),
      fill({ diff, note }) {
        const lines = diffLines(diff);
        const shown = lines.length
          ? diffs([{ path: file.path, diff }], false, false, true, !!notes)
          : h('p', 'muted', visible(note || 'No lines changed.'));
        if (lines.length && notes) ui.takeNotes(shown, { ...notes, path: file.path });
        body.replaceChildren(shown);
        if (lines.length && note) body.append(h('p', 'muted', visible(note)));
        if (lines.length && !isCounted) {
          count(lines.filter((l) => l[0] === '+').length, lines.filter((l) => l[0] === '-').length);
        }
      },
    };
  }

  Object.assign(ui, {
    fileRow,
    visible, pathButton, setText, patch, renderMarkdown, diffLines, diffs, warnings, disclosure, copyButton,
    forgetHeld: () => held.clear(),
  });
})();
