'use strict';

// The page without a chat: say what should be done, and by whom.

(() => {
  const ui = window.AgentBoardUI;
  const { post } = ui;

  /** `about()` returns {claude, astra}. `draft` keeps the text across reloads. */
  function startPage({ about, draft }) {
    const byId = (id) => document.getElementById(id);
    const node = byId('start');
    const input = byId('start-input');
    const go = byId('start-go');
    const short = byId('start-name');
    const attach = byId('start-attach');
    const note = byId('start-note');
    const radios = ['claude', 'astra', 'both'].map((id) => byId(`who-${id}`));
    let agent = 'claude';
    let options = { model: null, effort: null, mode: null };
    let sent = false; // A task is being made.

    const images = ui.attachments({
      thumbs: byId('start-thumbs'), refused: byId('start-refused'), attach: byId('start-attach'),
      file: byId('start-file'), target: node, allowed: () => true, changed: () => {},
    });
    const picks = ui.pickers({
      model: byId('start-model'), mode: byId('start-mode'), container: byId('start-menu'),
      get: () => ({ agent, about: about(), options }),
      set: (next) => { options = next; },
    });
    function enable() {
      for (const control of [input, short, attach, ...radios]) control.disabled = sent;
      go.disabled = sent || !input.value.trim();
      go.textContent = sent ? 'Starting…' : 'Start';
    }

    function start() {
      const text = input.value.trim();
      const attached = images.message();
      if (sent || !text || !attached) return;
      sent = true; // The text stays until a chat is shown, in case no task could be made.
      enable();
      post('newTask', {
        text, agent, images: attached,
        ...(short.value.trim() && { name: short.value.trim() }),
        options: agent === 'both' ? { ...options, model: null, effort: null } : options,
      });
    }

    radios.forEach((radio) => radio.addEventListener('change', () => {
      agent = radio.value;
      const was = options.mode;
      options = { model: null, effort: null, mode: was };
      note.hidden = !was || picks.offers(was);
      if (!note.hidden) {
        options.mode = null;
        note.textContent = `Mode set back to Ask: ${ui.MODE_LABEL[was] || was} is not offered here.`;
      }
      picks.draw();
    }));
    input.addEventListener('input', () => {
      draft.set(input.value);
      enable();
    });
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
      show() {
        node.hidden = false;
        input.value = draft.get();
        images.show('');
        picks.draw();
        enable();
      },
      /** A chat took its place. */
      hide() {
        node.hidden = true;
        if (!sent) return;
        sent = false;
        short.value = '';
        draft.set('');
        images.take('');
      },
      failed(text) {
        sent = false;
        if (text && !input.value) input.value = text;
        draft.set(input.value);
        enable();
      },
      draw: picks.draw,
      put: images.put,
      edited() {
        draft.set(input.value);
        enable();
      },
    };
  }

  ui.startPage = startPage;
})();
