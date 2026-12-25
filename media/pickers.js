'use strict';

// The model and mode buttons, the effort slider, and attached images. The message box and the start
// page use them all.

(() => {
  const ui = window.AgentBoardUI;
  const { h, button, iconButton, menu, visible } = ui;

  const MODE_LABEL = { ask: 'Ask', plan: 'Plan', edits: 'Accept edits', auto: 'Auto', all: 'Allow all' };
  const MODE_DETAIL = {
    ask: 'Asks you before it changes files or runs commands.',
    plan: 'Looks around and proposes a plan, without changing anything.',
    edits: 'Changes files without asking, and still asks before other things.',
    auto: 'Decides by itself what is safe to do, without asking you each time.',
    all: 'Does everything without asking you. You confirm this first.',
  };
  const EFFORT = {
    none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum', ultra: 'Ultra',
    ultracode: 'Ultracode',
  };
  const LEVELS = Object.keys(EFFORT);
  const MOST = ['max', 'ultra', 'ultracode']; // The bar is many-coloured here, and at the last stop of any model.
  const BEYOND = ['ultra', 'ultracode']; // More than thinking hard: several agents may work at once.
  const SPARKS = 12;
  const effortName = (id) => (Object.hasOwn(EFFORT, id) ? EFFORT[id] : visible(id));

  /** The levels of effort of a model, from little to much. Unknown ones stay as the program has them. */
  function effortsOf(model) {
    const efforts = model?.efforts || [];
    return efforts.every((id) => LEVELS.includes(id)) ? LEVELS.filter((id) => efforts.includes(id)) : efforts;
  }

  /** The modes an agent offers. Before it has said so, those that every agent has. */
  function modesOf(about) {
    const modes = about?.modes?.length ? about.modes : [{ id: 'ask' }, { id: 'plan' }];
    // The last one is not the agent's: Agent Board says yes for the user.
    return [...modes.filter(({ id }) => id !== 'all'), { id: 'all' }].map(({ id, label, detail }) => ({
      id, label: label || MODE_LABEL[id] || id, detail: detail || MODE_DETAIL[id] || '',
    }));
  }

  /** The model that is picked, or else the one in use, as the program describes it. */
  function modelFor(models, options) {
    const find = (id) => models?.find((m) => m.id === id);
    return find(options.model) || find(options.modelInUse) || (options.model ? undefined : find('default'));
  }

  const STEPS = { ArrowLeft: -1, ArrowDown: -1, PageDown: -1, ArrowRight: 1, ArrowUp: 1, PageUp: 1, Home: -Infinity, End: Infinity };

  /** Where the thumb is drawn for a value: near a stop it stays behind a little, so the stop can be felt. */
  function held(value) {
    const stop = Math.round(value);
    const off = value - stop;
    return stop + 2 * off * Math.abs(off);
  }

  /**
   * A slider in `node` for how hard the AI thinks, with a stop for each level of the model. The thumb
   * follows the mouse and glides to the nearest stop when it is let go: only then `pick(level)` is
   * called. `pick(null)` leaves it to the model again.
   */
  function effortSlider(node, pick) {
    const range = h('input');
    range.type = 'range';
    range.min = '0';
    range.step = 'any'; // It moves freely between the stops.
    range.setAttribute('aria-label', 'Effort');
    const filled = h('span', 'filled');
    const knob = h('span', 'knob'); // The browser's own cannot glide, so it is there but not seen.
    const rail = h('span', 'rail');
    const stops = h('span', 'stops');
    const sparks = h('span', 'sparks');
    rail.append(filled, stops, sparks, knob);
    const slider = h('span', 'slider');
    slider.append(rail, range);
    const name = button('quiet small effortname', '', () => { if (isChosen) pick(null); });
    node.append(h('span', 'effortword', 'Effort'), slider, name);
    let levels = [];
    let made = '';
    let level = -1; // The stop whose name is shown.
    let isChosen = false; // By the user, and not by the model.
    let isUnknown = false; // The model does not say what it uses by itself.
    let isMoving = false; // The mouse button is down.
    let isDragged = false; // And the mouse has moved since.
    let was = 0; // Where the thumb was, to stretch it when it is fast.

    const last = () => levels.length - 1;
    const nearest = () => Math.min(last(), Math.max(0, Math.round(Number(range.value))));

    /** A few sparks fly from the thumb, once each time the user gets to the top. */
    function celebrate(isBeyond) {
      sparks.style.left = knob.style.left;
      const length = isBeyond ? 2 * SPARKS : SPARKS;
      sparks.replaceChildren(...Array.from({ length }, (_, i) => {
        const spark = h('span', 'spark');
        const angle = (i / length) * 2 * Math.PI;
        const far = 16 + (i % 3) * 7;
        spark.style.setProperty('--x', `${Math.round(Math.cos(angle) * far * 1.4)}px`);
        spark.style.setProperty('--y', `${Math.round(Math.sin(angle) * far)}px`);
        spark.style.setProperty('--hue', String(Math.round((i / length) * 360)));
        return spark;
      }));
    }

    /** `isUser`: the user is moving it, and it was not just drawn again. */
    function paint(isUser) {
      const at = nearest();
      const isPeak = !isUnknown && (at === last() || MOST.includes(levels[at]));
      const isBeyond = !isUnknown && BEYOND.includes(levels[at]);
      const isNew = isUser && isPeak && (at !== level || !node.classList.contains('peak'));
      const text = isUnknown ? 'Default' : effortName(levels[at]);
      const place = `${(held(Number(range.value)) / last()) * 100}%`;
      node.classList.toggle('unset', isUnknown);
      node.classList.toggle('moving', isDragged);
      node.classList.toggle('peak', isPeak);
      node.classList.toggle('beyond', isBeyond);
      node.style.setProperty('--heat', String(last() ? at / last() : 0));
      const speed = isDragged ? Math.abs(Number(range.value) - was) / last() : 0;
      knob.style.setProperty('--stretch', String(Math.min(0.35, speed * 4)));
      was = Number(range.value);
      knob.style.left = place;
      filled.style.width = isUnknown ? '0%' : place;
      [...stops.children].forEach((stop, i) => stop.classList.toggle('on', !isUnknown && i <= at));
      // A new node each time, so that its small animation begins again.
      if (name.textContent !== text) name.replaceChildren(h('span', `swap ${at < level ? 'down' : 'up'}`, text));
      level = at;
      if (isNew) celebrate(isBeyond);
      else if (!isPeak) sparks.replaceChildren();
      range.setAttribute('aria-valuetext', text);
      range.title = isUnknown ? 'The model decides by itself how hard it thinks. Move the slider to choose.'
        : `Effort: ${text}${isChosen ? '' : ', the model\'s own choice'}. More effort takes longer and uses more of your plan`;
      name.title = isChosen ? 'Leave it to the model again' : range.title;
      name.setAttribute('aria-label', isChosen ? `Effort ${text}. Leave it to the model again` : `Effort ${text}`);
      name.setAttribute('aria-disabled', String(!isChosen));
    }

    function choose(at = nearest()) {
      isMoving = isDragged = false;
      isUnknown = false;
      range.value = String(at);
      paint(true);
      made = ''; // If the choice is refused, the slider goes back to where it was.
      pick(levels[at]);
    }
    range.addEventListener('input', () => {
      isDragged = isMoving; // The first press may be far from the thumb, which then glides there.
      isMoving = true;
      isChosen = true;
      isUnknown = false;
      paint(true);
    });
    range.addEventListener('change', () => choose());
    // A click where the slider already stands changes nothing, but it is a choice.
    range.addEventListener('click', () => { if (!isChosen && !range.disabled) choose(); });
    range.addEventListener('keydown', (event) => {
      const { key, altKey, ctrlKey, metaKey } = event;
      if (!Object.hasOwn(STEPS, key) || altKey || ctrlKey || metaKey) return;
      event.preventDefault(); // The browser would move it by a hundredth.
      const at = Math.min(last(), Math.max(0, nearest() + STEPS[key]));
      if (at !== nearest() || !isChosen) choose(at);
    });
    range.addEventListener('blur', () => {
      if (!isMoving) return;
      isMoving = isDragged = false;
      made = '';
    });

    /** `chosen`: by the user. `used`: what the model uses otherwise, if that is known. */
    return function show({ efforts, chosen, used, isOff }) {
      const next = JSON.stringify([efforts, chosen, used, isOff]);
      if (isMoving || next === made) return;
      made = next;
      if (efforts.join() !== levels.join()) stops.replaceChildren(...efforts.map(() => h('span', 'stop')));
      levels = efforts;
      node.hidden = levels.length < 2;
      if (node.hidden) return;
      const at = levels.indexOf(chosen || used);
      isChosen = levels.includes(chosen);
      isUnknown = at < 0;
      range.max = String(last());
      range.value = String(isUnknown ? Math.floor(last() / 2) : at);
      range.disabled = !!isOff;
      paint();
    };
  }

  const SEARCH_ABOVE = 10;
  const offerOf = (about, id) => (Object.hasOwn(about, id) ? about[id] : undefined);

  /**
   * `get()` returns { agent, agents, label, about: {agent -> offers}, options, noModel, noMode,
   * isReview, isSwitching, canConnect }. `agent` may be a list, for one task each. `agents` are those
   * that can be picked. `set(options)` gets the whole new set, and `other(agent, model)` is called
   * for a model of another agent. `others` can be turned on with `turnOn(agent)`. `waitWord` is what the
   * button says while `isSwitching`.
   */
  function pickers({ model, mode, effort, fast, container, get, set, other, turnOn }) {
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
      // Not every model has a fast speed.
      if ('model' in more && next.fast && !modelFor(models(), next)?.fast) next.fast = false;
      set(next);
      draw();
    };
    const showEffort = effortSlider(effort, (level) => change({ effort: level }));

    /** The button for the fast speed, which only some models have. */
    function drawFast(current, options, isOff) {
      if (!fast) return;
      fast.hidden = !current?.fast;
      if (!current?.fast) return;
      const { label, detail } = current.fast;
      const about = visible(detail || '');
      const cost = /uses more of your plan/i.test(about) ? '' : 'Uses more of your plan';
      fast.title = [about, cost].filter(Boolean).join(about.endsWith('.') ? ' ' : '. ');
      fast.setAttribute('aria-label', visible(label || 'Fast'));
      fast.setAttribute('aria-pressed', String(!!options.fast));
      fast.setAttribute('aria-disabled', String(!!isOff));
    }
    fast?.addEventListener('click', () => {
      if (fast.getAttribute('aria-disabled') !== 'true') change({ fast: !get().options.fast });
    });

    function draw() {
      const { options, noModel, noMode, isSwitching, waitWord } = get();
      const all = models();
      const labelOf = (id) => visible(all.find((m) => m.id === id)?.label || id);
      model.hidden = !!noModel;
      const name = agentLabel();
      const rest = options.model ? ` · ${labelOf(options.model)}` : '';
      const wait = isSwitching && (waitWord || 'Switching…');
      const made = JSON.stringify([wait, name, rest]);
      // Only when it changed: this runs with every word an agent writes.
      if (made !== model.dataset.made) {
        model.dataset.made = made;
        model.replaceChildren(h('span', 'agentname', wait || name),
          ...(rest && !isSwitching ? [h('span', 'modelname', rest)] : []));
      }
      model.setAttribute('aria-disabled', String(!!isSwitching));
      const inUse = !options.model && options.modelInUse && labelOf(options.modelInUse);
      model.title = wait
        || `${name}${rest || ' · Default model'}${inUse ? ` (in use: ${inUse})` : ''}. Change the AI or the model`;
      model.setAttribute('aria-label', model.title);
      const current = noModel ? undefined : modelFor(all, options);
      showEffort({
        efforts: effortsOf(current), chosen: options.effort, used: options.effortInUse || current?.defaultEffort, isOff: isSwitching,
      });
      drawFast(current, options, isSwitching);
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
      const { agent, agents, isReview, isSwitching, canConnect, others = [] } = get();
      if (model.hidden || isSwitching) return;
      const here = [].concat(agent)[0];
      const offered = agents.some((a) => a.id === here) ? agents : [{ id: here, label: agentLabel(), canReview: true }, ...agents];
      const groups = [];
      for (const one of offered) {
        const refused = !!isReview && !one.canReview && one.id !== here;
        const title = visible(one.label || one.id);
        const note = [one.isLocal && 'free, on this computer', refused && 'cannot review'].filter(Boolean).join(' · ');
        groups.push({ title, note, name: note ? `${title}, ${note}` : title, items: itemsOf(one.id, one.id === here, refused) });
      }
      const count = groups.reduce((sum, group) => sum + group.items.length, 0);
      if (canConnect) {
        groups.push({
          always: true,
          items: [
            ...others.map(({ id, label }) => ({ label: `Turn on ${visible(label || id)}…`, run: () => turnOn(id) })),
            { label: 'Connect more AIs…', run: () => ui.openConnect() },
          ],
        });
      }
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
      /** For a choice that is made elsewhere. */
      save: (options) => change(options),
      openModels,
      offers: (id) => list().some((m) => m.id === id),
      setMode: (id) => { if (list().some((m) => m.id === id)) change({ mode: id }); },
      nextMode() {
        const modes = list().filter((m) => m.id !== 'all'); // Never by a key that was pressed once too often.
        if (get().noMode || !modes.length) return false;
        const at = modes.findIndex((m) => m.id === (get().options.mode || 'ask'));
        change({ mode: modes[(at + 1) % modes.length].id });
        return true;
      },
    };
  }

  const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const BY_NAME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  const MAX_IMAGES = 5;
  const MAX_BYTES = 5 * 1024 * 1024;
  const MAX_SIDE = 8000; // Agents take no picture with a longer side.
  const SMALL_SIDE = 2576; // What a picture that is too large is made into.
  const FITS = 3.75 * 1024 * 1024; // On its way to an agent a picture grows by a third, and 5 MB is the most.
  const MAX_READ = 50 * 1024 * 1024; // Larger files are not even opened to be made smaller.

  /** A smaller copy of a picture that no agent would take as it is, or nothing if it is fine. */
  async function shrink(file) {
    const bitmap = await window.createImageBitmap(file);
    try {
      const longest = Math.max(bitmap.width, bitmap.height);
      if (file.size <= FITS && longest <= MAX_SIDE) return undefined;
      const scale = Math.min(1, SMALL_SIDE / longest);
      const canvas = h('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const paint = canvas.getContext('2d');
      paint.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const as = (type) => new Promise((done) => canvas.toBlob(done, type, 0.85));
      let small = await as('image/png');
      if (!small || small.size > FITS) {
        // JPEG has nothing see-through, which would turn black: it gets a white ground.
        paint.globalCompositeOperation = 'destination-over';
        paint.fillStyle = 'white';
        paint.fillRect(0, 0, canvas.width, canvas.height);
        small = await as('image/jpeg');
      }
      if (!small || small.size > FITS) throw new Error('Still too large.');
      return small;
    } finally {
      bitmap.close?.();
    }
  }

  let viewer; // The picture that is shown large: { node, from }

  function closePicture() {
    if (!viewer) return;
    const { node, from } = viewer;
    viewer = undefined;
    node.remove();
    if (document.body.contains(from)) from.focus();
  }

  /** A picture over the whole panel. A click or Escape goes back. */
  function showPicture(src, name, from) {
    closePicture();
    const node = h('div', 'backdrop viewer');
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-modal', 'true');
    node.setAttribute('aria-label', `${name}, shown large`);
    const picture = h('img');
    picture.src = src;
    picture.alt = name;
    const back = button('secondary', 'Back', closePicture);
    node.append(picture, back);
    node.addEventListener('click', closePicture);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Tab') event.preventDefault(); // There is only the one button.
      if (event.key !== 'Escape') return;
      event.preventDefault(); // So that it does not stop the agent too.
      closePicture();
    });
    document.body.append(node);
    viewer = { node, from };
    back.focus();
  }

  /**
   * Images waiting to be sent with what is written in one box. Each chat has its own. A paste or drop
   * anywhere in the panel is for this box while `when()` says that it is the one on the page.
   */
  function attachments({ thumbs, refused, attach, file, when, allowed, changed }) {
    const store = new Map(); // key -> [{name, mime, src, isSmaller?}]; src is empty while it is being read
    let key = '';
    const items = () => store.get(key) || [];

    function draw() {
      thumbs.replaceChildren(...items().map((image) => {
        const box = h('span', 'thumb');
        const name = visible(image.name);
        let view = h('span', 'reading muted', 'Reading…');
        if (image.src) {
          view = button('quiet view', undefined, () => showPicture(image.src, name, view));
          view.title = `Show ${name} large`;
          view.setAttribute('aria-label', view.title);
          const img = h('img');
          img.src = image.src;
          img.alt = name;
          view.append(img);
        }
        box.append(view, iconButton('close', `Remove ${name}`, () => {
          store.set(key, items().filter((other) => other !== image));
          refused.hidden = true;
          draw();
          changed();
        }));
        if (image.isSmaller) box.append(h('span', 'madesmall muted', 'Made smaller to fit'));
        return box;
      }));
      thumbs.hidden = !items().length;
    }

    /** Why an image cannot join the others, or nothing. */
    function problem(name, type, size, most = MAX_BYTES) {
      if (!TYPES.includes(type)) return `"${name}" was not added. Only PNG, JPEG, GIF and WebP images can be attached.`;
      if (size > most) return `"${name}" was not added. An image can be at most 5 MB.`;
      if (items().length >= MAX_IMAGES) return `"${name}" was not added. At most 5 images fit in one message.`;
    }

    function report(problems) {
      refused.textContent = [...new Set(problems)].join(' ');
      refused.hidden = !problems.length;
      draw();
      changed();
    }

    /**
     * Images from the host, as `message()` gives them: those of a waiting message. They are taken even
     * if the model cannot see them, or they would be gone: the host refuses to send them.
     */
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

    /** Fills in the picture, made smaller first if need be. */
    function load(image, one, into) {
      const failed = () => {
        if (!(store.get(into) || []).includes(image)) return;
        store.set(into, store.get(into).filter((other) => other !== image));
        refused.textContent = `"${visible(image.name)}" could not be read.`;
        refused.hidden = false;
        draw();
        changed();
      };
      const read = (blob) => {
        const reader = new FileReader();
        reader.onload = () => {
          const url = String(reader.result);
          // Some files come without a type: the one that was worked out goes in front.
          image.src = `data:${image.mime};base64,${url.slice(url.indexOf(',') + 1)}`;
          draw();
          changed();
        };
        reader.onerror = failed;
        reader.readAsDataURL(blob);
      };
      // A GIF would lose its movement.
      if (image.mime === 'image/gif' || !window.createImageBitmap) return read(one);
      shrink(one).then((small) => {
        if (small) Object.assign(image, { mime: small.type, isSmaller: true });
        read(small || one);
      }).catch(failed);
    }

    function add(files) {
      const problems = [];
      const into = key;
      for (const one of files) {
        const name = one.name || 'image';
        const mime = one.type || BY_NAME[name.split('.').pop().toLowerCase()] || '';
        const most = mime !== 'image/gif' && window.createImageBitmap ? MAX_READ : MAX_BYTES;
        const why = allowed() ? problem(name, mime, one.size, most) : 'This model cannot look at images.';
        if (why) problems.push(why);
        else {
          const image = { name, mime, src: '' };
          store.set(into, [...items(), image]);
          load(image, one, into);
        }
      }
      report(problems);
    }

    // Not under a question, and not in a view that covers the message box.
    const COVERS = ['changes', 'connect', 'backdrop'];
    const isCovering = (node) => !!node && (COVERS.some((name) => node.classList?.contains(name)) || isCovering(node.parentNode));
    const isMine = (event) => when() && !ui.dialogOpen() && !isCovering(event.target);

    attach.addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      add([...file.files]);
      file.value = '';
    });
    document.body.addEventListener('paste', (event) => {
      const files = [...(event.clipboardData?.files || [])];
      if (!files.length || !isMine(event)) return;
      // Office programs give words and a picture of them: both are kept. The name of a file is no words.
      const words = event.clipboardData.getData?.('text/plain').trim();
      if (!words || files.some((one) => one.name && words.endsWith(one.name))) event.preventDefault();
      add(files);
    });
    document.body.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files') && isMine(event)) event.preventDefault();
    });
    document.body.addEventListener('drop', (event) => {
      const files = [...(event.dataTransfer?.files || [])];
      if (!files.length || !isMine(event)) return;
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
      isReading: () => items().some((image) => !image.src),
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

  Object.assign(ui, { pickers, attachments, closePicture, modelFor, effortName, MODE_LABEL });
})();
