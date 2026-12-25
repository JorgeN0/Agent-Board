'use strict';

// The list of tasks on the home page.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, button, iconButton, tell, menu, visible, arrange } = ui;
  const STATE = { needs: 'Needs you', working: 'Working', ready: 'Ready for review', idle: 'Idle', done: 'Done' };

  const byId = (id) => document.getElementById(id);
  const section = byId('tasks');
  const list = byId('tasklist');
  const rows = new Map(); // id -> { node, line, main, more, now, about, task, made }
  const groupNodes = new Map(); // id -> { node, title, items }
  let cameFrom; // The task that was opened by keyboard: its row gets the focus back.
  let ordered = []; // The tasks, as the list has them.
  let isDrawn = false;
  const watchers = [];
  const MOVING = 40; // With more rows than this nothing glides.

  const board = (name, id) => tell('board', { name, ...(id !== undefined && { id }) });

  const dot = (state) => {
    const node = h('span', `taskdot ${Object.hasOwn(STATE, state) ? state : 'idle'}`);
    node.title = STATE[state] || '';
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', node.title);
    return node;
  };

  function commands(task) {
    const item = (label, name) => ({ label, run: () => board(name, task.id) });
    return [
      { items: [
        item('Changes', 'reviewChanges'),
        item('Hand over for review', 'handOver'),
        item('Run checks', 'runChecks'),
        item('Run app', 'runApp'),
        ...(task.busy ? [item('Stop', 'stop')] : []),
      ] },
      { items: [
        item('Rename…', 'rename'),
        task.pinned ? item('Unpin', 'unpin') : item('Pin to the top', 'pin'),
        ...(task.unread ? [] : [item('Mark as unread', 'markUnread')]),
        task.done ? item('Restore', 'restore') : item('Mark as done', 'markDone'),
        item('Compare with…', 'compare'),
        item('Finish task…', 'finish'),
        ...(task.merged ? [item('Remove folder and branch…', 'removeTask')] : []),
      ] },
      { title: 'Elsewhere', items: [
        item('Open a terminal here', 'openTerminal'),
        item('Open the folder in a new window', 'openFolder'),
      ] },
    ];
  }

  function row(id) {
    let view = rows.get(id);
    if (view) return view;
    const node = h('li', 'taskrow');
    const line = h('div', 'taskline');
    const main = button('quiet taskmain', undefined, () => {});
    main.addEventListener('click', (event) => {
      cameFrom = event.detail ? undefined : id; // A click of the mouse counts its presses.
      ui.opening = id;
      board('openAgent', id);
    });
    const more = iconButton('more', 'More for this task', () => menu(more, node, `Commands for ${view.task.name}`, commands(view.task)));
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    line.append(main, more);
    node.append(line);
    view = { node, line, main, more, now: h('span', 'tasknow'), about: h('span', 'taskdetail muted') };
    rows.set(id, view);
    return view;
  }

  /**
   * The task with what is shown of its `live`, which comes with `tasks` and alone with `live`. Between
   * two lives the last line stays (`before`): only `tasks` takes it away, so that a row does not jump.
   */
  function withLive(task, live, before) {
    const next = { ...live };
    if (!next.line && before?.line) Object.assign(next, { line: before.line, kind: before.kind });
    return { ...task, live: next };
  }

  function drawRow(view, task) {
    const isNew = !view.task;
    view.task = task;
    const { live, ...rest } = task;
    const made = JSON.stringify(rest);
    if (made !== view.made) {
      view.made = made;
      const top = h('span', 'tasktop');
      top.append(dot(task.state), h('span', 'taskname', visible(task.name || '')));
      if (task.pinned) {
        const pin = h('span', 'pinmark');
        pin.title = 'Pinned';
        pin.append(icon('pin'), h('span', 'sr', 'Pinned'));
        top.append(pin);
      }
      if (task.unread) {
        const mark = h('span', 'newmark');
        mark.title = 'New';
        mark.append(h('span', 'sr', 'New'));
        top.append(mark);
      }
      const who = h('span', 'taskagent muted');
      if (task.agent) who.append(ui.mark(task.agent, task.agentLabel));
      who.append(h('span', 'agentword', visible(task.agentLabel || '')));
      top.append(who);
      view.main.replaceChildren(top, view.now, view.about);
      view.main.title = visible([].concat(task.hint || task.branch || '').join('\n'));
      view.line.classList.toggle('current', !!task.current);
      view.line.dataset.state = task.state || '';
      view.more.setAttribute('aria-label', `More for ${visible(task.name || '')}`);
    }
    drawNow(view, live.line, isNew);
    drawAbout(view, task);
  }

  /** What the agent does now. New words slide in; the row around them stays as it is. */
  function drawNow(view, line, isNew) {
    const text = line ? visible(String(line)).replace(/\s+/g, ' ') : '';
    view.now.hidden = !text;
    if (view.now.textContent === text) return;
    view.now.textContent = text;
    view.now.title = text;
    if (text && !isNew && !ui.still()) view.now.animate?.([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 180, easing: 'ease-out' });
  }

  /** The last line: the model and how hard it thinks, what else goes on, and the details of the task. */
  function drawAbout(view, { live, team, also, detail }) {
    const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);
    const [helpers, queued] = [count(live.helpers), count(live.queued)];
    const parts = [
      [live.model && visible(String(live.model)), live.effort && ui.effortName(String(live.effort))].filter(Boolean).join(' · '),
      helpers && `${helpers} ${helpers === 1 ? 'helper' : 'helpers'}`,
      queued && `${queued} waiting`,
      // Its place in a team and the files it shares come first: the end of the line is what gets cut off.
      team && visible(team),
      also && visible(also),
      detail && visible(detail),
    ];
    const made = JSON.stringify(parts);
    if (made === view.aboutMade) return;
    view.aboutMade = made;
    if (also) {
      const mark = h('span', 'alsomark');
      mark.append(icon('warning'), parts[4]);
      parts[4] = mark;
    }
    view.about.replaceChildren(...parts.filter(Boolean).flatMap((part, i) => (i ? [' · ', part] : [part])));
  }

  function group({ id, title }) {
    let view = groupNodes.get(id);
    if (!view) {
      const node = h('div', 'taskgroup');
      const heading = h('h3', 'muted');
      const items = h('ul');
      node.append(heading, items);
      view = { node, heading, items };
      groupNodes.set(id, view);
    }
    view.heading.textContent = visible(title || '');
    return view;
  }

  // What can move: the rows and the headings of their groups, without what the search hides.
  const moving = () => [...list.querySelectorAll('h3'), ...list.querySelectorAll('.taskrow')]
    .filter((node) => !node.hidden && !node.parentNode.hidden);

  // The search: it only hides rows of this page, and nothing of it is kept or sent.
  const find = byId('tasks-find');
  const box = byId('tasks-filter');
  const none = byId('tasks-none');

  /** Shows the tasks whose name, branch, agent or live line has every typed word. */
  function filter() {
    const words = box.hidden ? [] : box.value.toLowerCase().split(/\s+/).filter(Boolean);
    let matches = 0;
    for (const { node, task } of rows.values()) {
      const said = visible([task.name, task.branch, task.agentLabel, task.live?.line].filter(Boolean).join('\n')).toLowerCase();
      node.hidden = !words.every((word) => said.includes(word));
      if (!node.hidden) matches += 1;
      else if (node.querySelector('[aria-expanded="true"]')) ui.closeMenu();
    }
    for (const { node, items } of groupNodes.values()) node.hidden = [...items.children].every((item) => item.hidden);
    none.hidden = !words.length || !!matches || !rows.size;
  }

  /** The focus must not stay on a row the search has just hidden. */
  function keepFocus(had) {
    if ([...rows.values()].some((view) => view.node.hidden && view.node.contains(had))) box.focus();
  }

  function search(isOpen) {
    box.hidden = !isOpen;
    if (!isOpen) box.value = '';
    find.setAttribute('aria-expanded', String(isOpen));
    filter();
    (isOpen ? box : find).focus();
  }

  function leaveSearch(event) {
    if (event.key !== 'Escape' || box.hidden || event.defaultPrevented || event.isComposing) return false;
    event.preventDefault();
    search(false);
    return true;
  }

  find.addEventListener('click', () => search(box.hidden));
  box.addEventListener('input', filter);
  box.addEventListener('keydown', (event) => {
    if (leaveSearch(event) || event.key !== 'ArrowDown') return;
    event.preventDefault();
    [...rows.values()].filter((view) => !view.node.hidden)
      .sort((a, b) => ordered.indexOf(a.task.id) - ordered.indexOf(b.task.id))[0]?.main.focus();
  });

  function changed() {
    for (const watch of watchers) watch(ordered.map((id) => rows.get(id).task));
  }

  function drawList(groups, message) {
    const had = document.activeElement;
    const shown = new Set();
    const count = groups.reduce((sum, g) => sum + (g.tasks?.length || 0), 0);
    ui.glide(moving, () => {
      const views = groups.filter((g) => g.tasks?.length).map((data) => {
        const view = group(data);
        arrange(view.items, data.tasks.map((task) => {
          const one = row(task.id);
          drawRow(one, withLive(task, task.live));
          shown.add(task.id);
          return one.node;
        }));
        return view.node;
      });
      for (const [id, view] of rows) {
        if (shown.has(id)) continue;
        if (view.node.contains(had)) byId('tasks-more').focus();
        if (view.more.getAttribute('aria-expanded') === 'true') ui.closeMenu();
        rows.delete(id);
      }
      const empty = byId('tasks-message');
      empty.textContent = visible(message || '');
      empty.hidden = !message;
      byId('welcome').hidden = !!message || !!views.length;
      arrange(list, message ? [] : views);
      filter();
    }, !isDrawn || count > MOVING);
    isDrawn = true;
    ordered = message ? [] : [...shown];
    // Moving a node takes the focus from it.
    if (had !== document.activeElement && had && section.contains(had)) had.focus();
    keepFocus(had);
    ui.opening = undefined;
    changed();
  }

  /** The news of what some agents do now. */
  function drawLive(news) {
    const had = document.activeElement;
    ui.glide(moving, () => {
      for (const { id, live } of news) {
        const view = rows.get(id);
        if (view) drawRow(view, withLive(view.task, live, view.task.live));
      }
      filter();
    }, rows.size > MOVING);
    keepFocus(had);
    changed();
  }

  /** Arrows move up and down the list. Enter and a click open. */
  function arrows(event, all, back, on) {
    const at = all.indexOf(document.activeElement);
    if (at < 0) return false;
    const to = { [back]: at - 1, [on]: at + 1, Home: 0, End: all.length - 1 }[event.key];
    if (to === undefined) return false;
    event.preventDefault();
    all[(to + all.length) % all.length].focus();
    return true;
  }

  list.addEventListener('keydown', (event) => {
    if (leaveSearch(event)) return;
    const mains = [...list.querySelectorAll('.taskmain')].filter((main) => !main.parentNode.parentNode.hidden);
    if (arrows(event, mains, 'ArrowUp', 'ArrowDown')) return;
    const view = [...rows.values()].find((one) => one.main === event.target || one.more === event.target);
    const to = view && { ArrowRight: view.more, ArrowLeft: view.main }[event.key];
    if (!to) return;
    event.preventDefault();
    to.focus();
  });
  const listMenu = byId('tasks-more');
  listMenu.addEventListener('click', () => menu(listMenu, listMenu.parentNode, 'For the list', [{ items: [
    { label: 'Refresh the list', run: () => board('refresh') },
    { label: 'Checks…', run: () => board('checksCommand') },
    { label: 'Run app: the command…', run: () => board('appCommand') },
    { label: 'Setup of new tasks…', run: () => board('setupCommand') },
    { label: 'Clean up finished tasks…', run: () => board('cleanUp') },
    { label: 'Plan usage', run: () => board('usage') },
    { label: 'Connect AI models', run: () => ui.openConnect() },
  ] }]));

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'tasks') drawList(data.groups || [], data.message);
    else if (data.type === 'live') drawLive(data.tasks || []);
  });

  ui.dot = dot;
  /** `watch(tasks)` is called with all tasks of the list whenever one of them has changed. */
  ui.onTasks = (watch) => watchers.push(watch);

  /** False when the focus belongs somewhere else. */
  ui.focusTask = () => {
    const view = rows.get(cameFrom);
    cameFrom = undefined;
    if (!view || view.node.hidden) return false;
    view.main.focus({ preventScroll: true });
    return true;
  };
})();
