'use strict';

// The files a task changed, over the conversation. The message box stays usable underneath.

(() => {
  const ui = window.AgentBoardUI;
  const { tell, visible, fileRow } = ui;
  const FILTER_ABOVE = 50;

  const byId = (id) => document.getElementById(id);
  const node = byId('changes');
  const list = byId('changes-files');
  const filter = byId('changes-filter');
  let shown; // { id, made, files: path -> view }
  let before; // What had the focus.
  let chat; // The key of the chat on the page.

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
    ui.uncovered();
    tell('changesClosed', { id });
  }

  function show({ id, title, detail, files = [], notes }) {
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
      const view = fileRow(file, () => tell('fileDiff', { id: shown.id, path: file.path }),
        notes && { view: id, of: notes.of, label: () => notes.agent });
      shown.files.set(file.path, view);
      return view.box;
    }));
    if (node.hidden) ui.enter(node, 16);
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
