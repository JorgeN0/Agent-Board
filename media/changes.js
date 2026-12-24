'use strict';

// The files a task changed, over the conversation. The message box stays usable underneath.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, button, tell, visible, diffs, diffLines, disclosure } = ui;
  const FILTER_ABOVE = 50;
  const STATUS = { A: 'Added', M: 'Changed', D: 'Deleted' };

  const byId = (id) => document.getElementById(id);
  const node = byId('changes');
  const list = byId('changes-files');
  const filter = byId('changes-filter');
  let shown; // { id, made, files: path -> view }
  let before; // What had the focus.
  let chat; // The key of the chat on the page.

  function fileRow(file) {
    const box = h('li', 'changed');
    const toggle = button('quiet toggle');
    const status = h('span', `letter ${file.status}`, file.status);
    status.title = STATUS[file.status] || '';
    const counts = h('span', 'counts');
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
      tell('fileDiff', { id: shown.id, path: file.path });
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
        body.replaceChildren(lines.length
          ? diffs([{ path: file.path, diff }], false)
          : h('p', 'muted', visible(note || 'No lines changed.')));
        if (!lines.length) return;
        counts.replaceChildren(
          h('span', 'added', `+${lines.filter((l) => l[0] === '+').length}`),
          h('span', 'removed', `−${lines.filter((l) => l[0] === '-').length}`),
        );
      },
    };
  }

  function close() {
    if (!shown) return;
    shown = undefined;
    node.hidden = true;
    for (const id of ['scroll', 'start']) byId(id).removeAttribute('inert');
    list.replaceChildren();
    if (before && document.body.contains(before)) before.focus();
  }

  function back() {
    const { id } = shown;
    close();
    tell('changesClosed', { id });
  }

  function show({ id, title, detail, files = [] }) {
    const made = JSON.stringify([title, detail, files]);
    if (shown?.id === id && shown.made === made) return;
    if (!shown) before = document.activeElement;
    shown = { id, made, files: new Map() };
    byId('changes-title').textContent = visible(title || 'Changes');
    byId('changes-title').title = byId('changes-title').textContent;
    byId('changes-detail').textContent = visible(detail || (files.length ? '' : 'Nothing has changed.'));
    byId('changes-detail').hidden = !byId('changes-detail').textContent;
    filter.value = '';
    filter.hidden = files.length <= FILTER_ABOVE;
    list.replaceChildren(...files.map((file) => {
      const view = fileRow(file);
      shown.files.set(file.path, view);
      return view.box;
    }));
    node.hidden = false;
    for (const id of ['scroll', 'start']) byId(id).setAttribute('inert', '');
    byId('changes-back').focus();
    shown.files.get(files[0]?.path)?.set(true);
  }

  filter.addEventListener('input', () => {
    const word = filter.value.trim().toLowerCase();
    for (const view of shown.files.values()) view.box.hidden = !view.text.includes(word);
  });
  byId('changes-back').addEventListener('click', back);
  byId('changes-open').addEventListener('click', () => tell('openDiffs', { id: shown.id }));
  // Loaded before the chat: Escape goes back, and does not stop the agent.
  document.addEventListener('keydown', (event) => {
    if (!shown || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.repeat) back();
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'changes') show(data);
    else if (data.type === 'fileDiff' && data.id === shown?.id) shown.files.get(data.path)?.fill(data);
    else if (data.type === 'init') {
      if (data.key !== chat) close();
      chat = data.key;
    }
  });

  ui.changesOpen = () => Boolean(shown);
})();
