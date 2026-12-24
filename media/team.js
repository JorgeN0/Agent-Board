'use strict';

// The strip under the head of a chat whose agent is in a team: the step, who is in it, and what the
// user can do when it waits.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, post, visible } = ui;
  const STATE = { working: ['working', 'working'], 'needs you': ['needs', 'needs you'], background: ['working', 'helpers at work'], idle: ['idle', 'idle'] };
  const ACTIONS = [['retry', 'Try Again'], ['skip', 'Go On Without It'], ['end', 'End']];

  const sentence = (all) => (all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`);

  /** What happens in the present step, in words. */
  function doing(team) {
    const members = team.members || [];
    const lead = visible(members.find((m) => m.isLead)?.label || 'The lead');
    const others = members.filter((m) => !m.isLead && !m.isOut).map((m) => visible(m.label || ''));
    if (team.step === 'work') return 'Everyone does the task';
    if (team.step === 'combine') return `${lead} puts the work together`;
    if (team.step === 'check') return `${sentence(others)} ${others.length > 1 ? 'check' : 'checks'} the result`;
    return team.step === 'fix' ? `${lead} fixes what they found` : '';
  }

  function teamStrip({ node, live }) {
    let team = null;
    let said = '';
    let drawn = ''; // What the strip was made from.

    function member(one) {
      const [shape, word] = Object.hasOwn(STATE, one.status) ? STATE[one.status] : STATE.idle;
      const item = button('quiet member', undefined, () => post('team', { name: 'show', member: one.key }));
      item.classList.toggle('out', !!one.isOut);
      item.dataset.key = `member ${one.key}`;
      if (one.key === ui.key) item.setAttribute('aria-current', 'true');
      const name = visible(one.label || '');
      const dot = h('span', `taskdot ${shape === 'idle' && team.status === 'done' && !one.isOut ? 'done' : shape}`);
      dot.setAttribute('aria-hidden', 'true');
      item.append(dot, h('span', 'membername', name));
      const leads = one.isLead && team.kind !== 'check'; // In a check nobody leads anything.
      if (leads) item.append(h('span', 'leadmark', 'lead'));
      if (one.isOut) item.append(h('span', 'muted', 'left out'));
      else item.append(h('span', 'sr', word));
      item.title = [name, leads && 'leads', one.isOut ? 'left out' : word].filter(Boolean).join(', ');
      return item;
    }

    /** The lines that change with a step, and what a screen reader is told about them. */
    function words() {
      const steps = team.steps || [];
      const at = `step ${steps.indexOf(team.step) + 1} of ${steps.length}`;
      const reason = visible(team.reason || '');
      const members = team.members || [];
      const names = (list) => list.map((m) => visible(m.label || ''));
      if (team.status === 'done') {
        const lead = members.find((m) => m.isLead);
        // Seen from the chat of another one, it is not clear where the work ended up.
        const where = team.kind !== 'check' && lead && lead.key !== ui.key && `${visible(lead.label || '')} has the result.`;
        return { line: ['The team has finished.', reason, where].filter(Boolean).join(' ') };
      }
      if (team.status === 'ended') {
        const busy = names(members.filter((m) => ['working', 'background', 'needs you'].includes(m.status)));
        return { line: busy.length ? `The teamwork has ended. ${sentence(busy)} ${busy.length > 1 ? 'are' : 'is'} still working.` : '' };
      }
      if (team.status === 'paused') return { line: `Team · ${at} · Paused`, reason: reason || 'The team waits for you.' };
      // A question in another chat of the team cannot be seen from here.
      const asking = names(members.filter((m) => m.status === 'needs you' && m.key !== ui.key));
      const what = asking.length ? `${sentence(asking)} ${asking.length > 1 ? 'need' : 'needs'} your answer` : doing(team);
      return { line: `Team · ${at} · ${what}`, reason: '' };
    }

    /** `isNew`: a chat is drawn, which is not news. */
    function show(next, isNew) {
      team = next || null;
      // The same state arrives again and again. Drawing it would swap the button under the pointer.
      const made = JSON.stringify([team, ui.key]);
      if (made === drawn) return;
      drawn = made;
      node.hidden = !team;
      const held = node.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
      if (!team) {
        node.replaceChildren();
        said = '';
        return;
      }
      const { line, reason } = words();
      const parts = [];
      if (line) {
        const first = h('p', team.status === 'running' || team.status === 'paused' ? 'teamline' : 'teamover muted', line);
        first.title = line;
        parts.push(first);
      }
      const members = h('div', 'teammembers');
      members.append(...(team.members || []).map(member));
      parts.push(members);
      if (reason) {
        parts.push(h('p', 'teamreason', reason));
        const buttons = h('div', 'teambuttons');
        buttons.append(...ACTIONS.map(([name, label]) => {
          const item = button('secondary', label, (event) => { if (!(event.detail > 1)) post('team', { name }); });
          item.dataset.key = name;
          return item;
        }));
        parts.push(buttons);
      }
      node.replaceChildren(...parts);
      if (held) [...node.querySelectorAll('button')].find((b) => b.dataset.key === held)?.focus();
      const news = [line, reason].filter(Boolean).join('. ') || 'The teamwork has ended.';
      if (!isNew && news !== said) live.textContent = news;
      said = news;
    }

    return {
      show,
      /** Whether there is a team that is not over yet. */
      isOn: () => team?.status === 'running' || team?.status === 'paused',
      isRunning: () => team?.status === 'running',
    };
  }

  ui.teamStrip = teamStrip;
})();
