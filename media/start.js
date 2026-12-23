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
    const radios = ['claude', 'astra', 'both'].map((id) => byId(`who-${id}`));
    let agent = 'claude';
    let options = { model: null, effort: null, mode: null };
    let sent = false;

    const images = ui.attachments({
      thumbs: byId('start-thumbs'), refused: byId('start-refused'), attach: byId('start-attach'),
      file: byId('start-file'), target: node, allowed: () => true, changed: () => {},
    });
    const picks = ui.pickers({
      model: byId('start-model'), mode: byId('start-mode'), container: byId('start-menu'),
      get: () => ({ agent, about: about(), options }),
      set: (next) => { options = next; },
    });
    const enable = () => { go.disabled = !input.value.trim(); };

    function start() {
      const text = input.value.trim();
      const attached = images.message();
      if (!text || !attached) return;
      sent = true; // The text stays until a chat is shown, in case no task could be made.
      post('newTask', {
        text, agent, images: attached,
        options: agent === 'both' ? { ...options, model: null, effort: null } : options,
      });
    }

    radios.forEach((radio) => radio.addEventListener('change', () => {
      agent = radio.value;
      options = { model: null, effort: null, mode: options.mode };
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
        draft.set('');
        images.take('');
      },
      failed() { sent = false; },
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
