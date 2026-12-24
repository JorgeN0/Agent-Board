'use strict';

// Ctrl+F in the chat. Matches are marked without changing the conversation's nodes.

(() => {
  const ui = window.AgentBoardUI;

  function findBar({ log, onShow }) {
    const byId = (id) => document.getElementById(id);
    const bar = byId('find');
    const input = byId('find-input');
    const count = byId('find-count');
    let found = []; // { node, at, entry }
    let index = 0;
    let marked;
    let before; // What had the focus.

    function walk(node, word, entry) {
      if (node.nodeType === 3) {
        const text = node.data.toLowerCase();
        for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
          found.push({ node, at, entry });
        }
      } else if (!node.hidden && !['msgactions', 'codebar', 'sr'].some((name) => node.classList.contains(name))) {
        for (const child of node.childNodes) walk(child, word, entry);
      }
    }

    function range({ node, at }) {
      const one = document.createRange();
      one.setStart(node, at);
      one.setEnd(node, at + input.value.length);
      return one;
    }

    function clear() {
      marked?.classList.remove('found');
      marked = undefined;
      window.CSS?.highlights?.delete('find');
      window.CSS?.highlights?.delete('find-now');
    }

    function show(move) {
      clear();
      const word = input.value.toLowerCase();
      found = [];
      if (word) for (const entry of log.children) walk(entry, word, entry);
      // The newest match first: that is where the user is.
      index = !found.length ? 0 : move === undefined ? found.length - 1 : (index + move + found.length) % found.length;
      count.textContent = !word ? '' : found.length ? `${index + 1} of ${found.length}` : 'No matches';
      const now = found[index];
      if (!now) return;
      onShow();
      marked = now.entry;
      marked.classList.add('found');
      if (window.CSS?.highlights) {
        window.CSS.highlights.set('find', new window.Highlight(...found.map(range)));
        window.CSS.highlights.set('find-now', new window.Highlight(range(now)));
      }
      now.node.parentNode.scrollIntoView({ block: 'center' });
    }

    function close() {
      if (bar.hidden) return;
      bar.hidden = true;
      clear();
      before?.focus();
    }

    function open() {
      if (bar.hidden) before = document.activeElement;
      bar.hidden = false;
      input.focus();
      input.select();
      show();
    }

    input.addEventListener('input', () => show());
    bar.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
      else if (event.key === 'Enter' && event.target === input) show(event.shiftKey ? -1 : 1);
      else return;
      event.preventDefault();
    });
    byId('find-previous').addEventListener('click', () => show(-1));
    byId('find-next').addEventListener('click', () => show(1));
    byId('find-close').addEventListener('click', close);

    return { open, close };
  }

  ui.findBar = findBar;
})();
