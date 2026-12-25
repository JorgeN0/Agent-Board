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
  const bar = byId('changes-bar');
  const sides = [byId('changes-all'), byId('changes-head')];
  const commit = byId('changes-commit');
  let shown; // { id, made, title, notes, lists: [all, not committed], head: which is shown }
  let before; // What had the focus.
  let chat; // The key of the chat on the page.

  const TEST_FOLDER = /(^|\/)(tests?|spec|__tests__)\//i;
  const TEST_NAME = /(\.(test|spec)\.[^/]*|_test\.[^/.]+|(^|\/)test_[^/]*\.py)$/i;
  const isTest = (path) => TEST_FOLDER.test(path) || TEST_NAME.test(path);
  const current = () => shown.lists[Number(shown.head)];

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

  /** "3 of 7 reviewed": only for the changes of one task, which can be ticked. */
  function count() {
    const files = [...current().rows.values()].filter((row) => row.tick);
    byId('changes-reviewed').hidden = !files.length;
    byId('changes-reviewed').textContent = `${files.filter((row) => row.tick.checked).length} of ${files.length} reviewed`;
  }

  function narrow() {
    const word = filter.value.trim().toLowerCase();
    for (const row of current().rows.values()) row.box.hidden = !row.text.includes(word);
    const { tests, heading } = current();
    if (heading) heading.hidden = tests.every((row) => row.box.hidden);
  }

  /** The rows of one of the two lists. `head`: what is not committed. */
  function rowsOf(files, head, id, notes) {
    const rows = new Map();
    for (const file of files) {
      const row = fileRow(file, () => tell('fileDiff', { id, path: file.path, ...(head && { head }) }),
        notes && { view: id, of: notes.of, label: () => notes.agent });
      if (shown.canReview && !file.note) addTick(row, file, head);
      rows.set(file.path, row);
    }
    return rows;
  }

  function addTick(row, file, head) {
    const label = ui.h('label', 'reviewed');
    const tick = ui.h('input');
    tick.type = 'checkbox';
    tick.setAttribute('aria-label', `Reviewed: ${visible(file.path)}`);
    // Only what was seen can be marked: it can be ticked once its lines are there.
    tick.checked = Boolean(file.reviewed);
    tick.disabled = !tick.checked;
    label.title = tick.disabled ? 'Open the file to review it' : 'Reviewed';
    label.append(tick, ui.h('span', 'word', 'Reviewed'));
    tick.addEventListener('change', () => {
      if (tick.checked) row.set(false);
      count();
      tell('reviewed', { id: shown.id, path: file.path, head, on: tick.checked });
    });
    row.tick = tick;
    row.box.classList.add('reviewable');
    row.box.insertBefore(label, row.box.lastChild);
  }

  function makeList(files, detail, head, id, notes) {
    const rows = rowsOf(files, head, id, notes);
    const tests = files.filter((file) => isTest(file.path)).map((file) => rows.get(file.path));
    const others = files.filter((file) => !isTest(file.path)).map((file) => rows.get(file.path));
    let heading;
    if (tests.length && others.length) {
      heading = ui.h('li', 'testshead');
      heading.append(ui.h('h3', 'muted', 'Tests'));
    }
    const ordered = heading ? [...others, heading, ...tests] : [...rows.values()];
    return { files, detail, rows, tests, heading, nodes: ordered.map((one) => one.box || one), first: ordered.find((one) => one.box && !one.tick?.checked) };
  }

  function draw() {
    const { nodes, detail, files, first } = current();
    sides.forEach((side, i) => side.setAttribute('aria-pressed', String(Boolean(i) === shown.head)));
    byId('changes-detail').textContent = visible(detail || (files.length ? '' : 'Nothing has changed.'));
    byId('changes-detail').hidden = !byId('changes-detail').textContent;
    filter.value = '';
    filter.hidden = files.length <= FILTER_ABOVE;
    list.replaceChildren(...nodes);
    narrow();
    count();
    if (!current().opened) first?.set(true);
    current().opened = true;
  }

  function show({ id, title, detail, files = [], notes, uncommitted }) {
    const made = JSON.stringify([title, detail, files, uncommitted]);
    if (shown?.id === id && shown.made === made) return;
    if (!shown) before = document.activeElement;
    // After a commit the same task is shown anew: stay on the list the user was looking at.
    const head = Boolean(shown?.head && shown.title === title && uncommitted?.files.length);
    shown = { id, made, title, head, canReview: Boolean(uncommitted) };
    shown.lists = [makeList(files, detail, false, id, notes)];
    if (uncommitted) shown.lists.push(makeList(uncommitted.files, uncommitted.detail, true, id, notes));
    byId('changes-title').textContent = visible(title || 'Changes');
    byId('changes-title').title = byId('changes-title').textContent;
    bar.hidden = !uncommitted;
    sides[0].textContent = `All changes ${files.length}`;
    sides[1].textContent = `Not committed ${uncommitted?.files.length || 0}`;
    commit.hidden = !uncommitted?.files.length;
    if (node.hidden) ui.enter(node, 16);
    node.hidden = false;
    for (const id of ['scroll', 'start']) byId(id).setAttribute('inert', '');
    byId('changes-back').focus();
    draw();
  }

  function fill(data) {
    const row = shown.lists[data.head ? 1 : 0]?.rows.get(data.path);
    if (!row) return;
    row.fill(data);
    if (!row.tick) return;
    row.tick.checked = Boolean(data.reviewed);
    row.tick.disabled = !data.reviewable;
    row.tick.parentNode.title = data.reviewable ? 'Reviewed' : 'These changes cannot be shown, so they cannot be marked';
    count();
  }

  function marked({ path, head, on }) {
    const row = shown.lists[head ? 1 : 0]?.rows.get(path);
    if (!row?.tick) return;
    row.tick.checked = on;
    if (on) {
      row.tick.disabled = false;
      row.set(false);
    }
    count();
  }

  sides.forEach((side, i) => side.addEventListener('click', () => {
    shown.head = Boolean(i);
    draw();
  }));
  commit.addEventListener('click', (event) => {
    if (!(event.detail > 1)) tell('commit', { id: shown.id });
  });
  filter.addEventListener('input', narrow);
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
    else if (data.type === 'fileDiff' && data.id === shown?.id) fill(data);
    else if (data.type === 'reviewed' && data.id === shown?.id) marked(data);
    else if (data.type === 'init') {
      if (data.key !== chat) close();
      chat = data.key;
    }
  });

  ui.changesOpen = () => Boolean(shown);
})();
