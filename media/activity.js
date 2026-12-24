'use strict';

// Above the message box: the helpers an agent has at work, and the goal it works towards. Neither is
// part of the conversation.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, post, visible, setText } = ui;
  const byId = (id) => document.getElementById(id);

  const STATE = { running: 'at work', done: 'done', failed: 'failed', stopped: 'stopped' };
  const SIGN = { done: 'check', failed: 'close', stopped: 'stop' };
  const GOAL = { active: 'Working towards it', paused: 'Paused', blocked: 'Stuck', limited: 'Stopped at a limit', done: 'Reached' };

  const running = (helpers) => (helpers || []).filter((one) => one.status === 'running');

  const amount = (tokens) => (tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`);
  const time = (seconds) => (seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`);

  function helpersCard() {
    const [node, toggle, list] = ['helpers', 'helpers-toggle', 'helpers-list'].map(byId);
    const rows = new Map(); // id -> its line, which is changed and not made again
    const opened = new Set(); // The chats where the card was unfolded.
    const words = h('span', 'words');
    let chat = '';
    let made = '';
    toggle.append(icon('chevron'), words);
    const fold = () => {
      toggle.setAttribute('aria-expanded', String(opened.has(chat)));
      list.hidden = !opened.has(chat);
    };
    toggle.addEventListener('click', () => {
      if (!opened.delete(chat)) opened.add(chat);
      fold();
    });

    function row({ id }) {
      let line = rows.get(id);
      if (line) return line;
      line = { node: h('li'), sign: h('span', 'sign'), word: h('span', 'sr'), name: h('span', 'name'), detail: h('span', 'detail muted'), used: h('span', 'used muted') };
      line.sign.setAttribute('aria-hidden', 'true');
      line.node.append(line.sign, line.word, line.name, line.detail, line.used);
      rows.set(id, line);
      return line;
    }

    return function show(helpers, key) {
      const all = helpers || [];
      const next = JSON.stringify([all, key]);
      if (next === made) return; // This runs with every word an agent writes.
      made = next;
      chat = key;
      node.hidden = !all.length;
      for (const id of [...rows.keys()]) if (!all.some((one) => one.id === id)) rows.delete(id);
      const busy = running(all).length;
      const failed = all.filter((one) => one.status === 'failed').length;
      const count = busy || all.length;
      setText(words, `${count} ${count === 1 ? 'helper' : 'helpers'} ${busy ? 'at work' : 'done'}${failed ? `, ${failed} failed` : ''}`);
      node.classList.toggle('busy', !!busy);
      fold();
      const lines = all.map((one) => {
        const line = row(one);
        const status = Object.hasOwn(STATE, one.status) ? one.status : 'running';
        if (line.node.dataset.status !== status) {
          line.node.dataset.status = status;
          line.sign.replaceChildren(...(SIGN[status] ? [icon(SIGN[status])] : []));
          line.word.textContent = STATE[status];
        }
        setText(line.name, visible(one.name || 'Helper'));
        setText(line.detail, visible(one.detail || ''));
        setText(line.used, [Number.isFinite(one.tokens) && `${amount(one.tokens)} tokens`, Number.isFinite(one.seconds) && time(one.seconds)].filter(Boolean).join(' · '));
        line.node.title = [line.name.textContent, line.detail.textContent].filter(Boolean).join(': ');
        return line.node;
      });
      // Only where the order differs, so that nothing flickers.
      lines.forEach((line, i) => { if (list.childNodes[i] !== line) list.insertBefore(line, list.childNodes[i] || null); });
      while (list.childNodes.length > lines.length) list.lastChild.remove();
    };
  }

  function goalLine() {
    const [node, text, state, end] = ['goal', 'goal-text', 'goal-state', 'goal-end'].map(byId);
    let made = '';
    end.addEventListener('click', (event) => { if (!(event.detail > 1)) post('action', { name: 'clearGoal' }); });

    return function show(goal) {
      const next = JSON.stringify(goal || null);
      if (next === made) return;
      made = next;
      node.hidden = !goal;
      if (!goal) return;
      const status = Object.hasOwn(GOAL, goal.status) ? goal.status : 'active';
      node.dataset.status = status;
      text.textContent = `Goal: ${visible(goal.text || '')}`;
      state.textContent = [goal.rounds && `round ${goal.rounds}`, GOAL[status]].filter(Boolean).join(' · ');
      const reason = visible(goal.reason || '');
      node.title = [text.textContent, reason].filter(Boolean).join('\n');
      const label = status === 'done' ? 'Close the goal' : 'End the goal';
      end.title = label;
      end.setAttribute('aria-label', label);
    };
  }

  Object.assign(ui, { helpersCard, goalLine, running });
})();
