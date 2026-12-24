'use strict';

// The model and mode buttons, and attached images. The message box and the start page use both.

(() => {
  const ui = window.AgentBoardUI;
  const { h, iconButton, menu, visible } = ui;

  const MODE_LABEL = { ask: 'Ask', plan: 'Plan', edits: 'Accept edits', auto: 'Auto' };
  const MODE_DETAIL = {
    ask: 'Asks you before it changes files or runs commands.',
    plan: 'Looks around and proposes a plan, without changing anything.',
    edits: 'Changes files without asking, and still asks before other things.',
    auto: 'Decides by itself what is safe to do, without asking you each time.',
  };
  const EFFORT = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' };

  /** The modes an agent offers. Before it has said so, those that every agent has. */
  function modesOf(about) {
    const modes = about?.modes?.length ? about.modes : [{ id: 'ask' }, { id: 'plan' }];
    return modes.map(({ id, label, detail }) => ({
      id, label: label || MODE_LABEL[id] || id, detail: detail || MODE_DETAIL[id] || '',
    }));
  }

  /** The model that is picked, or else the one in use, as the program describes it. */
  function modelFor(models, options) {
    const find = (id) => models?.find((m) => m.id === id);
    return find(options.model) || find(options.modelInUse) || (options.model ? undefined : find('default'));
  }

  const SEARCH_ABOVE = 10;
  const offerOf = (about, id) => (Object.hasOwn(about, id) ? about[id] : undefined);

  /**
   * `get()` returns { agent, agents, label, about: {agent -> offers}, options, noModel, noMode,
   * isReview, isSwitching, canConnect }. `agent` may be a list, for one task each. `agents` are those
   * that can be picked. `set(options)` gets the whole new set, and `other(agent, model)` is called
   * for a model of another agent.
   */
  function pickers({ model, mode, container, get, set, other }) {
    const list = () => {
      const { agent, about } = get();
      const [first, ...others] = [].concat(agent).map((id) => modesOf(offerOf(about, id)));
      return first.filter((m) => others.every((all) => all.some((one) => one.id === m.id)));
    };
    const models = () => {
      const { agent, about } = get();
      const ids = [].concat(agent);
      return ids.length > 1 ? [] : offerOf(about, ids[0])?.models || [];
    };
    const agentLabel = () => {
      const { agent, agents, label } = get();
      const id = [].concat(agent)[0];
      return visible(agents.find((a) => a.id === id)?.label || label || id || '');
    };
    const change = (more) => {
      const next = { model: null, effort: null, mode: null, ...get().options, ...more };
      // What was in use says nothing about a new choice.
      if ('model' in more) delete next.modelInUse;
      if ('model' in more || 'effort' in more) delete next.effortInUse;
      set(next);
      draw();
    };
    const effortName = (id) => EFFORT[id] || id;

    function draw() {
      const { options, noModel, noMode, isSwitching } = get();
      const all = models();
      const labelOf = (id) => visible(all.find((m) => m.id === id)?.label || id);
      model.hidden = !!noModel;
      const name = agentLabel();
      const chosen = [options.model && labelOf(options.model), options.effort && effortName(options.effort)].filter(Boolean);
      const rest = chosen.map((part) => ` · ${part}`).join('');
      const made = JSON.stringify([isSwitching, name, rest]);
      // Only when it changed: this runs with every word an agent writes.
      if (made !== model.dataset.made) {
        model.dataset.made = made;
        model.replaceChildren(h('span', 'agentname', isSwitching ? 'Switching…' : name),
          ...(rest && !isSwitching ? [h('span', 'modelname', rest)] : []));
      }
      model.setAttribute('aria-disabled', String(!!isSwitching));
      const inUse = [
        !options.model && options.modelInUse && labelOf(options.modelInUse),
        !options.effort && options.effortInUse && `effort ${effortName(options.effortInUse)}`,
      ].filter(Boolean).join(', ');
      model.title = isSwitching ? 'Switching…'
        : `${name}${rest || ' · Default model'}${inUse ? ` (in use: ${inUse})` : ''}. Change the AI or the model`;
      model.setAttribute('aria-label', model.title);
      const modes = list();
      const now = modes.find((m) => m.id === (options.mode || 'ask'));
      mode.hidden = !!noMode || !modes.length;
      mode.textContent = now?.label || MODE_LABEL[options.mode] || 'Ask';
      mode.dataset.mode = options.mode || 'ask';
      mode.title = `${now?.detail || ''} (Shift+Tab changes the mode)`.trim();
      mode.setAttribute('aria-label', `Mode: ${mode.textContent}`);
    }

    /** The models of one agent. "Default" means that nothing is chosen, so that the program decides. */
    function itemsOf(id, isPresent, refused) {
      const { about, options } = get();
      const known = offerOf(about, id)?.models || [];
      const all = known.some((m) => m.id === 'default') ? known
        : [{ id: 'default', label: known.length ? 'Default' : 'Default model' }, ...known];
      return all.map((m) => {
        const chosen = m.id === 'default' ? null : m.id;
        return {
          label: visible(m.label || m.id),
          detail: m.detail && visible(m.detail),
          checked: isPresent && m.id === (options.model ?? 'default'),
          disabled: refused,
          run: () => (isPresent
            ? change({ model: chosen, effort: m.efforts?.includes(options.effort) ? options.effort : null })
            : other(id, chosen)),
        };
      });
    }

    function openModels() {
      const { agent, agents, options, isReview, isSwitching, canConnect } = get();
      if (model.hidden || isSwitching) return;
      const here = [].concat(agent)[0];
      const current = modelFor(models(), options);
      const offered = agents.some((a) => a.id === here) ? agents : [{ id: here, label: agentLabel(), canReview: true }, ...agents];
      const groups = [];
      for (const one of offered) {
        const refused = !!isReview && !one.canReview && one.id !== here;
        const title = visible(one.label || one.id);
        const note = [one.isLocal && 'free, on this computer', refused && 'cannot review'].filter(Boolean).join(' · ');
        groups.push({ title, note, name: note ? `${title}, ${note}` : title, items: itemsOf(one.id, one.id === here, refused) });
        if (one.id !== here || !current?.efforts?.length) continue;
        const used = options.effort || options.effortInUse || current.defaultEffort;
        groups.push({
          title: 'How hard it thinks',
          items: current.efforts.map((id) => ({
            label: effortName(id),
            checked: id === used,
            run: () => change({ effort: id }),
          })),
        });
      }
      const count = groups.reduce((sum, group) => sum + group.items.length, 0);
      if (canConnect) groups.push({ always: true, items: [{ label: 'Connect more AIs…', run: () => ui.openConnect() }] });
      menu(model, container, 'AI and model', groups, { search: count > SEARCH_ABOVE && 'Search models' });
    }

    model.addEventListener('click', openModels);
    mode.addEventListener('click', () => menu(mode, container, 'Mode', [{
      items: list().map((m) => ({
        label: m.label, detail: m.detail, mode: m.id, checked: m.id === (get().options.mode || 'ask'),
        run: () => change({ mode: m.id }),
      })),
    }]));

    return {
      draw,
      openModels,
      offers: (id) => list().some((m) => m.id === id),
      setMode: (id) => { if (list().some((m) => m.id === id)) change({ mode: id }); },
      nextMode() {
        const modes = list();
        if (get().noMode || !modes.length) return false;
        const at = modes.findIndex((m) => m.id === (get().options.mode || 'ask'));
        change({ mode: modes[(at + 1) % modes.length].id });
        return true;
      },
    };
  }

  const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const MAX_IMAGES = 5;
  const MAX_BYTES = 5 * 1024 * 1024;

  /** Images waiting to be sent with what is written in one box. Each chat has its own. */
  function attachments({ thumbs, refused, attach, file, target, allowed, changed }) {
    const store = new Map(); // key -> [{name, mime, src}]; src is empty while it is being read
    let key = '';
    const items = () => store.get(key) || [];

    function draw() {
      thumbs.replaceChildren(...items().map((image) => {
        const box = h('span', 'thumb');
        const img = h('img');
        img.src = image.src;
        img.alt = image.name;
        box.append(img, iconButton('close', `Remove ${image.name}`, () => {
          store.set(key, items().filter((other) => other !== image));
          refused.hidden = true;
          draw();
          changed();
        }));
        return box;
      }));
      thumbs.hidden = !items().length;
    }

    /** Why an image cannot join the others, or nothing. */
    function problem(name, type, size) {
      if (!allowed()) return 'This model cannot look at images.';
      if (!TYPES.includes(type)) return `"${name}" was not added. Only PNG, JPEG, GIF and WebP images can be attached.`;
      if (size > MAX_BYTES) return `"${name}" was not added. An image can be at most 5 MB.`;
      if (items().length >= MAX_IMAGES) return `"${name}" was not added. At most 5 images fit in one message.`;
    }

    function report(problems) {
      refused.textContent = [...new Set(problems)].join(' ');
      refused.hidden = !problems.length;
      draw();
      changed();
    }

    /** Images from the host, as `message()` gives them: those of a waiting message. */
    function put(given) {
      if (!given.length) return;
      const problems = [];
      for (const { name = 'image', mime, data } of given) {
        const size = Math.floor((String(data).length * 3) / 4) - (/=*$/.exec(data)[0].length);
        const why = problem(name, mime, size);
        if (why) problems.push(why);
        else store.set(key, [...items(), { name, mime, src: `data:${mime};base64,${data}` }]);
      }
      report(problems);
    }

    function add(files) {
      const problems = [];
      const into = key;
      for (const one of files) {
        const name = one.name || 'image';
        const why = problem(name, one.type, one.size);
        if (why) problems.push(why);
        else {
          const image = { name, mime: one.type, src: '' };
          store.set(into, [...items(), image]);
          const reader = new FileReader();
          reader.onload = () => {
            image.src = String(reader.result);
            draw();
            changed();
          };
          reader.onerror = () => {
            store.set(into, (store.get(into) || []).filter((other) => other !== image));
            refused.textContent = `"${name}" could not be read.`;
            refused.hidden = false;
            draw();
          };
          reader.readAsDataURL(one);
        }
      }
      report(problems);
    }

    attach.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      add([...file.files]);
      file.value = '';
    });
    target.addEventListener('paste', (event) => {
      const files = [...(event.clipboardData?.files || [])];
      if (!files.length) return;
      event.preventDefault();
      add(files);
    });
    target.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    });
    target.addEventListener('drop', (event) => {
      const files = [...(event.dataTransfer?.files || [])];
      if (!files.length) return;
      event.preventDefault();
      add(files);
    });

    return {
      put,
      show(next) {
        key = next;
        refused.hidden = true;
        draw();
      },
      count: (of = key) => (store.get(of) || []).length,
      /** What goes to the host, or null while an image is still being read. */
      message: () => (items().some((image) => !image.src) ? null
        : items().map(({ name, mime, src }) => ({ name, mime, data: src.slice(src.indexOf(',') + 1) }))),
      /** Empties the box, and returns what was in it so that it can be put back. */
      take(of = key) {
        const taken = store.get(of) || [];
        store.delete(of);
        if (of === key) draw();
        return taken;
      },
      restore(of, images) {
        if (!images?.length || store.get(of)?.length) return;
        store.set(of, images);
        if (of === key) draw();
      },
    };
  }

  Object.assign(ui, { pickers, attachments, modelFor, MODE_LABEL });
})();
