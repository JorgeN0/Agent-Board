'use strict';

// The box for a new task on the home page: say what should be done, and by whom.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, post, visible } = ui;
  const MOST = 4; // Tasks at once.

  /**
   * `about()` returns what each agent offers, `agents()` those that can be picked and `others()` those
   * that can be turned on. `draft` keeps the text across reloads, and `memory` who was chosen,
   * with the model and effort.
   */
  function startPage({ about, agents, others, draft, memory }) {
    const byId = (id) => document.getElementById(id);
    const node = byId('start');
    const list = byId('tasks');
    const input = byId('start-input');
    const go = byId('start-go');
    const short = byId('start-name');
    const behind = byId('start-bg');
    const branch = byId('start-branch');
    const fromNote = byId('start-from');
    const attach = byId('start-attach');
    const note = byId('start-note');
    const group = byId('start-who');
    const several = byId('start-several');
    const setup = byId('start-team');
    const leads = byId('start-lead');
    const cost = byId('start-cost');
    const hows = { together: byId('start-together'), compare: byId('start-comparing') };
    const boxes = new Map(); // agent -> { line, row, box, words, model }
    const offers = new Map(); // agent that is not turned on -> { line, name, turnOn }
    // `several`: the area is open. `one`: who it was before. `ids`: who is ticked. `models`: agent -> model.
    let who = memory.get() || { ids: [] };
    who = { ...who, ids: who.ids || [], several: !!(who.several ?? who.compare), together: who.together ?? !who.compare };
    let last = ''; // Who was chosen when the options were last looked at.
    let options = { model: null, effort: null, mode: null };
    let pending = null; // What was picked before the page was made again, until the models are known.
    let sent = false; // A task is being made.
    let usual = ''; // The branch new tasks start from.
    let from = ''; // Another one that was picked for the next task only.
    let waiting = ''; // The agent that is being turned on.
    let scrolled = 0; // Where the list was.

    const isSeveral = () => who.several && agents().length > 1;
    const known = (ids) => agents().map((a) => a.id).filter((id) => ids.includes(id)); // In the order of the list.
    /** The one AI that does the task. */
    const single = () => known([who.one])[0] || agents()[0]?.id;
    const chosen = () => (isSeveral() ? known(who.ids).slice(0, MOST) : [single()]);
    const leadOf = (ids) => (ids.includes(who.lead) ? who.lead : ids[0]);
    const modelsOf = (id) => about()[id]?.models || [];
    /** The model that was picked for one of several AIs, or null if it uses its own. */
    function modelOf(id) {
      const picked = who.models && Object.hasOwn(who.models, id) ? who.models[id] : null;
      return picked !== 'default' && modelsOf(id).some((m) => m.id === picked) ? picked : null;
    }

    const images = ui.attachments({
      thumbs: byId('start-thumbs'), refused: byId('start-refused'), attach,
      file: byId('start-file'), when: () => !node.hidden, allowed: () => true, changed: () => enable(),
    });
    const picks = ui.pickers({
      model: byId('start-model'), mode: byId('start-mode'), effort: byId('start-effort'), container: byId('start-menu'),
      get: () => {
        const ids = chosen();
        return {
          agent: ids.length ? ids : [single()], agents: agents(), about: about(), options,
          noModel: isSeveral(), canConnect: true, others: others(),
          isSwitching: !!waiting, waitWord: 'Checking…',
        };
      },
      set: (next) => {
        const isPick = next.model !== options.model || next.effort !== options.effort;
        options = next;
        if (isPick) keep();
        paint();
      },
      turnOn: (id) => turnOn(id),
      // Another agent's model: the text stays, and the mode if it is offered there.
      other: (id, chosenModel) => {
        choose({ one: id });
        options = { ...options, model: chosenModel };
        keep();
        picks.draw();
      },
    });
    const paint = () => { byId('start-composer').dataset.mode = options.mode || 'ask'; };
    const fit = () => ui.grow(input);

    function enable() {
      for (const control of [input, short, attach, several, branch, ...['input', 'button', 'select'].flatMap((kind) => [...setup.querySelectorAll(kind)])]) control.disabled = sent;
      go.disabled = sent || !input.value.trim() || images.isReading() || (isSeveral() && chosen().length < 2);
      go.title = sent ? 'Starting…' : 'Start the task';
      go.setAttribute('aria-label', go.title);
      short.hidden = !input.value.trim();
      behind.hidden = short.hidden;
      behind.disabled = go.disabled;
    }

    function drawBranch() {
      branch.hidden = !usual;
      if (from === usual) from = '';
      const name = visible(from || usual);
      branch.textContent = `From ${name}`;
      branch.title = `The new task starts from the last commit on ${name}`;
      fromNote.hidden = !from;
      fromNote.textContent = from ? `To finish this task, the main folder has to be on ${name}.` : '';
    }

    /** A check box or radio button with its words. */
    function choice(type, name, value, onChange) {
      const row = h('label', 'option');
      const box = h('input');
      box.type = type;
      box.name = name;
      box.value = value;
      box.addEventListener('change', () => onChange(box));
      const words = h('span', 'words');
      row.append(box, words);
      return { row, box, words };
    }

    function agentBox(id) {
      let one = boxes.get(id);
      if (one) return one;
      one = choice('checkbox', 'start-who', id, (box) => tick(id, box));
      one.model = h('select', 'modelpick');
      one.model.addEventListener('change', () => choose({ models: { ...who.models, [id]: one.model.value } }));
      one.line = h('div', 'wholine');
      one.line.append(one.row, one.model);
      boxes.set(id, one);
      return one;
    }

    /** The models of one of several AIs, once it is ticked and has more than one. */
    function drawModels(one, id, label) {
      const known = modelsOf(id);
      one.model.hidden = !one.box.checked || known.length < 2;
      const all = [{ id: 'default', label: 'Default model' }, ...known.filter((m) => m.id !== 'default')];
      const made = JSON.stringify(all.map((m) => [m.id, m.label]));
      if (made !== one.made) {
        one.made = made;
        one.model.replaceChildren(...all.map((m) => {
          const option = h('option', '', visible(m.label || m.id));
          option.value = m.id;
          return option;
        }));
      }
      one.model.value = modelOf(id) ?? 'default';
      one.model.setAttribute('aria-label', `Model of ${visible(label || id)}`);
    }

    /** An AI whose program is on this computer, but which the user has not turned on. */
    function offerLine({ id, label }) {
      let one = offers.get(id);
      if (!one) {
        one = { line: h('div', 'wholine'), name: h('span', 'words muted'), turnOn: button('secondary small', '', () => turnOn(id)) };
        one.line.append(one.name, one.turnOn);
        offers.set(id, one);
      }
      const name = visible(label || id);
      one.name.textContent = name;
      one.turnOn.textContent = waiting === id ? 'Checking…' : 'Turn on';
      one.turnOn.setAttribute('aria-label', `${one.turnOn.textContent} ${name}`);
      one.turnOn.setAttribute('aria-disabled', String(!!waiting));
      return one.line;
    }
    const connectMore = button('quiet small', 'Connect another AI…', () => ui.openConnect());

    /** The host checks the program and asks the user. It says `used` when that is over. */
    function turnOn(id) {
      if (waiting) return;
      waiting = id;
      drawWho();
      picks.draw();
      ui.turnOn(id);
    }

    const names = (ids) => ids.map((id) => visible(agents().find((a) => a.id === id)?.label || id));
    const sentence = (all) => (all.length < 2 ? all.join('') : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`);

    /** What it can use of the plans, before it starts. */
    function price(ids) {
      if (ids.length < 2) return 'Tick at least 2 AIs.';
      const paid = ids.filter((id) => !agents().find((a) => a.id === id)?.isLocal);
      const who_ = paid.length
        ? `using the ${paid.length > 1 ? 'plans' : 'plan'} of ${sentence(names(paid))}` : 'free, on this computer';
      return who.together ? `Sends up to ${2 * ids.length + 1} messages in all, ${who_}.`
        : `Sends ${ids.length} messages, one each, ${who_}.`;
    }

    let leadsMade = '';

    function drawWho() {
      const all = agents();
      const many = isSeveral();
      const ids = chosen();
      several.hidden = many;
      several.setAttribute('aria-expanded', String(many));
      setup.hidden = !many;
      const nodes = all.map(({ id, label, isLocal }) => {
        const one = agentBox(id);
        one.words.textContent = visible(label || id);
        if (isLocal) one.words.append(h('span', 'muted', ' · on this computer'));
        one.box.checked = ids.includes(id);
        drawModels(one, id, label);
        return one.line;
      });
      const more = others();
      nodes.push(...more.map(offerLine), connectMore);
      for (const id of boxes.keys()) if (!all.some((a) => a.id === id)) boxes.delete(id);
      for (const id of offers.keys()) if (!more.some((a) => a.id === id)) offers.delete(id);
      // Only when the agents changed: moving a box takes the focus from it.
      if (nodes.length !== group.children.length || nodes.some((n, i) => group.children[i] !== n)) group.replaceChildren(...nodes);
      for (const [how, box] of Object.entries(hows)) box.checked = (how === 'together') === who.together;
      const lead = leadOf(ids);
      const made = JSON.stringify([ids, names(ids)]);
      if (made !== leadsMade) {
        leadsMade = made;
        leads.replaceChildren(...ids.map((id, i) => {
          const one = choice('radio', 'start-lead', id, () => choose({ lead: id }));
          one.words.textContent = names(ids)[i];
          return one.row;
        }));
      }
      for (const box of leads.querySelectorAll('input')) box.checked = box.value === lead;
      byId('start-leads').hidden = !who.together || ids.length < 2;
      cost.textContent = many ? price(ids) : '';
    }

    /** Saves what the user picked, without the mode: that is for one chat. */
    function keep() {
      pending = null;
      who = { ...who, picked: { of: chosen().join(), model: options.model, effort: options.effort } };
      memory.set(who);
    }

    /** Puts back what was picked, as far as it is still offered. */
    function restore() {
      if (!pending || pending.of !== chosen().join()) return;
      const models = modelsOf(pending.of);
      if (!models.length) return;
      const model = models.find((m) => m.id === pending.model)?.id ?? null;
      const effort = ui.modelFor(models, { model })?.efforts?.find((id) => id === pending.effort) ?? null;
      options = { ...options, model, effort };
      pending = null;
    }

    /** Model and effort belong to one agent, and a mode may not be offered by the new ones. */
    function settle() {
      const now = chosen().join();
      if (!now) return;
      if (now === last) return restore();
      const was = options.mode;
      if (last) {
        options = { model: null, effort: null, mode: was };
        pending = null;
        who = { ...who, picked: undefined };
        memory.set(who);
      } else if (who.picked?.of === now && chosen().length === 1) pending = who.picked;
      last = now;
      restore();
      note.hidden = !was || picks.offers(was);
      if (!note.hidden) {
        options.mode = null;
        note.textContent = `Mode set back to Ask: ${ui.MODE_LABEL[was] || was} is not offered here.`;
      }
    }

    function choose(more) {
      who = { ...who, ...more };
      memory.set(who);
      settle();
      drawWho();
      picks.draw();
      paint();
      enable();
    }

    function tick(id, box) {
      const on = chosen();
      const next = box.checked ? [...on, id] : on.filter((one) => one !== id);
      if (next.length <= MOST) return choose({ ids: next });
      box.checked = false;
      cost.textContent = `At most ${MOST} at once`;
    }

    several.addEventListener('click', () => {
      const all = agents().map((a) => a.id);
      if (all.length < 2) return ui.openConnect('Working with several AIs needs a second one. Connect one here.');
      const one = single();
      // The one that was chosen, those ticked before, or else the next one.
      const before = known(who.ids).filter((id) => id !== one);
      const ids = known([one, ...(before.length ? before : all.filter((id) => id !== one).slice(0, 1))]).slice(0, MOST);
      choose({ several: true, one, ids });
      group.querySelector('input').focus();
    });
    byId('start-one').addEventListener('click', () => {
      choose({ several: false });
      several.focus();
    });
    for (const [how, box] of Object.entries(hows)) box.addEventListener('change', () => choose({ together: how === 'together' }));

    /** `background`: the home page stays. */
    function start(background) {
      const text = input.value.trim();
      const attached = images.message();
      const ids = chosen();
      if (sent || !text || !attached || (isSeveral() && ids.length < 2)) return;
      sent = true; // The text stays until a chat is shown, in case no task could be made.
      enable();
      const models = Object.fromEntries(ids.map((id) => [id, modelOf(id)]).filter(([, model]) => model));
      post('newTask', {
        text, agents: ids, images: attached,
        ...(ids.length > 1 && Object.keys(models).length && { models }),
        ...(ids.length > 1 && who.together && { together: true, lead: leadOf(ids) }),
        ...(short.value.trim() && { name: short.value.trim() }),
        ...(from && { base: from }),
        ...(background && { background: true }),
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
      if (!event.repeat) start(event.altKey);
    });
    go.addEventListener('click', (event) => { if (event.detail < 2) start(); });
    behind.addEventListener('click', (event) => {
      if (event.detail > 1) return;
      start(true);
      input.focus();
    });
    // Asked for on each press: branches come and go.
    branch.addEventListener('click', () => post('branches'));

    /** The next task goes to one agent again, from the usual branch. */
    function done() {
      sent = false;
      from = '';
      short.value = '';
      draft.set('');
      images.take('');
      // Several would use several plans without a word.
      if (isSeveral()) choose({ several: false });
      drawBranch();
    }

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
        if (sent) done();
      },
      /** The task was started in the background: this page stays, ready for the next. */
      started() {
        if (!sent) return;
        done();
        input.value = '';
        enable();
        fit();
        input.focus();
      },
      /** The branch new tasks start from today. */
      usual(name) {
        usual = typeof name === 'string' ? name : '';
        drawBranch();
      },
      /** The answer to a press on the branch button. */
      branches({ usual: now, names }) {
        if (node.hidden || sent) return;
        usual = now;
        drawBranch();
        const items = names.map((name) => ({
          label: visible(name),
          checked: name === (from || usual),
          ...(name === usual && { detail: 'The main folder is on it' }),
          run() {
            from = name;
            drawBranch();
          },
        }));
        ui.menu(branch, byId('start-menu'), 'Start from', [{ title: 'Start from', items }], { search: items.length > 8 && 'Search branches' });
      },
      failed(text) {
        sent = false;
        if (text && !input.value) input.value = text;
        edited();
      },
      /** What can be picked has changed, or what it offers. */
      draw() {
        restore();
        drawWho();
        picks.draw();
        enable();
      },
      /** The host is done with turning an agent on, or the user said no. */
      used(id) {
        if (waiting !== id) return;
        waiting = '';
        const isOn = agents().some((a) => a.id === id);
        if (!isOn || sent) {
          drawWho();
          picks.draw();
        } else if (!isSeveral()) choose({ one: id });
        else {
          choose({ ids: [...chosen(), id].slice(0, MOST) });
          boxes.get(id).box.focus();
        }
      },
      put: images.put,
    };
  }

  ui.startPage = startPage;
})();
