'use strict';

// The saved prompts: a row of buttons on the home page and a menu in a chat. A click writes into the
// message box, and never sends.

(() => {
  const ui = window.AgentBoardUI;
  const { button, iconButton, post, menu, visible } = ui;
  let prompts = [];
  let drawRow = () => {};

  /** Puts the text at the cursor, with a blank line around it where there is other text. */
  function insert(box, { text }) {
    if (box.disabled) return false;
    const { value, selectionStart: from, selectionEnd: to } = box;
    const [before, after] = [value.slice(0, from), value.slice(to)];
    const gap = (breaks) => '\n'.repeat(Math.max(0, 2 - breaks[0].length));
    const lead = before && gap(/\n*$/.exec(before));
    const whole = `${lead}${text}${after && gap(/^\n*/.exec(after))}`;
    box.focus({ preventScroll: true });
    // Unlike setRangeText, this can be taken back with Ctrl+Z. The cursor is moved away and back first, or
    // the browser takes this and what was just typed as one step.
    box.setSelectionRange(0, 0);
    box.setSelectionRange(from, to);
    if (!document.execCommand?.('insertText', false, whole)) box.setRangeText(whole, from, to, 'end');
    // The user's part goes where the text leaves a gap for it.
    const hole = text.indexOf(': .');
    const at = from + lead.length + (hole < 0 ? text.length : hole + 2);
    box.setSelectionRange(at, at);
    return true;
  }

  const entries = (box, used) => prompts.map((prompt) => ({
    label: visible(prompt.name), run: () => { if (insert(box, prompt)) used(); },
  }));
  const changes = (box) => [
    { label: 'Save as a button…', run: () => post('prompts', { name: 'save', text: box.value }) },
    { label: 'Remove a button…', disabled: !prompts.length, run: () => post('prompts', { name: 'remove' }) },
  ];

  function promptMenu(anchor, container, box, used) {
    const saved = entries(box, used);
    menu(anchor, container, 'Saved prompts', [...(saved.length ? [{ items: saved }] : []), { items: changes(box) }]);
  }

  /** The row above the box of the home page. It scrolls sideways, and its edges fade where there is more. */
  function promptRow({ node, container, input, used }) {
    const plus = iconButton('plus', 'Save or remove a button', () => {
      menu(plus, container, 'Saved prompts', [{ items: changes(input) }]);
    }, 'quiet small chip');
    plus.setAttribute('aria-haspopup', 'menu');
    plus.setAttribute('aria-expanded', 'false');
    node.append(plus);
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
    node.addEventListener('keydown', (event) => {
      const all = [...node.children];
      const at = all.indexOf(document.activeElement);
      const to = { ArrowRight: all[(at + 1) % all.length], ArrowLeft: all.at(at - 1), Home: all[0], End: all.at(-1) }[event.key];
      if (!to) return;
      event.preventDefault();
      to.focus();
    });
    drawRow = () => {
      // The "+" is first, where it is seen without scrolling. It stays: it may have the focus.
      for (const old of [...node.children]) if (old !== plus) old.remove();
      node.append(...prompts.map((prompt) => {
        const one = button('quiet small chip', visible(prompt.name), () => { if (insert(input, prompt)) used(); });
        one.title = visible(prompt.text);
        return one;
      }));
      edges();
    };
    drawRow();
  }

  function setPrompts(list) {
    const next = list || [];
    // The home page is drawn again with all kinds of news, and a button must keep the focus then.
    if (JSON.stringify(next) === JSON.stringify(prompts)) return;
    prompts = next;
    drawRow();
  }

  Object.assign(ui, { promptRow, promptMenu, setPrompts, savedPrompts: () => prompts });
})();
