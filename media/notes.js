'use strict';

// A note on a line of a diff: it goes to the agent that works on the task, or into its message box.
// One is open at a time. What was typed is kept for its line as long as the page lives.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, post, tell, visible } = ui;
  const SIDES = { add: 'added', del: 'removed' };
  const kept = new Map(); // place -> { text, error? }
  const waiting = new Map(); // seq -> { place, text, label, key }, sent and not answered yet
  const marks = new WeakMap(); // line -> the words that say what became of its note
  let open; // { place, line, node, input, busy, fail }
  let seq = 0;
  const said = h('div', 'sr');
  said.setAttribute('aria-live', 'polite');
  document.body.append(said);

  const under = (line, node) => line.parentNode.insertBefore(node, line.nextSibling);

  function close(isBack) {
    if (!open) return;
    const { node, line } = open;
    open = undefined;
    node.remove();
    if (isBack) line.focus();
  }

  /** `target`: { path, label(), and `id` of the card or `view` and `of` of the Changes view }. */
  function write(line, target) {
    if (open?.line === line && document.body.contains(open.node)) return open.input.focus();
    close();
    ui.holdStill(); // Or the words of an agent would scroll it away.
    marks.get(line)?.remove();
    const kind = ['add', 'del'].find((name) => line.classList.contains(name));
    const at = { path: target.path, line: Number(line.dataset.line), side: SIDES[kind] || 'same', content: line.textContent.slice(1) };
    const place = JSON.stringify([target.of ?? target.id, at.path, at.side, at.line]);
    const label = visible(target.label());

    const node = h('div', 'linenote');
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', `Note on line ${at.line}`);
    const input = h('textarea');
    input.rows = 2;
    input.maxLength = 100_000;
    input.placeholder = `Note on line ${at.line}`;
    input.setAttribute('aria-label', input.placeholder);
    input.value = kept.get(place)?.text || '';
    const error = h('p', 'refused', kept.get(place)?.error || '');
    error.setAttribute('role', 'alert');
    error.hidden = !error.textContent;
    const go = (name) => {
      const text = input.value.trim();
      if (!text || mine.isBusy) return;
      seq += 1;
      waiting.set(seq, { place, text, label, key: ui.key });
      kept.set(place, { text: input.value });
      error.hidden = true;
      busy(true);
      input.focus(); // A button that is disabled would lose it.
      const message = { name, seq, ...at, text };
      if (target.view) tell('note', { ...message, view: target.view });
      else post('note', { ...message, id: target.id });
    };
    const send = button('primary', `Send to ${label}`, () => go('send'));
    const add = button('secondary', 'Add to my message', () => go('insert'));
    const choices = h('div', 'choices');
    choices.append(send, add, button('quiet', 'Cancel', () => close(true)));
    const mine = { place, line, node, input, isBusy: false };
    const enable = () => { send.disabled = add.disabled = mine.isBusy || !input.value.trim(); };
    const busy = (isBusy) => {
      mine.isBusy = isBusy;
      input.readOnly = isBusy;
      enable();
    };
    mine.fail = (message) => {
      busy(false);
      error.textContent = message;
      error.hidden = false;
    };
    input.addEventListener('input', () => {
      if (input.value) kept.set(place, { text: input.value });
      else kept.delete(place);
      error.hidden = true;
      enable();
      ui.grow(input);
      node.scrollIntoView({ block: 'nearest' }); // A box that grew must not hide the buttons.
    });
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault(); // So that it does not stop the agent or leave the view.
        if (!event.isComposing && !event.repeat) close(true);
      } else if (event.target === input && event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (!event.repeat) go('send');
      }
    });
    node.append(input, error, choices);
    under(line, node);
    open = mine;
    busy([...waiting.values()].some((one) => one.place === place && one.key === ui.key));
    input.focus();
    ui.grow(input);
    node.scrollIntoView({ block: 'nearest' });
  }

  /** Lets the lines of a diff be picked. One Tab stop: the arrows move between the lines. */
  function takeNotes(diff, target) {
    const code = diff.querySelector('code');
    diff.querySelector('pre').tabIndex = -1;
    diff.querySelector('.diff').classList.add('noted');
    code.setAttribute('role', 'group');
    code.setAttribute('aria-label', `Lines of ${visible(target.path)}. Arrow keys move, Enter writes a note.`);
    let stop = code.querySelector('[data-line]');
    if (stop) stop.tabIndex = 0;
    const isLine = (node) => node.dataset.line !== undefined;
    diff.addEventListener('focusin', ({ target: line }) => {
      if (!isLine(line) || line === stop) return;
      if (stop) stop.tabIndex = -1;
      stop = line;
      line.tabIndex = 0;
    });
    diff.addEventListener('click', (event) => {
      // A click that ends a selection is for the text.
      if (isLine(event.target) && getSelection().isCollapsed) write(event.target, target);
    });
    diff.addEventListener('keydown', (event) => {
      const line = event.target;
      if (!isLine(line) || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!event.repeat) write(line, target);
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const lines = [...code.querySelectorAll('[data-line]')];
      const at = lines.indexOf(line);
      const to = { ArrowUp: lines[at - 1], ArrowDown: lines[at + 1], Home: lines[0], End: lines.at(-1) }[event.key];
      to?.focus();
    });
  }

  window.addEventListener('message', ({ data }) => {
    if (data.type !== 'noted') return;
    const asked = waiting.get(data.seq);
    if (!asked) return;
    waiting.delete(data.seq);
    const { place, text, label } = asked;
    const note = open?.place === place && document.body.contains(open.node) ? open : undefined;
    if (data.error) {
      kept.set(place, { text: kept.get(place)?.text || text, error: String(data.error) });
      note?.fail(String(data.error));
      return;
    }
    if (kept.get(place)?.text.trim() === text) kept.delete(place);
    const words = data.name === 'send' ? `Sent to ${label}` : 'Added to your message';
    said.textContent = words;
    if (!note) return;
    const hadFocus = note.node.contains(document.activeElement);
    close(hadFocus);
    const mark = h('div', 'linenote done', words);
    marks.set(note.line, mark);
    under(note.line, mark);
  });

  ui.takeNotes = takeNotes;
})();
