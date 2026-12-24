'use strict';

// The graph on the home page: how much each agent did over time, as a line each. The host counts the
// steps (`work` in docs/chat-panel.md). The page adds them up for the chosen time and never makes one up:
// between two points the line only connects them, without going above or below.

(() => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  // `slot`: how many minutes or hours one point of the line stands for.
  const RANGES = [
    { id: '1h', label: '1h', name: 'the last hour', of: 'minutes', unit: MINUTE, slot: 2, count: 30 },
    { id: '24h', label: '24h', name: 'the last 24 hours', of: 'minutes', unit: MINUTE, slot: 60, count: 24 },
    { id: '7d', label: '7d', name: 'the last 7 days', of: 'hours', unit: HOUR, slot: 3, count: 56 },
  ];
  const TOPS = [1, 1.5, 2, 3, 4, 5, 6, 8, 10];

  /** The steps of an agent in each slot, the present one last. */
  function binned(steps, { unit, slot, count }, now) {
    const last = Math.floor(now / unit);
    const slots = Array(count).fill(0);
    for (const [at, done] of Object.entries(steps || {})) {
      const back = last - Number(at);
      if (back >= 0 && back < count * slot && done > 0) slots[count - 1 - Math.floor(back / slot)] += done;
    }
    return slots;
  }

  /** From when to when a slot goes. */
  const timeOf = (i, { unit, slot, count }, now) => {
    const end = Math.floor(now / unit) + 1 - (count - 1 - i) * slot;
    return [(end - slot) * unit, Math.min(end * unit, now)];
  };

  /** A round number that is not below `most`, for the top of the graph. */
  function ceiling(most) {
    if (most <= 4) return 4;
    const size = 10 ** Math.floor(Math.log10(most));
    return Math.ceil(size * TOPS.find((top) => top * size >= most));
  }

  /** A smooth path through points at equal distances that never leaves the space between two neighbours. */
  function curve(ys, gap) {
    const rise = ys.slice(1).map((y, i) => (y - ys[i]) / gap);
    const slope = ys.map((_, i) => {
      if (i === 0 || i === ys.length - 1) return 0;
      const [a, b] = [rise[i - 1], rise[i]];
      return a * b > 0 ? (2 * a * b) / (a + b) : 0;
    });
    const n = (value) => Math.round(value * 100) / 100;
    return ys.reduce((path, y, i) => (i === 0 ? `M0 ${n(y)}`
      : `${path}C${n((i - 1) * gap + gap / 3)} ${n(ys[i - 1] + (slope[i - 1] * gap) / 3)} ${n(i * gap - gap / 3)} ${n(y - (slope[i] * gap) / 3)} ${n(i * gap)} ${n(y)}`), '');
  }

  /** Moves labels apart so that none covers another, and keeps them between 0 and `most`. */
  function apart(ys, size, most) {
    const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y || a.i - b.i);
    order.forEach((one, i) => { if (i) one.y = Math.max(one.y, order[i - 1].y + size); });
    for (let i = order.length - 1; i >= 0; i -= 1) order[i].y = Math.min(order[i].y, most - (order.length - 1 - i) * size);
    return order.reduce((all, { y, i }) => { all[i] = Math.max(0, y); return all; }, []);
  }

  const rules = { RANGES, binned, timeOf, ceiling, curve, apart };
  if (typeof module === 'object' && module.exports) {
    module.exports = rules;
    return;
  }

  // ---------------------------------------------------------------- On the page

  const ui = window.AgentBoardUI;
  const { h, button, icon, visible, vscode } = ui;
  const HEIGHT = 92;
  const TOP = 18; // Room for the number of steps at the top, above the highest line.
  const BOTTOM = 7;
  const EDGE = 32; // Beside the lines, for the tiles that name them.
  const TILE = 17;
  const MOST_TILES = 4; // More do not fit above each other.
  const CHANGE = 420; // ms
  const LATER = 20_000; // Time goes on also when nobody does anything.
  const STEP = 'A step is one tool an agent used or one answer it wrote.';

  const section = document.getElementById('work');
  const saved = vscode.getState()?.work || {};
  let range = RANGES.find(({ id }) => id === saved.range) || RANGES[0];
  let isOpen = saved.isOpen !== false;
  let only; // The one agent the user looks at.
  let data = { minutes: {}, hours: {}, busy: [], now: 0 };
  let gotAt = 0;
  let agents = []; // [{id, label}] of the page, for the names.
  let at = -1; // The slot under the pointer.
  let frame;
  let timer;
  let width = 0;
  let isNew = true; // The lines have not been seen yet.
  const lines = new Map(); // agent -> what is drawn of it
  let fades = 0; // Every fade has an id of its own, also after a line has gone.

  const svg = (tag, className) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (className) node.setAttribute('class', className);
    return node;
  };
  const isCalm = () => document.body.classList.contains('vscode-reduce-motion')
    || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const now = () => data.now + (Date.now() - gotAt);
  const nameOf = (id) => visible(agents.find((one) => one.id === id)?.label || id);
  const plural = (count) => `${count.toLocaleString('en')} ${count === 1 ? 'step' : 'steps'}`;

  // The parts that stay.
  const toggle = button('quiet small worktoggle', undefined, () => {
    isOpen = !isOpen;
    keep();
    isNew = true;
    draw();
  });
  toggle.append(icon('chevron'), h('span', undefined, 'Activity'));
  toggle.title = STEP;
  const choices = h('div', 'workranges');
  choices.setAttribute('role', 'group');
  choices.setAttribute('aria-label', 'Time shown');
  for (const one of RANGES) {
    const choice = button('quiet small', one.label, () => {
      if (range === one) return;
      range = one;
      at = -1;
      keep();
      isNew = true;
      draw();
    });
    choice.title = `Show ${one.name}`;
    choices.append(choice);
  }
  const head = h('div', 'workhead');
  head.append(toggle, choices);
  const plot = h('div', 'workplot');
  plot.tabIndex = 0;
  plot.setAttribute('role', 'slider');
  plot.setAttribute('aria-label', 'Steps of your agents over time');
  const canvas = svg('svg', 'workcanvas');
  canvas.setAttribute('aria-hidden', 'true');
  const grid = svg('g', 'workgrid');
  const sheet = svg('g', 'worklines');
  canvas.append(grid, sheet);
  // A light that runs along the lines of the agents at work. It is a window that moves over a finished
  // picture of bright lines, which the graphics card does alone: nothing is drawn again for it.
  const light = h('div', 'worklight');
  const bright = svg('svg', 'workcanvas');
  light.setAttribute('aria-hidden', 'true');
  light.append(bright);
  const dots = h('div', 'workdots');
  dots.setAttribute('aria-hidden', 'true');
  const cross = h('span', 'workcross');
  const top = h('span', 'worktop muted');
  const quiet = h('span', 'workquiet muted');
  const tiles = h('div', 'worktiles');
  tiles.setAttribute('aria-hidden', 'true');
  const tip = h('div', 'worktip');
  plot.append(canvas, light, dots, cross, top, quiet, tiles, tip);
  const axis = h('div', 'workaxis muted');
  axis.setAttribute('aria-hidden', 'true');
  axis.append(h('span'), h('span', undefined, 'now'));
  const legend = h('div', 'worklegend');
  legend.setAttribute('role', 'group');
  legend.setAttribute('aria-label', 'Steps of each agent');
  section.append(head, plot, axis, legend);

  function keep() {
    vscode.setState({ ...vscode.getState(), work: { range: range.id, isOpen } });
  }

  /** The agents that did something in the last 7 days or work now, in the order they are listed everywhere. */
  function present() {
    const ids = new Set([...Object.keys(data.hours), ...Object.keys(data.minutes), ...data.busy]);
    const order = agents.map(({ id }) => id).filter((id) => ids.has(id));
    return [...order, ...[...ids].filter((id) => !order.includes(id)).sort()];
  }

  function lineOf(id) {
    let line = lines.get(id);
    if (line) return line;
    const node = svg('g', 'workline');
    node.setAttribute('data-agent', id);
    const fade = svg('linearGradient');
    fades += 1;
    fade.setAttribute('id', `work-${fades}`);
    for (const [name, value] of [['x1', 0], ['y1', 0], ['x2', 0], ['y2', 1]]) fade.setAttribute(name, String(value));
    const from = svg('stop', 'from');
    const to = svg('stop', 'to');
    to.setAttribute('offset', '1');
    fade.append(from, to);
    const area = svg('path', 'area');
    area.setAttribute('fill', `url(#work-${fades})`);
    const [glow, core, spark] = ['glow', 'core', 'spark'].map((name) => svg('path', name));
    spark.setAttribute('data-agent', id);
    const dot = h('span', 'workdot');
    dot.dataset.agent = id;
    const spot = svg('circle', 'spot');
    spot.setAttribute('r', '4');
    node.append(fade, area, glow, core, spot);
    const chip = button('quiet small workchip', undefined, () => {
      only = only === id ? undefined : id;
      draw();
    });
    const count = h('span', 'percent');
    chip.append(ui.mark(id, nameOf(id)), count);
    line = { node, area, glow, core, spark, dot, spot, chip, count, tile: ui.mark(id, nameOf(id)), heights: [] };
    lines.set(id, line);
    return line;
  }

  const yOf = (height) => TOP + (1 - height) * (HEIGHT - TOP - BOTTOM);

  /** Draws one line from its heights, 0 to 1. */
  function shape(line, heights, gap) {
    line.heights = heights;
    const path = curve(heights.map(yOf), gap);
    const end = gap * (heights.length - 1);
    for (const one of [line.glow, line.core]) one.setAttribute('d', path);
    // No light along the floor, where the lines of all idle agents lie on each other.
    line.spark.setAttribute('d', path.split('C').reduce((all, piece, i) => {
      if (!i) return piece;
      return all + (heights[i - 1] || heights[i] ? `C${piece}` : `M${piece.split(' ').slice(4).join(' ')}`);
    }, ''));
    line.area.setAttribute('d', `${path}L${end} ${HEIGHT}L0 ${HEIGHT}Z`);
    line.dot.style.setProperty('--x', `${end}px`);
    line.dot.style.setProperty('--y', `${yOf(heights.at(-1))}px`);
  }

  function drawGrid(end) {
    if (grid.getAttribute('data-end') === String(end)) return;
    grid.setAttribute('data-end', String(end));
    grid.replaceChildren(...[0, 0.5, 1].map((height) => {
      const line = svg('path');
      line.setAttribute('d', `M0 ${yOf(height)}H${end}`);
      return line;
    }));
  }

  function drawPointer(gap, values, most) {
    const isOn = at >= 0 && at < range.count;
    for (const node of [cross, tip]) node.hidden = !isOn;
    plot.setAttribute('aria-valuemin', '1');
    plot.setAttribute('aria-valuemax', String(range.count));
    plot.setAttribute('aria-valuenow', String((isOn ? at : range.count - 1) + 1));
    const slot = isOn ? at : range.count - 1;
    const [from, to] = timeOf(slot, range, now());
    const day = range.of === 'hours' ? { weekday: 'short' } : {};
    const clock = (time) => new Date(time).toLocaleTimeString([], { ...day, hour: '2-digit', minute: '2-digit' });
    const when = `${clock(from)} to ${clock(to)}`;
    const did = [...values].filter(([, all]) => all[slot] > 0).sort((a, b) => b[1][slot] - a[1][slot]);
    plot.setAttribute('aria-valuetext', `${when}: ${did.map(([id, all]) => `${nameOf(id)} ${plural(all[slot])}`).join(', ') || 'nothing'}`);
    for (const [id, all] of values) {
      const { spot } = lines.get(id);
      spot.setAttribute('class', isOn && all[slot] > 0 ? 'spot on' : 'spot');
      spot.setAttribute('cx', String(slot * gap));
      spot.setAttribute('cy', String(yOf(all[slot] / most)));
    }
    if (!isOn) return;
    cross.style.setProperty('--x', `${slot * gap}px`);
    tip.replaceChildren(h('span', 'muted', when), ...did.map(([id, all]) => {
      const row = h('span', 'tiprow');
      row.append(ui.mark(id, nameOf(id)), h('span', undefined, nameOf(id)), h('span', 'percent', String(all[slot])));
      return row;
    }), ...(did.length ? [] : [h('span', undefined, 'Nothing')]));
    tip.classList.toggle('many', did.length > 3); // One under the other, they would not fit.
    // Beside the pointer, on the side with more room, and never over an edge.
    const wide = tip.offsetWidth || 130;
    const x = slot > range.count / 2 ? slot * gap - wide - 8 : slot * gap + 8;
    tip.style.setProperty('--x', `${Math.max(2, Math.min(x, width - wide - 2))}px`);
  }

  /** `isPointer`: only the pointer has moved. */
  function draw(isPointer) {
    const ids = present();
    section.hidden = !ids.length;
    toggle.setAttribute('aria-expanded', String(isOpen));
    for (const node of [plot, axis, legend, choices]) node.hidden = !isOpen;
    clearTimeout(timer);
    if (!ids.length || !isOpen) return;
    width = plot.clientWidth ?? 284; // The tests have no layout.
    if (!width) return; // Another page is shown. It is drawn as soon as it is seen.
    timer = setTimeout(draw, LATER);
    timer.unref?.();
    if (!ids.includes(only)) only = undefined;
    const time = now();
    const end = width - EDGE;
    const gap = end / (range.count - 1);
    const values = new Map(ids.map((id) => [id, binned(data[range.of][id], range, time)]));
    const seen = only ? [only] : ids;
    const most = ceiling(Math.max(0, ...seen.flatMap((id) => values.get(id))));
    if (isPointer) return drawPointer(gap, values, most);

    for (const node of [canvas, bright]) node.setAttribute('viewBox', `0 0 ${width} ${HEIGHT}`);
    light.style.setProperty('--width', `${width}px`);
    drawGrid(end);
    top.textContent = plural(most);
    [...choices.children].forEach((node, i) => node.setAttribute('aria-pressed', String(RANGES[i] === range)));
    axis.firstChild.textContent = { '1h': '1 hour ago', '24h': '24 hours ago', '7d': '7 days ago' }[range.id];
    const isQuiet = ids.every((id) => values.get(id).every((steps) => !steps));
    quiet.textContent = isQuiet ? `Quiet for ${range.name}` : '';
    plot.classList.toggle('silent', isQuiet); // Not `quiet`: that is a kind of button.

    for (const [id, line] of lines) {
      if (ids.includes(id)) continue;
      for (const node of [line.node, line.spark, line.dot, line.chip, line.tile]) node.remove();
      lines.delete(id);
    }
    const drawn = ids.map(lineOf);
    ui.arrange(legend, drawn.map((line) => line.chip));
    drawn.forEach((line, i) => {
      const id = ids[i];
      const total = values.get(id).reduce((sum, steps) => sum + steps, 0);
      if (line.node.parentNode !== sheet) sheet.append(line.node);
      if (line.dot.parentNode !== dots) dots.append(line.dot);
      const isBusy = data.busy.includes(id);
      const isDim = !!only && only !== id;
      line.node.setAttribute('class', isDim ? 'workline dim' : 'workline');
      line.dot.className = `workdot${isBusy ? ' busy' : ''}${isDim ? ' dim' : ''}`;
      if (!isBusy || isDim) line.spark.remove();
      else if (line.spark.parentNode !== bright) bright.append(line.spark);
      line.count.textContent = total.toLocaleString('en');
      line.chip.classList.toggle('busy', isBusy);
      line.chip.setAttribute('aria-pressed', String(only === id));
      const says = `${nameOf(id)}: ${plural(total)} in ${range.name}${isBusy ? ', working now' : ''}`;
      line.chip.setAttribute('aria-label', says);
      line.chip.title = `${says}. ${only === id ? 'Show all' : 'Show only this one'}`;
    });

    light.hidden = !bright.childNodes.length;

    // The tiles name the lines at their end. With many, those that did most.
    const sum = (id) => values.get(id).reduce((all, steps) => all + steps, 0);
    const named = new Set([...seen].sort((a, b) => sum(b) - sum(a)).slice(0, MOST_TILES));
    const goal = drawn.map((_, i) => values.get(ids[i]).map((steps) => Math.min(1, steps / most)));
    const shown = ids.filter((id) => named.has(id));
    const places = apart(shown.map((id) => yOf(goal[ids.indexOf(id)].at(-1)) - TILE / 2), TILE, HEIGHT - TILE);
    drawn.forEach((line, i) => {
      const place = places[shown.indexOf(ids[i])];
      if (place === undefined) return line.tile.remove();
      if (line.tile.parentNode !== tiles) tiles.append(line.tile);
      line.tile.style.setProperty('--y', `${Math.round(place)}px`);
    });
    drawPointer(gap, values, most);
    move(drawn, goal, gap);
  }

  /** From the lines as they are to `goal`: the first time they are uncovered, later they bend. */
  function move(drawn, goal, gap) {
    window.cancelAnimationFrame?.(frame);
    const before = drawn.map((line) => line.heights);
    const canBend = !isNew && !isCalm() && window.requestAnimationFrame
      && before.every((heights, i) => heights.length === goal[i].length)
      && before.some((heights, i) => heights.some((height, j) => Math.abs(height - goal[i][j]) > 0.002));
    if (!canBend) {
      drawn.forEach((line, i) => shape(line, goal[i], gap));
      if (isNew && !isCalm()) {
        canvas.animate?.([{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], { duration: 900, easing: 'cubic-bezier(.3, 0, .2, 1)' });
        tiles.animate?.([{ opacity: 0, transform: 'translateX(-6px)' }, { opacity: 0, offset: 0.7 }, { opacity: 1, transform: 'none' }], { duration: 1100, easing: 'ease-out' });
      }
      isNew = false;
      return;
    }
    const began = performance.now();
    const step = (time) => {
      const part = Math.min(1, Math.max(0, (time - began) / CHANGE));
      const eased = 1 - (1 - part) ** 3;
      drawn.forEach((line, i) => shape(line, goal[i].map((height, j) => before[i][j] + (height - before[i][j]) * eased), gap));
      if (part < 1) frame = window.requestAnimationFrame(step);
    };
    frame = window.requestAnimationFrame(step);
  }

  function point(slot) {
    if (slot === at) return;
    at = slot;
    draw(true);
  }
  plot.addEventListener('pointermove', (event) => {
    const x = event.clientX - plot.getBoundingClientRect().left;
    point(Math.min(range.count - 1, Math.max(0, Math.round((x / (width - EDGE)) * (range.count - 1)))));
  });
  plot.addEventListener('pointerleave', () => point(-1));
  plot.addEventListener('blur', () => point(-1));
  plot.addEventListener('keydown', (event) => {
    const from = at < 0 ? range.count : at;
    const to = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: range.count - 1, Escape: -1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    point(to < 0 && event.key !== 'Escape' ? 0 : Math.min(range.count - 1, to));
  });

  window.addEventListener('message', ({ data: message }) => {
    if (message.type === 'init' && message.agents) agents = message.agents;
    if (message.type !== 'work') return;
    const merge = (old, given = {}) => {
      const all = message.isAll ? {} : { ...old };
      for (const [id, slots] of Object.entries(given)) all[id] = { ...all[id], ...slots };
      return all;
    };
    data = {
      now: message.now, busy: message.busy || [],
      minutes: merge(data.minutes, message.minutes), hours: merge(data.hours, message.hours),
    };
    gotAt = Date.now();
    draw();
  });
  if (window.ResizeObserver) {
    new window.ResizeObserver(() => {
      const next = plot.clientWidth;
      if (next === width) return;
      if (!width) isNew = true; // The home page has come back.
      draw();
    }).observe(plot);
  }
  section.hidden = true;
})();
