'use strict';

// The connected tools of an agent, over the conversation, with a way back.

(() => {
  const ui = window.AgentBoardUI;
  const { h, post, visible } = ui;
  const byId = (id) => document.getElementById(id);
  const node = byId('connected');
  const list = byId('connected-list');
  const note = byId('connected-note');
  const STATE = { ready: 'Ready', failed: 'Failed', signIn: 'Needs sign-in', starting: 'Starting…', off: 'Turned off' };
  let chat; // The key of the chat whose tools are shown.
  let before; // What had the focus.

  function close() {
    if (chat === undefined) return;
    chat = undefined;
    node.hidden = true;
    ui.uncovered();
    if (!ui.changesOpen()) for (const id of ['scroll', 'start']) byId(id).removeAttribute('inert');
    if (before && document.body.contains(before)) before.focus();
  }

  function say(text) {
    note.textContent = text;
    note.hidden = !text;
  }

  ui.openTools = () => {
    before = document.activeElement;
    chat = ui.key;
    list.replaceChildren();
    say('Checking…');
    node.hidden = false;
    ui.enter(node, 16);
    for (const id of ['scroll', 'start']) byId(id).setAttribute('inert', '');
    byId('connected-back').focus();
    post('action', { name: 'tools' });
  };

  function show({ tools, error }) {
    say(error ? visible(error) : tools?.length ? '' : 'No tools are connected.');
    list.replaceChildren(...(tools || []).map(({ name, status, tools: count, note: why }) => {
      const row = h('li', 'connectedtool');
      const known = Object.hasOwn(STATE, status) ? status : 'off';
      const state = h('span', `programstate ${{ ready: 'ready', failed: 'failed', signIn: 'signedOut', starting: 'checking', off: '' }[known]}`);
      const dot = h('span', 'statedot');
      dot.setAttribute('aria-hidden', 'true');
      const words = [STATE[known], Number.isFinite(count) && `${count} ${count === 1 ? 'tool' : 'tools'}`].filter(Boolean).join(' · ');
      state.append(dot, h('span', '', words));
      row.append(h('strong', '', visible(name || '')), state);
      if (why) row.append(h('p', 'muted', visible(why)));
      return row;
    }));
  }

  byId('connected-back').addEventListener('click', close);
  // Loaded before the others: Escape goes back from here first, and does not stop the agent.
  document.addEventListener('keydown', (event) => {
    if (chat === undefined || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    if (!event.repeat) close();
  });
  window.addEventListener('message', ({ data }) => {
    if (data.type === 'tools' && data.key === chat) show(data);
    else if (data.type === 'init' && data.key !== chat) close();
  });
})();
