'use strict';

// What the other scripts of the page share: the host, making nodes, and the small menus.
// Everything from an agent only ever reaches the page through textContent.

(() => {
  const vscode = acquireVsCodeApi();
  const ui = (window.AgentBoardUI = { vscode, key: '' }); // key: which chat is shown.

  const ICONS = {
    changes: 'M4 2h5l3 3v9H4zM8 6v4M6 8h4M6 12h4',
    handover: 'M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4zM8 6.5a1.5 1.5 0 100 3 1.5 1.5 0 100-3z',
    down: 'M8 3v10M4 9l4 4 4-4',
    up: 'M8 13V3M4 7l4-4 4 4',
    at: 'M10.5 8a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zm0 0v1a2 2 0 004 0V8a6.5 6.5 0 10-3 5.5',
    attach: 'M13 7.5l-5 5a3.2 3.2 0 01-4.5-4.5l5.5-5.5a2 2 0 013 3L6.5 11a.8.8 0 01-1.2-1.2L10 5',
    send: 'M8 13V3M4 7l4-4 4 4',
    later: 'M8 2a6 6 0 110 12A6 6 0 018 2zM8 4.5V8l2.5 1.5',
    stop: 'M5 5h6v6H5z',
    chevron: 'M6 4l4 4-4 4',
    command: 'M3 4l4 4-4 4M8.5 12H13',
    edit: 'M3 13l1-3 7-7 2 2-7 7zM9.5 4.5l2 2',
    read: 'M4 2h5l3 3v9H4zM6 7h4M6 9.5h4',
    other: 'M8 3l5 5-5 5-5-5z',
    shield: 'M8 2l5 2v4c0 3.2-2.3 5.2-5 6-2.7-.8-5-2.8-5-6V4z',
    check: 'M3 8.5l3.5 3.5L13 4.5',
    back: 'M7 3L2 8l5 5M2 8h12',
    search: 'M7 2.5a4.5 4.5 0 110 9 4.5 4.5 0 010-9zM10.3 10.3L14 14',
    plus: 'M8 3v10M3 8h10',
    saved: 'M4 2h8v12l-4-3-4 3z',
    close: 'M4 4l8 8M12 4l-8 8',
    undo: 'M6 3L3 6l3 3M3 6h6a4 4 0 010 8H7',
    copy: 'M6 6h7v8H6zM3 11V2h7v2',
    pass: 'M2 8h11M9 4l4 4-4 4',
    pin: 'M6 2h4l-.5 5 2.5 2.5H4L6.5 7zM8 9.5V14',
    plug: 'M5.5 2v3M10.5 2v3M3.5 5h9v2a4.5 4.5 0 01-9 0zM8 11.5V14',
    refresh: 'M13 8a5 5 0 11-1.5-3.5M13 2v3h-3',
    bolt: 'M9.2 1.5L3.5 9H8l-1.2 5.5L12.5 7H8z',
    gauge: 'M2.5 12a5.5 5.5 0 1111 0M8 12l3-4',
    more: 'M3.5 8h.1M8 8h.1M12.5 8h.1',
    warning: 'M8 2l6.5 12h-13zM8 6.5v3.5M8 12v.1',
  };

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', `icon icon-${name}`);
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function button(className, text, onClick) {
    const node = h('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function iconButton(name, label, onClick, className = 'quiet small') {
    const node = button(className, undefined, onClick);
    node.title = label;
    node.setAttribute('aria-label', label);
    node.append(icon(name));
    return node;
  }

  const post = (type, more) => vscode.postMessage({ type, ...(type !== 'ready' && { key: ui.key }), ...more });

  /** For what belongs to the page and not to the chat it shows. */
  const tell = (type, more) => vscode.postMessage({ type, ...more });

  /** Makes a text box as high as its text, or `atLeast`: at most ten lines or 30% of the height, but always one. */
  function grow(input, isCramped, atLeast = 0) {
    input.style.height = 'auto';
    const style = getComputedStyle(input);
    const extra = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const line = parseFloat(style.lineHeight);
    const most = isCramped ? line + extra : Math.max(line + extra, Math.min(line * 10 + extra, innerHeight * 0.3));
    input.style.height = `${Math.min(Math.max(input.scrollHeight, atLeast), most)}px`;
    input.style.overflowY = input.scrollHeight > most ? 'auto' : 'hidden';
  }

  let open; // The menu that is open: { node, anchor, close }

  /**
   * Shows a menu in `container`, or closes it when `anchor` had it open. A group may have a `title`,
   * a `note` beside it and a `name` for screen readers. With `search` a box above filters the items.
   */
  function menu(anchor, container, label, groups, { search } = {}) {
    const was = open?.anchor;
    open?.close();
    if (was === anchor) return;
    const node = h('div', 'menu');
    node.setAttribute('aria-label', label);
    const items = [];
    const parts = []; // { box, rows: [{ entry, text }], always }
    let box;
    let list = node;
    if (search) {
      node.setAttribute('role', 'dialog');
      box = h('input', 'menusearch');
      box.type = 'text';
      box.placeholder = search;
      box.setAttribute('aria-label', search);
      list = h('div');
      list.setAttribute('role', 'menu');
      list.setAttribute('aria-label', label);
      const none = h('div', 'menutitle muted', 'No match');
      none.setAttribute('role', 'status');
      none.hidden = true;
      node.append(box, list, none);
      box.addEventListener('input', () => {
        const word = box.value.trim().toLowerCase();
        let found = 0;
        for (const part of parts) {
          let shown = 0;
          for (const row of part.rows) {
            row.entry.hidden = !part.always && !row.text.includes(word);
            if (!row.entry.hidden) shown += 1;
          }
          part.box.hidden = !shown;
          if (!part.always) found += shown;
        }
        none.hidden = !!found;
      });
    } else node.setAttribute('role', 'menu');
    const usable = () => items.filter((item) => !item.hidden && item.getAttribute('aria-disabled') !== 'true');
    const close = () => {
      node.remove();
      anchor.setAttribute('aria-expanded', 'false');
      open = undefined;
    };
    for (const group of groups) {
      const part = { box: h('div'), rows: [], always: group.always };
      parts.push(part);
      part.box.setAttribute('role', 'group');
      if (group.title) {
        part.box.setAttribute('aria-label', group.name || group.title);
        const heading = h('div', 'menutitle muted', group.title);
        heading.setAttribute('aria-hidden', 'true');
        if (group.note) heading.append(h('span', 'menunote', ` · ${group.note}`));
        part.box.append(heading);
      } else if (items.length) {
        const line = h('div', 'menusep');
        line.setAttribute('role', 'separator');
        part.box.append(line);
      }
      list.append(part.box);
      for (const item of group.items) {
        const entry = button('menuitem', undefined, () => {
          if (item.disabled) return;
          close();
          anchor.focus();
          item.run();
        });
        entry.setAttribute('role', item.checked === undefined ? 'menuitem' : item.isToggle ? 'menuitemcheckbox' : 'menuitemradio');
        if (item.checked !== undefined) entry.setAttribute('aria-checked', String(item.checked));
        if (item.mode) entry.dataset.mode = item.mode;
        if (item.disabled) entry.setAttribute('aria-disabled', 'true');
        entry.tabIndex = -1;
        entry.append(h('span', 'itemlabel', item.label));
        if (item.detail) entry.append(h('span', 'itemdetail muted', item.detail));
        items.push(entry);
        part.box.append(entry);
        part.rows.push({ entry, text: `${group.title || ''} ${item.label}`.toLowerCase() });
      }
    }
    node.addEventListener('keydown', (event) => {
      const all = usable();
      const at = all.indexOf(document.activeElement);
      const typing = box && document.activeElement === box;
      let to = {
        ArrowDown: all[(at + 1) % all.length],
        ArrowUp: at < 0 ? all.at(-1) : all[(at - 1 + all.length) % all.length],
        Home: all[0],
        End: all.at(-1),
      }[event.key];
      if (typing && (event.key === 'Home' || event.key === 'End')) return; // They move in the text.
      if (box && !typing && ((event.key === 'ArrowUp' && at === 0) || (event.key === 'ArrowDown' && at === all.length - 1))) to = box;
      if (to) {
        event.preventDefault();
        to.focus();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (event.repeat || event.isComposing) return;
        if (!typing) all[at]?.click();
        else if (box.value.trim()) all[0]?.click();
      } else if (box && !typing && event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey) {
        box.focus(); // What is typed goes into the search box.
      } else if (event.key === 'Escape') {
        event.preventDefault(); // So that it does not stop the agent too.
        close();
        anchor.focus();
      } else if (event.key === 'Tab') close();
    });
    anchor.setAttribute('aria-expanded', 'true');
    container.append(node);
    // Above the message box there is only so much room: it scrolls inside itself.
    const room = container.classList.contains('popup') ? container.getBoundingClientRect().top : 0;
    if (room > 0) node.style.maxHeight = `${Math.min(room - 8, 420)}px`;
    open = { node, anchor, close };
    const checked = items.find((item) => item.getAttribute('aria-checked') === 'true');
    if (box) {
      checked?.scrollIntoView({ block: 'nearest' });
      box.focus();
    } else (checked || usable()[0])?.focus();
  }

  document.addEventListener('mousedown', (event) => {
    if (open && !open.node.contains(event.target) && !open.anchor.contains(event.target)) open.close();
  });

  /** Puts `nodes` in `parent` in this order, moving as little as possible. */
  function arrange(parent, nodes) {
    nodes.forEach((node, i) => {
      if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] || null);
    });
    while (parent.childNodes.length > nodes.length) parent.lastChild.remove();
  }

  /** A row that scrolls sideways without a bar. Returns what marks the edges where there is more. */
  function sideways(node) {
    const edges = () => {
      node.classList.toggle('more-before', node.scrollLeft > 1);
      node.classList.toggle('more-after', node.scrollLeft + node.clientWidth < node.scrollWidth - 1);
    };
    node.addEventListener('scroll', edges);
    new ResizeObserver(edges).observe(node);
    // There is no scroll bar, so the wheel of a mouse has to do.
    node.addEventListener('wheel', (event) => {
      const was = node.scrollLeft;
      if (!event.deltaX) node.scrollLeft += event.deltaY;
      if (node.scrollLeft !== was) event.preventDefault();
    }, { passive: false });
    return edges;
  }

  const still = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    || document.body.classList.contains('vscode-reduce-motion');

  /** What comes into view moves in from `x` pixels to the side. */
  function enter(node, x) {
    if (!still()) node?.animate?.([{ opacity: 0, transform: `translateX(${x}px)` }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'ease-out' });
  }

  /** What a view over the chat or the list had covered comes back from the other side. */
  const uncovered = () => { for (const id of ['scroll', 'start']) enter(document.getElementById(id), -16); };

  const glides = new WeakMap(); // node -> its way that may not be over yet

  /**
   * Runs `change`, and lets what it moved glide from where it was. New nodes fade in. `nodes()` lists
   * them before and after. With `isStill` nothing moves.
   */
  function glide(nodes, change, isStill) {
    const before = new Map(nodes().map((node) => [node, node.getBoundingClientRect()]));
    change();
    if (isStill || still()) return;
    for (const node of nodes()) {
      const was = before.get(node);
      if (!was) {
        node.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
        continue;
      }
      glides.get(node)?.cancel(); // Its place without that is where it goes.
      const at = node.getBoundingClientRect();
      const [x, y] = [was.left - at.left, was.top - at.top];
      if (!x && !y) continue;
      glides.set(node, node.animate?.([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2, .7, .2, 1)' }));
    }
  }

  Object.assign(ui, { grow, h, icon, button, iconButton, post, tell, menu, closeMenu: () => open?.close(), ICONS, arrange, sideways, still, enter, uncovered, glide });
})();
