'use strict';

// The list of tasks: in full on the start page, and as a row of tabs above a chat.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, button, iconButton, tell, menu, visible } = ui;
  const STATE = { needs: 'Needs you', working: 'Working', ready: 'Ready for review', idle: 'Idle', done: 'Done' };

  const byId = (id) => document.getElementById(id);
  const section = byId('tasks');
  const list = byId('tasklist');
  const tabs = byId('tabs');
  const rows = new Map(); // id -> { node, main, more, task, made }
  const tabNodes = new Map(); // id -> { node, task, made }
  const groupNodes = new Map(); // id -> { node, title, items }
  let current;

  const board = (name, id) => tell('board', { name, ...(id !== undefined && { id }) });

  /** Puts `nodes` in `parent` in this order, moving as little as possible. */
  function arrange(parent, nodes) {
    nodes.forEach((node, i) => {
      if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] || null);
    });
    while (parent.childNodes.length > nodes.length) parent.lastChild.remove();
  }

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
    const main = button('quiet taskmain', undefined, () => board('openAgent', id));
    const more = iconButton('more', 'More for this task', () => menu(more, node, `Commands for ${view.task.name}`, commands(view.task)));
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    line.append(main, more);
    node.append(line);
    view = { node, main, more };
    rows.set(id, view);
    return view;
  }

  function drawRow(view, task) {
    view.task = task;
    const made = JSON.stringify(task);
    if (made === view.made) return;
    view.made = made;
    const top = h('span', 'tasktop');
    top.append(dot(task.state), h('span', 'taskname', visible(task.name || '')));
    if (task.pinned) {
      const pin = h('span', 'pinmark');
      pin.title = 'Pinned';
      pin.append(icon('pin'), h('span', 'sr', 'Pinned'));
      top.append(pin);
    }
    if (task.unread) top.append(h('span', 'newmark', 'New'));
    top.append(h('span', 'taskagent muted', visible(task.agentLabel || '')));
    view.main.replaceChildren(top, h('span', 'taskdetail muted', visible(task.detail || '')));
    view.main.title = visible(task.branch || '');
    view.main.classList.toggle('current', !!task.current);
    view.more.setAttribute('aria-label', `More for ${visible(task.name || '')}`);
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

  function drawList(groups, message) {
    const had = document.activeElement;
    const shown = new Set();
    const views = groups.filter((g) => g.tasks?.length).map((data) => {
      const view = group(data);
      arrange(view.items, data.tasks.map((task) => {
        const one = row(task.id);
        drawRow(one, task);
        shown.add(task.id);
        return one.node;
      }));
      return view.node;
    });
    for (const [id, view] of rows) {
      if (shown.has(id)) continue;
      if (view.node.contains(had)) byId('tasks-refresh').focus();
      if (view.more.getAttribute('aria-expanded') === 'true') ui.closeMenu();
      rows.delete(id);
    }
    const empty = byId('tasks-message');
    empty.textContent = visible(message || (views.length ? '' : 'No tasks yet.'));
    empty.hidden = !empty.textContent;
    arrange(list, message ? [] : views);
    // Moving a node takes the focus from it.
    if (had !== document.activeElement && had && section.contains(had)) had.focus();
  }

  function drawTabs(all) {
    const had = document.activeElement;
    const open = all.filter((task) => !task.done);
    const nodes = open.map((task) => {
      let view = tabNodes.get(task.id);
      if (!view) {
        const node = button('tab', undefined, () => board('openAgent', task.id));
        node.setAttribute('role', 'tab');
        node.setAttribute('aria-controls', 'scroll');
        view = { node };
        tabNodes.set(task.id, view);
      }
      const made = JSON.stringify([task.state, task.name, task.agentLabel]);
      if (made !== view.made) {
        view.made = made;
        view.node.replaceChildren(dot(task.state), h('span', 'taskname', visible(task.name || '')),
          h('span', 'taskagent muted', visible(task.agentLabel || '')));
        view.node.title = `${visible(task.name || '')} · ${visible(task.agentLabel || '')}`;
      }
      view.node.setAttribute('aria-selected', String(!!task.current));
      return view.node;
    });
    for (const [id] of tabNodes) if (!open.some((task) => task.id === id)) tabNodes.delete(id);
    arrange(tabs, nodes);
    const chosen = open.findIndex((task) => task.current);
    nodes.forEach((node, i) => { node.tabIndex = i === Math.max(0, chosen) ? 0 : -1; });
    tabs.hidden = open.length < 2;
    if (had !== document.activeElement && had && tabs.contains(had)) had.focus();
    if (chosen >= 0 && open[chosen].id !== current) nodes[chosen].scrollIntoView({ block: 'nearest', inline: 'nearest' });
    current = open[chosen]?.id;
  }

  /** Arrows move along the tabs, and up and down the list. Enter and a click open. */
  function arrows(event, all, back, on) {
    const at = all.indexOf(document.activeElement);
    if (at < 0) return false;
    const to = { [back]: at - 1, [on]: at + 1, Home: 0, End: all.length - 1 }[event.key];
    if (to === undefined) return false;
    event.preventDefault();
    all[(to + all.length) % all.length].focus();
    return true;
  }

  tabs.addEventListener('keydown', (event) => arrows(event, [...tabs.children], 'ArrowLeft', 'ArrowRight'));
  list.addEventListener('keydown', (event) => {
    const mains = list.querySelectorAll('.taskmain');
    if (arrows(event, mains, 'ArrowUp', 'ArrowDown')) return;
    const view = [...rows.values()].find((one) => one.main === event.target || one.more === event.target);
    const to = view && { ArrowRight: view.more, ArrowLeft: view.main }[event.key];
    if (!to) return;
    event.preventDefault();
    to.focus();
  });
  byId('tasks-refresh').addEventListener('click', () => board('refresh'));
  byId('tasks-usage').addEventListener('click', () => board('usage'));

  window.addEventListener('message', ({ data }) => {
    if (data.type !== 'tasks') return;
    const groups = data.groups || [];
    section.hidden = false;
    drawList(groups, data.message);
    drawTabs(data.message ? [] : groups.flatMap((g) => g.tasks || []));
  });
})();
