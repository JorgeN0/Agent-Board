'use strict';

// The grey text in the message box: what could be typed next. Tab takes it, and it is never sent by itself.
// Also ArrowUp, which brings back earlier messages. The rules that make the free suggestions need no
// page, so the tests use them alone. Better no suggestion than a silly one.

(() => {
  const FROM = 3; // Characters typed, before the rest of an earlier message is offered.

  // Only an offer to do something can be answered with "Yes, go ahead.".
  const OFFER = /^(?:(?:and|also|so|then|now)[, ]+)?(?:shall (?:i|we)|should i|do you want me to|would you like me to|want me to|may i|can i|is it (?:ok|okay|all right|alright) if i|ready for me to)\b/i;
  // Two ways to go, a question about something else, or a step that loses work: no "yes" is offered.
  const UNSURE = /\b(?:or|instead|which|what|how|one of|any of|anything|something else|help|delete|deleting|remove|drop|force|push|overwrite|reset|discard|wipe|erase|revert|merge)\b/i;

  /** True when the answer ends by offering to do one thing. */
  function offers(answer) {
    const last = String(answer || '').trimEnd().split(/\n[ \t]*\n/).pop();
    if (last.includes('```')) return false;
    const plain = last.replace(/`[^`\n]*`/g, 'it').replace(/https?:\/\/\S+/g, 'it').replace(/[*_]/g, '').trim();
    if (!plain.endsWith('?') || plain.indexOf('?') !== plain.length - 1) return false;
    const question = plain.split(/(?<=[.!:;])\s+|\n/).pop().replace(/^(?:[-•>#]|\d+\.)\s*/, '').trim();
    return OFFER.test(question) && !UNSURE.test(question);
  }

  /** What could be said after the last answer, or ''. `entries` are those of transcript.js. */
  function freeSuggestion(entries) {
    const from = entries.findLastIndex((e) => e.type === 'user');
    if (from < 0) return '';
    const since = entries.slice(from + 1);
    const answer = since.findLastIndex((e) => e.type === 'text');
    // Another agent, an ended program or files that were changed back: the answer is old news.
    if (since.slice(answer + 1).some((e) => e.type === 'agent' || e.type === 'end' || e.undo)) return '';
    const turn = since.findLastIndex((e) => e.type === 'turn');
    if (turn > answer) return since[turn].status === 'failed' ? 'Try again.' : 'Go on where you left off.';
    if (answer >= 0 && offers(since[answer].text)) return 'Yes, go ahead.';
    const changed = since.findLastIndex((e) => e.type === 'changes');
    const check = since.findLastIndex((e) => e.type === 'check' && e.kind === 'checks');
    return changed >= 0 && check > changed && since[check].status === 'failed' ? 'Fix the failing checks.' : '';
  }

  /** The messages the user typed, the newest first, each once in a row. */
  const messages = (entries) => entries.filter((e) => e.type === 'user' && !e.team && e.text?.trim())
    .map((e) => e.text).reverse().filter((text, i, all) => text !== all[i - 1]);

  /** A saved prompt up to the place where the user's part goes. */
  const beforeHole = (text) => {
    const hole = text.indexOf(': .');
    return hole < 0 ? text : text.slice(0, hole + 2);
  };

  /** The rest of the first candidate that begins as `typed` does, or ''. */
  function restOf(typed, candidates) {
    if (typed.trim().length < FROM) return '';
    const start = typed.toLowerCase();
    const found = candidates.find((c) => c.length > typed.length && c.slice(0, typed.length).toLowerCase() === start
      && c.slice(typed.length).trim());
    return found ? found.slice(typed.length) : '';
  }

  /** While a command or a file name is typed, its list is what Tab is for. */
  const isNaming = (value, caret) => /^\/\S*$/.test(value) || /(?:^|\s)@[^\s@]*$/.test(value.slice(0, caret));

  const rules = { offers, freeSuggestion, messages, restOf, beforeHole, isNaming };
  if (typeof module === 'object' && module.exports) {
    module.exports = rules;
    return;
  }

  // ---------------------------------------------------------------- In the message box

  const ui = window.AgentBoardUI;
  const { h, visible } = ui;
  const MOST_SHOWN = 600; // Characters of a long one that are laid out at all.
  const EXTRA_LINES = 2; // It takes at most three lines.
  const TYPING = 450; // The time all its letters take to appear, in ms.
  const PER_LETTER = 18;

  const parts = (text) => Array.from(new Intl.Segmenter().segment(text), (one) => one.segment);

  /**
   * `read()` returns null while nothing may be offered, or { chat, next, earlier }: what an empty box
   * offers and what typed text is completed from. `taken()` is called after Tab has written into the
   * box, `fit(height)` makes the box at least that high.
   */
  function greyText({ input, node, live, read, taken, fit }) {
    const inner = node.firstChild;
    let shown = null; // { whole, rest }
    let made = '';
    let away = null; // The text of the box for which it was put away.
    let typedOut = ''; // The suggestion that has appeared letter by letter.
    let said = '';
    let isComposing = false;

    function find() {
      const from = read();
      const { value, selectionStart: caret, selectionEnd } = input;
      if (!from || isComposing || value === away) return null;
      if (caret !== selectionEnd || (value && caret !== value.length) || isNaming(value, caret)) return null;
      const rest = value ? restOf(value, from.earlier) : from.next;
      return rest ? { chat: from.chat, whole: value + visible(rest), rest: visible(rest), isEmpty: !value } : null;
    }

    /** The grey letters after what is typed, cut with "…" where they would take more than three lines. */
    function write(next) {
      const typed = h('span', 'typed', input.value);
      const grey = h('span', 'greytext');
      const key = h('kbd', 'tabkey', 'Tab');
      inner.replaceChildren(typed, grey, key);
      const letters = parts(next.rest);
      let count = Math.min(letters.length, MOST_SHOWN);
      const put = (n) => {
        const cut = letters.slice(0, n).join('');
        // Cut between words where there is one near the end.
        grey.textContent = n < letters.length ? `${cut.replace(/\s+\S{0,15}$/, '')}…` : cut;
      };
      grey.textContent = '\u200B';
      const most = inner.offsetHeight + EXTRA_LINES * parseFloat(getComputedStyle(input).lineHeight) + 1;
      put(count);
      if (inner.offsetHeight > most) {
        let low = 0;
        while (low < count - 1) {
          const middle = (low + count) >> 1;
          put(middle);
          if (inner.offsetHeight > most) count = middle;
          else low = middle;
        }
        put(low);
      }
      // A suggestion for the empty box appears letter by letter, once.
      if (next.isEmpty && typedOut !== next.whole) {
        typedOut = next.whole;
        const letter = parts(grey.textContent);
        const each = Math.min(PER_LETTER, TYPING / letter.length);
        const late = (span, i) => {
          span.style.animationDelay = `${Math.round(i * each)}ms`;
          return span;
        };
        grey.replaceChildren(...letter.map((one, i) => late(h('span', 'typedin', one), i)));
        late(key, letter.length).classList.add('typedin');
      }
    }

    function hide() {
      shown = null;
      node.hidden = true;
      inner.replaceChildren();
      input.classList.remove('ghosted');
    }

    /** Draws what there is to offer. `force`: the box may have another height or width now. */
    function draw(force) {
      const next = find();
      const now = JSON.stringify([next, input.value, input.clientWidth]);
      if (now === made && !force) return;
      const isNew = now !== made;
      made = now;
      fit(0);
      if (!next) return hide();
      node.hidden = false;
      node.style.width = input.clientWidth ? `${input.clientWidth}px` : '';
      shown = next;
      input.classList.add('ghosted');
      if (isNew || !inner.firstChild) write(next);
      const height = inner.offsetHeight || 0;
      fit(height);
      // In a box that is as high as it gets, a rest that cannot be seen is not offered.
      if (height > Math.max(input.offsetHeight, input.scrollHeight) + 1) {
        fit(0);
        return hide();
      }
      node.style.height = input.offsetHeight ? `${input.offsetHeight}px` : '';
      node.scrollTop = input.scrollTop;
      const whole = `${next.chat}\n${next.whole}`;
      if (whole !== said) {
        said = whole;
        live.textContent = `Suggestion: ${next.whole} Press Tab to use it.`;
      }
    }

    function take() {
      const { rest } = shown;
      const end = input.value.length;
      input.focus();
      input.setSelectionRange(end, end);
      // This can be taken back with Ctrl+Z.
      if (!document.execCommand?.('insertText', false, rest)) input.setRangeText(rest, end, end, 'end');
      taken();
      away = input.value; // Nothing more is offered until the user types: Tab moves on.
      draw();
    }

    input.addEventListener('scroll', () => { node.scrollTop = input.scrollTop; });
    input.addEventListener('compositionstart', () => {
      isComposing = true;
      draw();
    });
    input.addEventListener('compositionend', () => {
      isComposing = false;
      draw();
    });
    // The cursor moved: it may have left the end of the text, or come back to it.
    for (const type of ['keyup', 'mouseup']) input.addEventListener(type, () => draw());
    document.addEventListener('selectionchange', () => { if (document.activeElement === input) draw(); });

    return {
      draw,
      /** The text of the box changed. */
      changed() { away = null; },
      /** No more for this text: it was brought back by the arrow keys. */
      putAway() {
        away = input.value;
        draw();
      },
      /** True when the key was for the grey text. */
      key(event) {
        const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
        if (event.isComposing || event.keyCode === 229 || shiftKey || ctrlKey || altKey || metaKey) return false;
        if (key !== 'Tab' && key !== 'ArrowRight' && key !== 'Escape') return false;
        draw();
        if (!shown || (key === 'Tab' && event.repeat)) return false;
        event.preventDefault(); // Escape does nothing else then: it does not stop the agent too.
        if (key === 'Escape') this.putAway();
        else take();
        return true;
      },
    };
  }

  /** ArrowUp and ArrowDown in an empty box: the user's earlier messages. A changed text stays. */
  function history({ input, list, put }) {
    let at = -1;
    let text = ''; // What was put into the box.
    return (event) => {
      const { key, shiftKey, ctrlKey, altKey, metaKey } = event;
      const up = key === 'ArrowUp';
      if ((!up && key !== 'ArrowDown') || shiftKey || ctrlKey || altKey || metaKey || event.isComposing) return false;
      const isBack = at >= 0 && input.value === text;
      if (!isBack) at = -1;
      if (!isBack && (!up || input.value)) return false;
      const { selectionStart: from, selectionEnd: to } = input;
      // Anywhere else in the text the keys move the cursor.
      if (isBack && (from !== to || (from !== text.length && !(up && from === 0)))) return false;
      const all = list();
      if (!all.length) return false;
      event.preventDefault();
      at = up ? Math.min(at + 1, all.length - 1) : at - 1;
      text = at < 0 ? '' : all[at];
      put(text);
      return true;
    };
  }

  Object.assign(ui, { greyText, history, suggestRules: rules });
})();
