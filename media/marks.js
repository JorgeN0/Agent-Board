'use strict';

// A tile with two letters for each AI, like in the periodic table, and a colour of its own (`--agent` in
// chat.css). It is the same in the list, the strip, the graph and the plan usage, so that one look says who
// it is. The letters are unique: nobody has to tell the colours apart.

(() => {
  const ui = window.AgentBoardUI;
  const SIGNS = {
    claude: 'Cl', astra: 'Cx', gemini: 'Ge', grok: 'Gr', local: 'Lo', copilot: 'Co', cursor: 'Cu', qwen: 'Qw', kimi: 'Ki', vibe: 'Vi',
  };

  /** `isAlone`: no name stands beside it, so it says itself who it is. */
  ui.mark = (agent, label, isAlone) => {
    const name = ui.visible(label || agent || '');
    const node = ui.h('span', 'mark', Object.hasOwn(SIGNS, agent) ? SIGNS[agent] : name.slice(0, 2));
    node.setAttribute('data-agent', agent || '');
    node.title = name;
    if (isAlone) {
      node.setAttribute('role', 'img');
      node.setAttribute('aria-label', name);
    } else node.setAttribute('aria-hidden', 'true');
    return node;
  };
})();
