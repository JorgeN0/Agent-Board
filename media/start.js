'use strict';

// The box for a new task on the home page: say what should be done, and by whom.

(() => {
  const ui = window.AgentBoardUI;
  const { h, post, visible } = ui;
  const MOST = 4; // Tasks at once.

  /**
   * `about()` returns what each agent offers, `agents()` those that can be picked. `draft` keeps the
   * text across reloads, and `memory` who was chosen.
   */
  function startPage({ about, agents, draft, memory }) {
    const byId = (id) => document.getElementById(id);
    const node = byId('start');
    const list = byId('tasks');
    const input = byId('start-input');
    const go = byId('start-go');
    const short = byId('start-name');
    const attach = byId('start-attach');
    const note = byId('start-note');
    const group = byId('start-who');
    const compare = byId('start-compare');
    const count = byId('start-count');
    const chips = new Map(); // agent -> its button
    let who = memory.get() || { ids: [], compare: false };
    let last = ''; // Who was chosen when the options were last looked at.
    let options = { model: null, effort: null, mode: null };
    let sent = false; // A task is being made.
    let scrolled = 0; // Where the list was.

    const isComparing = () => who.compare && agents().length > 1;
    /** In the order of the chips. */
    function chosen() {
      const all = agents().map((a) => a.id);
      const ids = all.filter((id) => who.ids.includes(id));
      return (ids.length ? ids : all.slice(0, 1)).slice(0, isComparing() ? MOST : 1);
    }

    const images = ui.attachments({
      thumbs: byId('start-thumbs'), refused: byId('start-refused'), attach,
      file: byId('start-file'), target: node, allowed: () => true, changed: () => {},
    });
    const picks = ui.pickers({
      model: byId('start-model'), mode: byId('start-mode'), container: byId('start-menu'),
      get: () => ({ agent: chosen(), about: about(), options }),
      set: (next) => {
        options = next;
        paint();
      },
    });
    const paint = () => { byId('start-composer').dataset.mode = options.mode || 'ask'; };
    const fit = () => ui.grow(input);

    function enable() {
      for (const control of [input, short, attach, compare, ...chips.values()]) control.disabled = sent;
      go.disabled = sent || !input.value.trim();
      go.title = sent ? 'Starting…' : 'Start the task';
      go.setAttribute('aria-label', go.title);
      short.hidden = !input.value.trim();
    }

    function chip(id) {
      let one = chips.get(id);
      if (one) return one;
      one = ui.button('quiet chip', undefined, () => toggle(id));
      chips.set(id, one);
      return one;
    }

    function drawWho() {
      const all = agents();
      const on = chosen();
      const many = isComparing();
      const nodes = all.map(({ id, label, isLocal }) => {
        const one = chip(id);
        one.textContent = visible(label || id);
        one.title = isLocal ? 'Runs on this computer' : '';
        one.setAttribute('role', many ? 'checkbox' : 'radio');
        one.setAttribute('aria-checked', String(on.includes(id)));
        one.tabIndex = many || on.includes(id) ? 0 : -1;
        return one;
      });
      for (const id of chips.keys()) if (!all.some((a) => a.id === id)) chips.delete(id);
      // Only when the agents changed: moving a button takes the focus from it.
      if (nodes.length !== group.children.length || nodes.some((n, i) => group.children[i] !== n)) group.replaceChildren(...nodes);
      group.setAttribute('role', many ? 'group' : 'radiogroup');
      compare.hidden = all.length < 2;
      compare.setAttribute('aria-pressed', String(many));
      count.textContent = many && on.length > 1 ? `${on.length} tasks, one for each` : '';
      count.hidden = !count.textContent;
    }

    /** Model and effort belong to one agent, and a mode may not be offered by the new ones. */
    function settle() {
      const now = chosen().join();
      if (now === last || !now) return;
      const was = options.mode;
      if (last) options = { model: null, effort: null, mode: was };
      last = now;
      note.hidden = !was || picks.offers(was);
      if (!note.hidden) {
        options.mode = null;
        note.textContent = `Mode set back to Ask: ${ui.MODE_LABEL[was] || was} is not offered here.`;
      }
    }

    function choose(ids, many) {
      // `one`: who it was before Compare, to go back to.
      who = { ids, compare: many, ...(many && { one: isComparing() ? who.one : chosen()[0] }) };
      memory.set(who);
      settle();
      drawWho();
      picks.draw();
      paint();
    }

    function toggle(id) {
      if (!isComparing()) return choose([id], false);
      const on = chosen();
      const next = on.includes(id) ? on.filter((other) => other !== id) : [...on, id];
      if (next.length > MOST) {
        count.textContent = `At most ${MOST} at once`;
        count.hidden = false;
      } else if (next.length) choose(next, true);
    }

    group.addEventListener('keydown', (event) => {
      const all = [...group.children];
      const at = all.indexOf(document.activeElement);
      const to = {
        ArrowLeft: at - 1, ArrowUp: at - 1, ArrowRight: at + 1, ArrowDown: at + 1, Home: 0, End: all.length - 1,
      }[event.key];
      if (at < 0 || to === undefined) return;
      event.preventDefault();
      const next = (to + all.length) % all.length;
      // As with radio buttons, moving chooses. Check boxes are only ticked on purpose.
      if (!isComparing()) choose([agents()[next].id], false);
      all[next].focus();
    });
    compare.addEventListener('click', () => choose(chosen(), !isComparing()));
    byId('start-connect').addEventListener('click', () => ui.openConnect());

    function start() {
      const text = input.value.trim();
      const attached = images.message();
      if (sent || !text || !attached) return;
      sent = true; // The text stays until a chat is shown, in case no task could be made.
      enable();
      const ids = chosen();
      post('newTask', {
        text, agents: ids, images: attached,
        ...(short.value.trim() && { name: short.value.trim() }),
        options: ids.length > 1 ? { ...options, model: null, effort: null } : options,
      });
    }

    function edited() {
      draft.set(input.value);
      enable();
      fit();
    }

    input.addEventListener('input', edited);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Tab' && event.shiftKey) {
        if (picks.nextMode()) event.preventDefault();
        return;
      }
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) start();
    });
    go.addEventListener('click', (event) => { if (event.detail < 2) start(); });

    return {
      input,
      fit,
      edited,
      /** `isBack`: the user comes from a chat. */
      show(isBack) {
        node.hidden = false;
        input.value = draft.get();
        images.show('');
        settle();
        drawWho();
        picks.draw();
        paint();
        enable();
        fit();
        if (!isBack) return;
        list.scrollTop = scrolled;
        if (!ui.focusTask()) input.focus();
      },
      /** A chat took its place. */
      hide() {
        if (!node.hidden) scrolled = list.scrollTop;
        node.hidden = true;
        if (!sent) return;
        sent = false;
        short.value = '';
        draft.set('');
        images.take('');
        // The next task goes to one agent again: several would use several plans without a word.
        if (isComparing()) choose([who.one], false);
      },
      failed(text) {
        sent = false;
        if (text && !input.value) input.value = text;
        edited();
      },
      draw: picks.draw,
      put: images.put,
    };
  }

  ui.startPage = startPage;
})();
