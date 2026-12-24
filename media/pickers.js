'use strict';

// The model and mode buttons, and attached images. The message box and the start page use both.

(() => {
  const ui = window.AgentBoardUI;
  const { h, iconButton, menu } = ui;

  const MODES = ['ask', 'plan', 'edits', 'auto'];
  const MODE_LABEL = { ask: 'Ask', plan: 'Plan', edits: 'Accept edits', auto: 'Auto' };
  const MODE_DETAIL = {
    ask: 'Asks you before it changes files or runs commands.',
    plan: 'Looks around and proposes a plan, without changing anything.',
    edits: 'Changes files without asking, and still asks before other things.',
    auto: 'Decides by itself what is safe to do, without asking you each time.',
  };
  const EFFORT = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum' };

  /** The modes an agent offers. Before it has said so, those it is known to have. */
  function modesOf(agent, about) {
    const modes = about?.modes?.length ? about.modes
      : MODES.filter((id) => agent !== 'astra' || id !== 'edits').map((id) => ({ id }));
    return modes.map(({ id, label, detail }) => ({
      id, label: label || MODE_LABEL[id] || id, detail: detail || MODE_DETAIL[id] || '',
    }));
  }

  /** The model that is picked, or else the one in use, as the program describes it. */
  function modelFor(models, options) {
    const find = (id) => models?.find((m) => m.id === id);
    return find(options.model) || find(options.modelInUse) || (options.model ? undefined : find('default'));
  }

  /**
   * `get()` returns { agent, about: {claude, astra}, options, noModel, noMode }. `agent` may be
   * `both`. `set(options)` gets the whole new set.
   */
  function pickers({ model, mode, container, get, set }) {
    const list = () => {
      const { agent, about } = get();
      if (agent !== 'both') return modesOf(agent, about[agent]);
      const other = modesOf('astra', about.astra).map((m) => m.id);
      return modesOf('claude', about.claude).filter((m) => other.includes(m.id));
    };
    const models = () => {
      const { agent, about } = get();
      return agent === 'both' ? [] : about[agent]?.models || [];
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
      const { options, noModel, noMode } = get();
      const all = models();
      const labelOf = (id) => all.find((m) => m.id === id)?.label || id;
      model.hidden = !!noModel || !all.length;
      const name = options.model ? labelOf(options.model) : 'Default';
      model.textContent = options.effort ? `${name} · ${effortName(options.effort)}` : name;
      const inUse = [
        !options.model && options.modelInUse && labelOf(options.modelInUse),
        !options.effort && options.effortInUse && `effort ${effortName(options.effortInUse)}`,
      ].filter(Boolean).join(', ');
      model.title = `Model: ${model.textContent}${inUse ? ` (in use: ${inUse})` : ''}`;
      model.setAttribute('aria-label', model.title);
      const modes = list();
      const now = modes.find((m) => m.id === (options.mode || 'ask'));
      mode.hidden = !!noMode || !modes.length;
      mode.textContent = now?.label || MODE_LABEL[options.mode] || 'Ask';
      mode.dataset.mode = options.mode || 'ask';
      mode.title = `${now?.detail || ''} (Shift+Tab changes the mode)`.trim();
      mode.setAttribute('aria-label', `Mode: ${mode.textContent}`);
    }

    function openModels() {
      const all = models();
      if (model.hidden) return;
      const { options } = get();
      const current = modelFor(all, options);
      // "Default" means that nothing is chosen, so that the program decides.
      const items = all.map((m) => ({
        label: m.label || m.id,
        detail: m.detail,
        checked: m.id === (options.model ?? 'default'),
        run: () => change({
          model: m.id === 'default' ? null : m.id,
          effort: m.efforts?.includes(options.effort) ? options.effort : null,
        }),
      }));
      if (!all.some((m) => m.id === 'default')) {
        items.unshift({ label: 'Default', checked: !options.model, run: () => change({ model: null, effort: null }) });
      }
      const groups = [{ title: 'Model', items }];
      if (current?.efforts?.length) {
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
      menu(model, container, 'Model', groups);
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
      count: () => items().length,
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
