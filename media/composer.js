'use strict';

// Around the message box: the / and @ lists, the messages that wait, and how full things are.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, iconButton, icon, post, visible, vscode } = ui;
  const { shortPeriod } = window.AgentBoardTranscript;

  const OWN = [
    ['new', 'Start a new conversation'],
    ['model', 'Choose the model'],
    ['plan', 'Plan first, change nothing'],
    ['compact', 'Summarize, to free up the agent\'s memory'],
    ['history', 'Past conversations'],
    ['export', 'Save this conversation as a file'],
    ['review', 'Hand over for review'],
  ];
  const MOST = 50;

  /**
   * The list that opens while a command or a file name is typed. The focus stays in the box.
   * `commands()` returns the agent's own; `run(name)` does one of Agent Board's.
   */
  function suggestions({ input, container, commands, run, edited, offered = () => [] }) {
    let node;
    let items = [];
    let index = 0;
    let range; // What a picked item replaces.
    let seq = 0;
    let timer;

    function close() {
      clearTimeout(timer);
      seq += 1; // An answer still on its way is not wanted any more.
      node?.remove();
      node = undefined;
      items = [];
      input.removeAttribute('aria-activedescendant');
      input.setAttribute('aria-expanded', 'false');
    }

    function mark() {
      [...node.children].forEach((child, i) => child.setAttribute('aria-selected', String(i === index)));
      input.setAttribute('aria-activedescendant', `suggestion-${index}`);
      node.children[index].scrollIntoView({ block: 'nearest' });
    }

    function show(list, label) {
      node?.remove();
      node = undefined;
      items = list;
      index = 0;
      if (!list.length) return input.setAttribute('aria-expanded', 'false');
      node = h('div', 'menu suggestions');
      node.id = 'suggestions';
      node.setAttribute('role', 'listbox');
      node.setAttribute('aria-label', label);
      node.addEventListener('mousedown', (event) => event.preventDefault()); // The box keeps the focus.
      list.forEach((item, i) => {
        const row = h('div', 'menuitem');
        row.id = `suggestion-${i}`;
        row.setAttribute('role', 'option');
        row.append(h('span', 'itemlabel', visible(item.label)));
        if (item.detail) row.append(h('span', 'itemdetail muted', visible(item.detail)));
        row.addEventListener('click', () => pick(i));
        node.append(row);
      });
      container.append(node);
      input.setAttribute('aria-expanded', 'true');
      mark();
    }

    function matching(typed) {
      const word = typed.toLowerCase();
      const own = [...OWN, ...offered()];
      const all = [
        ...own.map(([name, detail]) => ({ label: `/${name}`, name, detail, own: true })),
        // One of Agent Board's own stands in for the program's command of the same name.
        ...(commands() || []).filter(({ name }) => !own.some(([mine]) => mine === name.replace(/^\//, ''))).map(({ name, detail, hint }) => {
          const label = /^[$/]/.test(name) ? name : `/${name}`; // Some agents write the sign themselves.
          return { label, name: name.replace(/^[$/]/, ''), detail: detail || hint, insert: `${label} ` };
        }),
      ];
      const starts = [];
      const holds = [];
      for (const item of all) {
        const name = item.name.toLowerCase();
        if (name.startsWith(word)) starts.push(item);
        else if (name.includes(word)) holds.push(item);
        if (starts.length === MOST) break;
      }
      return [...starts, ...holds].slice(0, MOST);
    }

    function update() {
      const { value, selectionStart: caret } = input;
      const command = /^\/(\S*)$/.exec(value);
      const file = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, caret));
      close();
      if (command) {
        range = [0, value.length];
        show(matching(command[1]), 'Commands');
      } else if (file) {
        range = [caret - file[1].length - 1, caret];
        const mine = seq;
        timer = setTimeout(() => post('complete', { seq: mine, query: file[1] }), 150);
      }
    }

    function pick(i) {
      const item = items[i];
      const [from, to] = range;
      close();
      if (item.own) {
        input.value = '';
        edited();
        run(item.name);
      } else {
        input.setRangeText(item.insert, from, to, 'end');
        input.focus();
        edited();
      }
    }

    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-autocomplete', 'list');
    input.addEventListener('blur', close);

    return {
      update,
      close,
      completions(message) {
        if (message.seq !== seq) return;
        show((message.items || []).slice(0, MOST).map(({ label, insert, detail }) => {
          const text = String(insert ?? label);
          return { label: String(label), detail, insert: `${text.startsWith('@') ? '' : '@'}${text.replace(/ $/, '')} ` };
        }), 'Files');
      },
      /** True when the key was for the list. */
      key(event) {
        if (!node) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          index = (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
          mark();
        } else if (event.key === 'Enter' || event.key === 'Tab') {
          if (event.shiftKey || event.isComposing) return false;
          if (!event.repeat) pick(index);
        } else if (event.key === 'Escape') {
          close();
        } else return false;
        event.preventDefault();
        return true;
      },
    };
  }

  /** The messages that wait until the agent is done. */
  function drawQueue(node, items) {
    node.hidden = !items.length;
    if (!items.length) return node.replaceChildren();
    const list = h('ul');
    items.forEach((item, i) => {
      const row = h('li');
      const count = item.images?.length;
      const words = h('span', 'words', visible(item.text || ''));
      words.title = words.textContent;
      row.append(words);
      if (count) row.append(h('span', 'muted', count === 1 ? '1 image' : `${count} images`));
      if (item.at) row.append(h('span', 'timing muted', `Sends ${ui.clock(item.at, true)}`));
      else if (item.due) row.append(h('span', 'timing', `${item.due > Date.now() ? 'Was set for' : 'Was due'} ${ui.clock(item.due)}, not sent`));
      const act = (name) => () => post('queue', { name, id: item.id });
      const which = `waiting message ${i + 1}`;
      row.append(
        iconButton('edit', `Edit ${which}`, act('edit')),
        iconButton('close', `Remove ${which}`, act('remove')),
        button('quiet small sendnow', 'Send now', act('sendNow')),
      );
      list.append(row);
    });
    node.replaceChildren(h('div', 'queuehead muted', 'Waiting to be sent'), list);
  }

  function when(time) {
    const date = new Date(time);
    const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return time - Date.now() < 86_400_000 ? clock : `${date.toLocaleDateString([], { weekday: 'short' })} ${clock}`;
  }

  /** "14:30", with the day unless it is today. `isSaid`: as part of "Sends …". */
  function clock(time, isSaid) {
    const date = new Date(time);
    const hour = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (date.toDateString() === new Date().toDateString()) return isSaid ? `at ${hour}` : hour;
    const day = date.toLocaleDateString([], { weekday: 'short' });
    return isSaid ? `${day} at ${hour}` : `${day} ${hour}`;
  }

  const usageLines = new WeakMap(); // node -> its line and what the line opens

  const isUsageOpen = () => !!vscode.getState()?.usage;

  function showUsage(isOpen) {
    for (const full of document.querySelectorAll('.usagefull')) full.hidden = !isOpen;
    for (const line of document.querySelectorAll('.usageline')) line.setAttribute('aria-expanded', String(isOpen));
  }

  /** A thin ring around the mark of an agent: how much of a window of its plan is used. */
  function ring(id, label, percent) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ring');
    svg.setAttribute('aria-hidden', 'true');
    for (const part of percent === undefined ? ['track'] : ['track', 'arc']) {
      const circle = document.createElementNS(ns, 'circle');
      const at = { class: part, cx: 12, cy: 12, r: 11 };
      if (part === 'arc') Object.assign(at, { pathLength: 100, 'stroke-dasharray': `${Math.min(100, Math.max(0, percent))} 100`, transform: 'rotate(-90 12 12)' });
      for (const [name, value] of Object.entries(at)) circle.setAttribute(name, value);
      svg.append(circle);
    }
    const node = h('span', 'usering');
    node.append(svg, ui.mark(id, label));
    return node;
  }

  /** The plan of one agent on the line: its fullest window, which is named, or a dash. */
  function useOf({ id, label }, windows, title) {
    const most = windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a), windows[0]);
    const full = most?.usedPercent >= 90;
    const node = h('span', `use${full ? ' full' : ''}`);
    node.setAttribute('data-agent', id);
    node.title = title;
    node.append(ring(id, label, most?.usedPercent));
    if (!most) node.append(h('span', 'usenum', '–'));
    else node.append(h('span', 'usenum', `${Math.round(most.usedPercent)}%`), h('span', 'usewhen', shortPeriod(most.label)));
    if (full) node.append(icon('warning'));
    const said = most ? `${label} ${Math.round(most.usedPercent)}% of ${shortPeriod(most.label)}` : `${label} not known`;
    return { node, said };
  }

  /**
   * The use of each subscription on one line. A click on it opens a small bar with its number for every
   * period that has a limit, and the choice is kept.
   */
  function drawLimits(node, agents, limits) {
    let view = usageLines.get(node);
    if (!view) {
      const line = button('quiet usageline', undefined, () => {
        const isOpen = !isUsageOpen();
        vscode.setState({ ...vscode.getState(), usage: isOpen });
        showUsage(isOpen);
      });
      const full = h('div', 'usagefull');
      full.id = `${node.id}-full`;
      line.setAttribute('aria-controls', full.id);
      usageLines.set(node, (view = { line, full }));
    }
    if (!agents.length) return node.replaceChildren();
    if (view.line.parentNode !== node) node.replaceChildren(view.line, view.full);
    const uses = [];
    view.full.replaceChildren(...agents.map(({ id, label }) => {
      const { note, at } = limits[id] || {};
      const windows = (limits[id]?.windows || []).filter((w) => Number.isFinite(w.usedPercent));
      const parts = windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}% used${w.resetsAt ? `, resets ${when(w.resetsAt)}` : ''}`);
      if (!windows.length) parts.push('use not known at the moment');
      else if (at) parts.push(`read at ${when(at)}`);
      if (note) parts.push(note);
      const meter = h('span', 'limit');
      meter.tabIndex = 0;
      meter.title = `${label}: ${parts.join(' · ')}`;
      meter.setAttribute('role', 'img');
      meter.setAttribute('aria-label', meter.title);
      meter.append(h('span', '', label));
      if (!windows.length) meter.append(h('span', '', '–'));
      for (const { label: period, usedPercent } of windows) {
        const bar = h('span', `bar${usedPercent >= 90 ? ' full' : ''}`);
        const fill = h('span', 'fill');
        fill.style.width = `${Math.min(100, Math.max(0, usedPercent))}%`;
        bar.append(fill);
        const part = h('span', 'period');
        part.append(h('span', '', shortPeriod(period)), bar, h('span', 'percent', `${Math.round(usedPercent)}%`));
        meter.append(part);
      }
      uses.push(useOf({ id, label }, windows, meter.title));
      return meter;
    }));
    view.line.replaceChildren(...uses.map((use) => use.node));
    view.line.setAttribute('aria-label', `Plan usage: ${uses.map((use) => use.said).join(', ')}`);
    showUsage(isUsageOpen());
  }

  const LOW = 0.25; // From here on it is worth looking at,
  const OUT = 0.1; // and here it is almost over.

  /**
   * How much the agent can still take in of this conversation, with a button that has it summed up.
   * Returns a function that draws what a chat knows about it. Some programs sum up by themselves, and
   * do so before everything is full (`compactsAt`): then that is the end of the room.
   */
  function contextMeter(compactNow) {
    const [node, meter, compact, more] = ['context', 'context-meter', 'compact', 'context-more'].map((id) => document.getElementById(id));
    const bar = h('span', 'bar');
    const fill = h('span', 'fill');
    const words = h('span', 'percent');
    bar.append(fill);
    meter.append(h('span', '', 'Context'), bar, words);
    // Not `disclosure`: that stops the conversation from following what the agent writes.
    meter.addEventListener('click', () => {
      meter.setAttribute('aria-expanded', String(more.hidden));
      more.hidden = !more.hidden;
    });
    compact.addEventListener('click', (event) => {
      if (event.detail < 2 && compact.getAttribute('aria-disabled') !== 'true') compactNow();
    });
    const number = (tokens) => Math.round(tokens).toLocaleString();
    let made = '';

    return ({ usage, label, isBusy, isCompacting, canCompact }) => {
      const now = JSON.stringify([usage, label, isBusy, isCompacting, canCompact]);
      if (now === made) return; // This runs with every word an agent writes.
      made = now;
      const { used, size, compactsAt, parts = [] } = usage || {};
      node.hidden = !size;
      if (!size) return;
      const room = compactsAt || size;
      const left = Math.min(1, Math.max(0, 1 - used / room));
      const share = (part) => `${Math.round(part * 100)}%`;
      node.dataset.level = left < OUT ? 'out' : left < LOW ? 'low' : '';
      fill.style.width = share(left);
      words.textContent = `${share(left)} left`;
      meter.title = `${label} can still take in ${share(left)} of what fits in one conversation. Click to see more`;
      meter.setAttribute('aria-label', `Context: ${share(left)} left`);
      compact.hidden = !canCompact;
      compact.textContent = isCompacting ? 'Compacting…' : 'Compact';
      compact.setAttribute('aria-disabled', String(!!isBusy));
      compact.title = isCompacting ? `${label} is summing up the conversation`
        : isBusy ? `Wait until ${label} has finished` : `${label} sums up the conversation, to make room`;
      const rows = h('dl');
      for (const { name, tokens } of [...parts].sort((a, b) => b.tokens - a.tokens)) {
        rows.append(h('dt', '', visible(name)), h('dd', '', number(tokens)), h('dd', '', share(tokens / room)));
      }
      more.replaceChildren(
        h('p', '', `${number(used)} of ${number(room)} tokens are used. A token is a short word or a piece of one.`),
        ...(parts.length ? [rows] : []),
        ...(compactsAt ? [h('p', '', `When it is full, ${label} sums up the conversation by itself.`)] : []),
        ...(canCompact ? [h('p', '', `Compact has ${label} do that now. It frees up room, but small details can get lost. It counts as a message to ${label}. You still see the whole conversation here.`)] : []),
      );
    };
  }

  Object.assign(ui, { clock, suggestions, drawQueue, drawLimits, contextMeter });
})();
