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
    stop: 'M5 5h6v6H5z',
    chevron: 'M6 4l4 4-4 4',
    command: 'M3 4l4 4-4 4M8.5 12H13',
    edit: 'M3 13l1-3 7-7 2 2-7 7zM9.5 4.5l2 2',
    read: 'M4 2h5l3 3v9H4zM6 7h4M6 9.5h4',
    other: 'M8 3l5 5-5 5-5-5z',
    shield: 'M8 2l5 2v4c0 3.2-2.3 5.2-5 6-2.7-.8-5-2.8-5-6V4z',
    check: 'M3 8.5l3.5 3.5L13 4.5',
    back: 'M7 3L2 8l5 5M2 8h12',
    plus: 'M8 3v10M3 8h10',
    close: 'M4 4l8 8M12 4l-8 8',
    undo: 'M6 3L3 6l3 3M3 6h6a4 4 0 010 8H7',
    copy: 'M6 6h7v8H6zM3 11V2h7v2',
    pass: 'M2 8h11M9 4l4 4-4 4',
    pin: 'M6 2h4l-.5 5 2.5 2.5H4L6.5 7zM8 9.5V14',
    plug: 'M5.5 2v3M10.5 2v3M3.5 5h9v2a4.5 4.5 0 01-9 0zM8 11.5V14',
    refresh: 'M13 8a5 5 0 11-1.5-3.5M13 2v3h-3',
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

  /** Makes a text box as high as its text: at most ten lines or 30% of the height, but always one. */
  function grow(input, isCramped) {
    input.style.height = 'auto';
    const style = getComputedStyle(input);
    const extra = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const line = parseFloat(style.lineHeight);
    const most = isCramped ? line + extra : Math.max(line + extra, Math.min(line * 10 + extra, innerHeight * 0.3));
    input.style.height = `${Math.min(input.scrollHeight, most)}px`;
    input.style.overflowY = input.scrollHeight > most ? 'auto' : 'hidden';
  }

  let open; // The menu that is open: { node, anchor, close }

  /** Shows a menu in `container`, or closes it when `anchor` had it open. */
  function menu(anchor, container, label, groups) {
    const was = open?.anchor;
    open?.close();
    if (was === anchor) return;
    const node = h('div', 'menu');
    node.setAttribute('role', 'menu');
    node.setAttribute('aria-label', label);
    const items = [];
    const close = () => {
      node.remove();
      anchor.setAttribute('aria-expanded', 'false');
      open = undefined;
    };
    for (const group of groups) {
      if (group.title) node.append(h('div', 'menutitle muted', group.title));
      else if (items.length) {
        const line = h('div', 'menusep');
        line.setAttribute('role', 'separator');
        node.append(line);
      }
      for (const item of group.items) {
        const entry = button('menuitem', undefined, () => {
          close();
          anchor.focus();
          item.run();
        });
        entry.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
        if (item.checked !== undefined) entry.setAttribute('aria-checked', String(item.checked));
        if (item.mode) entry.dataset.mode = item.mode;
        entry.tabIndex = -1;
        entry.append(h('span', 'itemlabel', item.label));
        if (item.detail) entry.append(h('span', 'itemdetail muted', item.detail));
        items.push(entry);
        node.append(entry);
      }
    }
    node.addEventListener('keydown', (event) => {
      const at = items.indexOf(document.activeElement);
      const to = {
        ArrowDown: (at + 1) % items.length,
        ArrowUp: (at - 1 + items.length) % items.length,
        Home: 0,
        End: items.length - 1,
      }[event.key];
      if (to !== undefined) {
        event.preventDefault();
        items[to].focus();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (!event.repeat) items[at]?.click();
      } else if (event.key === 'Escape') {
        event.preventDefault(); // So that it does not stop the agent too.
        close();
        anchor.focus();
      } else if (event.key === 'Tab') close();
    });
    anchor.setAttribute('aria-expanded', 'true');
    container.append(node);
    open = { node, anchor, close };
    (items.find((item) => item.getAttribute('aria-checked') === 'true') || items[0])?.focus();
  }

  document.addEventListener('mousedown', (event) => {
    if (open && !open.node.contains(event.target) && !open.anchor.contains(event.target)) open.close();
  });

  Object.assign(ui, { grow, h, icon, button, iconButton, post, tell, menu, closeMenu: () => open?.close(), ICONS });
})();
