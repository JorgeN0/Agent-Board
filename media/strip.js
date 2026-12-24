'use strict';

// The strip in a chat with the other tasks where something goes on.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, tell, visible, arrange } = ui;
  const ORDER = { needs: 0, working: 1, ready: 2 };
  const nav = document.getElementById('others');
  const chips = new Map(); // id -> { node, made }
  let tasks = [];
  let isDrawn = false;
  const edges = ui.sideways(nav);
  const all = () => [...nav.children];

  /** One chip is reached with Tab, the arrows reach the others. */
  function reach(chip) {
    for (const node of all()) node.tabIndex = node === chip ? 0 : -1;
  }

  function chip(task) {
    const { id } = task;
    let view = chips.get(id);
    if (!view) {
      const node = button('quiet otherchip', undefined, () => {
        ui.opening = id; // It is the chat that comes, also before the list says so.
        tell('board', { name: 'openAgent', id });
      });
      node.addEventListener('focusin', () => reach(node));
      chips.set(id, (view = { node }));
    }
    const dot = ui.dot(task.state);
    const word = dot.title;
    const made = JSON.stringify([task.state, task.agent, task.agentLabel, task.name]);
    if (made !== view.made) {
      view.made = made;
      const mark = task.agent && ui.mark(task.agent, task.agentLabel, true);
      // The title of the whole chip says more than theirs.
      for (const part of [mark, dot]) part?.removeAttribute('title');
      view.node.replaceChildren(...[mark, dot, h('span', 'othername', visible(task.name || ''))].filter(Boolean));
      view.node.dataset.state = task.state;
    }
    view.node.title = [task.name, word, task.live?.line].filter(Boolean).map((part) => visible(String(part))).join('\n');
    return view.node;
  }

  function draw() {
    const { classList } = document.body;
    const inChat = classList.contains('sideBar') && !classList.contains('none');
    const shown = !inChat ? [] : tasks.filter((task) => !task.current && task.id !== ui.opening
      && Object.hasOwn(ORDER, task.state) && (task.state !== 'ready' || task.unread))
      .sort((a, b) => ORDER[a.state] - ORDER[b.state]);
    const had = document.activeElement;
    const at = all().indexOf(had);
    ui.glide(all, () => arrange(nav, shown.map(chip)), !isDrawn || nav.hidden);
    isDrawn = shown.length > 0;
    nav.hidden = !shown.length;
    for (const [id] of chips) if (!shown.some((task) => task.id === id)) chips.delete(id);
    const nodes = all();
    reach(nodes.includes(document.activeElement) ? document.activeElement : nodes.find((node) => node.tabIndex === 0) || nodes[0]);
    // Moving a chip takes the focus from it. When it is gone, the one at its place has it.
    if (at >= 0 && document.activeElement !== had) {
      (nodes.includes(had) ? had : nodes[Math.min(at, nodes.length - 1)] || document.getElementById('input')).focus();
    }
    edges();
  }

  nav.setAttribute('role', 'toolbar');
  nav.addEventListener('keydown', (event) => {
    const nodes = all();
    const at = nodes.indexOf(document.activeElement);
    const to = { ArrowRight: nodes[(at + 1) % nodes.length], ArrowLeft: nodes.at(at - 1), Home: nodes[0], End: nodes.at(-1) }[event.key];
    if (at < 0 || !to) return;
    event.preventDefault();
    to.focus();
  });
  ui.onTasks((list) => {
    tasks = list;
    draw();
  });
  ui.drawOthers = draw;
})();
