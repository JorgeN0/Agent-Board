'use strict';

// The page that connects more AI models, over the home page. Programs sign in by themselves.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, tell, visible, copyButton } = ui;
  const STATE = {
    checking: 'Checking…', ready: 'Ready', signedOut: 'Not signed in', signingIn: 'Waiting for your browser…',
    missing: 'Not installed', failed: 'Problem',
  };
  const UNDER = ['scroll', 'start', 'changes']; // What the page covers.

  const byId = (id) => document.getElementById(id);
  const node = byId('connect');
  const list = byId('connect-cards');
  const cards = new Map(); // id -> { node, made, state }
  let covered = [];
  let before; // What had the focus.
  let chat; // The key of the chat on the page.

  const send = (name, more) => tell('connect', { name, ...more });

  /** The buttons that fit the state of one program. */
  function controls(program, state) {
    const { id } = program;
    const make = (className, text, key, name, more) => {
      // Sign in becomes Cancel in place: the second click of a double click must not press it.
      const one = button(className, text, (event) => { if (!(event.detail > 1)) send(name, { id, ...more }); });
      one.dataset.key = key;
      return one;
    };
    if (state === 'signedOut') {
      const ways = program.signIn || [];
      return ways.map((way) => make('primary', ways.length > 1 ? visible(way.label || way.id) : 'Sign in',
        `signIn:${way.id}`, 'signIn', { method: way.id }));
    }
    if (state === 'signingIn') return [make('secondary', 'Cancel', 'cancel', 'cancel')];
    if (state === 'missing') return [make('secondary', 'How to install', 'help', 'help')];
    if (state === 'failed') return [make('secondary', 'Try again', 'check', 'check')];
    if (state !== 'ready' || program.isFixed) return [];
    // It only changes when the host says so.
    const toggle = make('quiet switch', undefined, 'switch', program.isOn ? 'off' : 'on');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(!!program.isOn));
    const track = h('span', 'track');
    track.setAttribute('aria-hidden', 'true');
    toggle.append(h('span', '', 'Use in Agent Board'), track);
    return [toggle];
  }

  function fill(card, program, i) {
    const state = Object.hasOwn(STATE, program.state) ? program.state : 'failed';
    const head = h('div', 'programhead');
    const title = h('h3', '', visible(program.label || ''));
    title.id = `program-${i}`;
    const word = h('span', `programstate ${state}`);
    const dot = h('span', 'statedot');
    dot.setAttribute('aria-hidden', 'true');
    word.append(dot, STATE[state]);
    head.append(title, h('span', 'muted', visible(program.tool || '')), word);
    const parts = [head];
    if (program.detail) parts.push(h('p', '', visible(program.detail)));
    if (state === 'missing' && program.install) {
      if (program.install.text) parts.push(h('p', 'muted', visible(program.install.text)));
      if (program.install.command) {
        const box = h('div', 'codeblock');
        const bar = h('div', 'codebar');
        const code = h('code', '', visible(program.install.command));
        const copy = copyButton('quiet copy', () => code.textContent);
        copy.dataset.key = 'copy';
        bar.append(h('span', '', 'Command'), copy);
        const pre = h('pre');
        pre.tabIndex = 0;
        pre.append(code);
        box.append(bar, pre);
        parts.push(box);
      }
    }
    const buttons = controls(program, state);
    for (const one of buttons) one.setAttribute('aria-describedby', title.id);
    if (buttons.length) {
      const row = h('div', 'choices');
      row.append(...buttons);
      parts.push(row);
    }
    card.node.replaceChildren(...parts);
  }

  function draw(programs) {
    const had = document.activeElement;
    const held = [...cards.values()].find((card) => card.node.contains(had));
    const key = held && had.dataset.key;
    const nodes = programs.map((program, i) => {
      let card = cards.get(program.id);
      if (!card) {
        card = { node: h('li', 'program') };
        card.node.tabIndex = -1; // Holds the focus while a card has no button.
        cards.set(program.id, card);
      }
      const made = JSON.stringify([program, i]);
      if (made === card.made) return card.node;
      if (card.state && card.state !== program.state && Object.hasOwn(STATE, program.state)) {
        byId('connect-live').textContent = `${visible(program.label || '')}: ${STATE[program.state]}`;
      }
      card.made = made;
      card.state = program.state;
      fill(card, program, i);
      return card.node;
    });
    for (const [id, card] of cards) if (!nodes.includes(card.node)) cards.delete(id);
    if (nodes.some((n, i) => list.children[i] !== n) || nodes.length !== list.children.length) list.replaceChildren(...nodes);
    byId('connect-wait').hidden = !!nodes.length;
    if (!held || node.hidden) return;
    if (had !== held.node && document.activeElement === had && node.contains(had)) return;
    // The same button, or else the first one of the same card.
    const found = [...held.node.querySelectorAll('button')];
    const same = found.find((b) => b.dataset.key === key);
    (same || found[0] || (nodes.includes(held.node) ? held.node : byId('connect-back'))).focus();
  }

  function show(why = '') {
    byId('connect-why').textContent = why;
    byId('connect-why').hidden = !why;
    if (!node.hidden) return;
    before = document.activeElement;
    ui.closeMenu();
    covered = UNDER.map(byId).filter((under) => !under.hasAttribute('inert'));
    for (const under of covered) under.setAttribute('inert', '');
    node.hidden = false;
    ui.enter(node, 16);
    byId('connect-back').focus();
  }

  function close() {
    if (node.hidden) return;
    node.hidden = true;
    for (const under of covered) under.removeAttribute('inert');
    ui.uncovered();
    send('close');
    if (before && document.body.contains(before)) before.focus();
  }

  /** Turns on an agent that is on this computer. The host asks first, and answers with `used`. */
  ui.turnOn = (id) => send('use', { id });
  ui.openConnect = (why) => {
    show(why);
    send('open');
  };
  byId('connect-back').addEventListener('click', close);
  // Loaded before the changes and the chat: Escape leaves this page only.
  document.addEventListener('keydown', (event) => {
    if (node.hidden || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.repeat) close();
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'connect') {
      if (data.open && node.hidden) show();
      draw(data.programs || []);
    } else if (data.type === 'changes') close();
    else if (data.type === 'init') {
      if (chat !== undefined && data.key !== chat) close();
      chat = data.key;
    }
  });
})();
