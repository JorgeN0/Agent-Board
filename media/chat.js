'use strict';

// Puts the page together: draws the conversation and sends what the user does to the host.

(() => {
  const ui = window.AgentBoardUI;
  const { vscode, h, icon, post, menu, visible, askCard, createView } = ui;
  const transcript = window.AgentBoardTranscript;
  const byId = (id) => document.getElementById(id);
  const scroller = byId('scroll');
  const log = byId('log');
  const pinned = byId('pinned');
  const input = byId('input');
  const send = byId('send');
  const jump = byId('jump');
  const bottom = byId('popup');

  const SWITCH_LIMIT = 10_000;
  const NO_TASK = { name: '', agentLabel: 'the agent', isReview: false };
  const AGENTS = [
    { id: 'claude', label: 'Claude', canReview: true, hasPlan: true },
    { id: 'astra', label: 'Codex', canReview: true, hasPlan: true },
  ];
  let task = NO_TASK;
  let agents = AGENTS;
  let others = []; // Agents that are on this computer but not turned on.
  let checking = ''; // One of these, while it is being turned on.
  let about = {}; // agent -> what its program offers
  let limits = {}; // agent -> use of its subscription
  let inited = false;
  const drafts = { ...vscode.getState()?.drafts };
  const sentImages = new Map(); // key -> the images of the last message, in case it was not sent
  let state = transcript.create();
  const views = new Map(); // entry -> its node and the function that brings it up to date
  let pin; // The first open question, shown above the message box: { entry, node }
  const dirty = new Set();
  let frame = 0;
  let late = 0;
  let follow = true;
  let queueShown; // The list the queue was drawn from.
  let switching = 0; // The timer of a change of agent that the host has not answered yet.
  const moved = new Map(); // key -> who took its draft over, so that it happens once per switch.
  let limitsShown = '';
  let agentMark; // Before the name in the head.
  let suggests = true; // The setting for suggestions in an empty box.

  ui.holdStill = () => { follow = false; };
  ui.agentLabel = () => task.agentLabel;
  const after = (old, text) => (old ? `${old.replace(/\n*$/, '')}\n\n${text}` : text);
  // Text for the agent, after what is in the box already. Sending it is the user's decision.
  ui.give = (text) => {
    input.value = after(input.value, text);
    input.focus();
    edited();
  };
  // An entry is that of the agent that had the chat then: the line of a switch after it says who.
  ui.writerOf = (entry) => state.entries.slice(state.entries.indexOf(entry)).find((e) => e.type === 'agent')?.fromLabel
    ?? task.agentLabel;
  // Claude's work is reviewed by Codex, all other work by Claude. A review does not say whose work it is.
  ui.otherLabel = () => {
    if (task.isReview) return 'the agent that did the work';
    const other = task.agent === 'claude' ? 'astra' : 'claude';
    return (agents.find((a) => a.id === other) || AGENTS.find((a) => a.id === other)).label;
  };

  // ---------------------------------------------------------------- The page around them

  function draw(entry) {
    let view = views.get(entry);
    if (!view) {
      view = createView(entry);
      view.node.classList.add('entry');
      views.set(entry, view);
      log.append(view.node);
    }
    view.update();
  }

  function drawPins() {
    const open = transcript.openAsks(state);
    const [first] = open;
    const before = pin;
    if (pin && pin.entry !== first) {
      const hadFocus = pin.node.contains(document.activeElement);
      pin.node.remove();
      pin = undefined;
      if (hadFocus) input.focus();
    }
    if (first && !pin) {
      pin = { entry: first, node: askCard(first) };
      pinned.append(pin.node);
      const word = { plan: 'A plan to approve', question: 'A question for you' }[first.kind] || 'Permission needed';
      byId('live').textContent = `${word}: ${visible(first.title || '')}`;
    }
    if (pin) pin.node.querySelector('.count').textContent = open.length > 1 ? `1 of ${open.length}` : '';
    pinned.hidden = !first;
    if (!first) byId('live').textContent = '';
    if (pin !== before) fit();
  }

  /** No turn, but helpers that go on without one. */
  const inBackground = () => !state.busy && ui.running(state.helpers).some((one) => one.background);
  const atWork = () => state.busy || inBackground();

  function drawChrome() {
    const none = task === NO_TASK;
    const background = inBackground();
    const [name, word] = state.ended ? ['ended', 'Ended'] : pin ? ['ask', 'Needs you']
      : state.busy ? ['working', 'Working'] : background ? ['working', 'Helpers at work'] : ['idle', 'Idle'];
    byId('state').title = word;
    byId('state').dataset.state = name;
    byId('state-word').textContent = word;

    byId('empty').hidden = !inited || none || !!state.entries.length;
    byId('empty-text').textContent = task.isReview ? `Ask ${task.agentLabel} what to look at in these changes.`
      : `Tell ${task.agentLabel} what to do in this task.`;

    const text = input.value.trim();
    input.placeholder = `Message ${task.agentLabel}`;
    const stop = atWork() && !text && !images.count();
    const action = stop ? 'Stop' : 'Send';
    if (send.dataset.mode !== action) {
      send.dataset.mode = action;
      send.replaceChildren(icon(stop ? 'stop' : 'send'));
      send.setAttribute('aria-label', action);
      send.title = stop ? 'Stop (Esc)' : 'Send (Enter)';
    }
    send.disabled = !stop && (!text || !!switching || images.isReading());
    byId('later').hidden = !text || !!switching || images.isReading();

    byId('hint').textContent = state.ended ? `${task.agentLabel}'s program has stopped. A message starts it again.`
      : images.isReading() ? 'Reading the picture…'
        : images.count() && !canSee() ? 'This model cannot look at images.'
        : !text && images.count() ? 'Write a few words to go with the images.'
        : background ? (text ? 'Enter to send · Esc to stop' : 'Helpers are still at work · Esc to stop')
          : !state.busy ? 'Enter to send · Shift+Enter for a new line'
            : text ? 'Will be queued until this turn ends · Esc to stop' : 'Esc to stop';
    drawContext({
      usage: state.usage, label: task.agentLabel, isBusy: state.busy || !state.session,
      isCompacting: state.compact?.status === 'running',
      canCompact: task.canCompact !== false || !!about[task.agent]?.commands?.some(({ name }) => name === '/compact'),
    });
    picks.draw();
    drawHelpers(state.helpers, ui.key);
    drawGoal(state.goal);
    ghost.draw();
    byId('composer').dataset.mode = task.isReview ? '' : state.options?.mode || 'ask';
    if (queueShown !== state.queue) {
      queueShown = state.queue;
      ui.drawQueue(byId('queue'), state.queue);
    }
    const next = JSON.stringify([agents, limits]);
    if (next !== limitsShown) {
      limitsShown = next;
      // Not every program says how much of its plan is used.
      const shown = agents.filter(({ id, hasPlan }) => hasPlan || limits[id]?.windows?.length);
      ui.drawLimits(byId('limits'), shown, limits);
      ui.drawLimits(byId('start-limits'), shown, limits);
    }
  }

  // The start page is read from the top.
  const toBottom = () => { if (task !== NO_TASK) scroller.scrollTop = scroller.scrollHeight; };

  function flush() {
    cancelAnimationFrame(frame);
    clearTimeout(late);
    frame = 0;
    for (const entry of dirty) draw(entry);
    const added = dirty.size > 0;
    dirty.clear();
    drawPins();
    drawChrome();
    if (follow) toBottom();
    else if (added) jump.hidden = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  }

  function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(flush);
    late = setTimeout(flush, 500); // A window that is covered may get no frames at all.
  }

  function receive(event) {
    if (event.type === 'team') return strip.show(event.team);
    for (const entry of transcript.apply(state, event)) dirty.add(entry);
    // News of either agent can reach any page, also the start page.
    const of = event.agent || task.agent;
    if (event.type === 'about') {
      about[of] = state.about;
      if (task === NO_TASK) start.draw();
    }
    if (event.type === 'limits') limits[of] = state.limits;
  }

  function init(message) {
    const wasShown = inited;
    const wasHome = task === NO_TASK;
    inited = true;
    const isBack = !message.task && task !== NO_TASK; // From a chat to the home page.
    if (message.key !== ui.key) { // The same page is also drawn again, as news arrives.
      ui.closeMenu();
      ui.closePicture();
      ghost.changed(); // What was put away belongs to the chat that goes.
    }
    clearTimeout(switching);
    switching = 0;
    takeOver(message.cameFrom, message.key);
    task = message.task || NO_TASK;
    suggests = message.suggestions !== false;
    ui.key = message.key;
    vscode.setState({ ...vscode.getState(), chat: message.chat, drafts });
    state = transcript.create();
    views.clear();
    ui.forgetHeld();
    ui.forgetAnswers();
    suggest.close();
    find.close();
    pin = undefined;
    queueShown = undefined;
    dirty.clear();
    log.replaceChildren();
    pinned.replaceChildren();
    if (message.agents?.length) agents = message.agents;
    others = message.others || [];
    // For a chat, what its program offers; without one, that of each agent.
    const offers = message.about;
    Object.assign(about, message.offers);
    if (offers?.models || offers?.modes || offers?.commands) about[task.agent] = offers;
    else Object.assign(about, offers);
    Object.assign(limits, message.limits);
    ui.setPrompts(message.prompts);
    const sideBar = message.place === 'sideBar';
    document.body.classList.toggle('sideBar', sideBar);
    document.body.classList.toggle('none', !message.task);
    byId('title').textContent = `${task.agentLabel}${sideBar && task.isReview ? ' review' : ''} · ${task.name}`;
    byId('title').title = byId('title').textContent;
    agentMark?.remove();
    agentMark = task.agent ? ui.mark(task.agent, task.agentLabel) : undefined;
    if (agentMark) byId('title').parentNode.insertBefore(agentMark, byId('title'));
    byId('branch').textContent = task.branch || '';
    byId('branch').title = task.branch || '';
    byId('review').hidden = !task.isReview;
    const action = (name) => document.querySelector(`[data-action="${name}"]`);
    action('handOver').hidden = task.isReview;
    action('workChat').hidden = !task.isReview;
    const again = task.isReview ? 'Review again' : 'New conversation';
    action('newChat').title = again;
    action('newChat').setAttribute('aria-label', again);
    action('newChat').querySelector('.label').textContent = again;
    strip.show(message.team, true);
    drawApp(message.app);
    for (const event of message.events || []) receive(event);
    if (message.options) receive({ type: 'options', ...message.options });
    images.show(ui.key);
    // Not when it is the same: that would move the cursor.
    if (input.value !== (drafts[ui.key] || '')) input.value = drafts[ui.key] || '';
    if (message.task) start.hide();
    else start.show(isBack);
    fit();
    follow = true;
    jump.hidden = true;
    flush();
    ui.drawOthers();
    if (wasShown && wasHome !== (task === NO_TASK)) {
      if (task === NO_TASK) ui.enter(byId('start'), -16);
      else for (const node of [byId('head'), byId('others'), scroller, document.querySelector('.bottom')]) ui.enter(node, 16);
    }
  }

  /** A chat went to another agent: what was in its box goes along, unless the new one has its own. */
  function takeOver(from, to) {
    if (!from || from === to || moved.get(from) === to) return;
    moved.set(from, to);
    moved.delete(to); // It has the chat again, and can be left again.
    if (drafts[to] || images.count(to)) return;
    if (drafts[from]) {
      keepDraft(to, drafts[from]);
      keepDraft(from, '');
    }
    images.restore(to, images.take(from));
  }

  // ---------------------------------------------------------------- What the user does

  // A question in a low view needs the room more than a long draft does.
  const grow = (atLeast) => ui.grow(input, !!pin && innerHeight <= 420, atLeast);
  // The grey text belongs to the height of the box.
  const fit = () => ghost.draw(true);

  function keepDraft(of, text) {
    if (text) drafts[of] = text;
    else delete drafts[of];
    vscode.setState({ ...vscode.getState(), drafts });
  }

  function edited() {
    ghost.changed();
    keepDraft(ui.key, input.value);
    fit();
    drawChrome();
  }

  /** `later`: when, if not now. */
  function submit(later) {
    const text = input.value.trim();
    const attached = images.message();
    if (!text || !attached || switching) return;
    suggest.close();
    post('send', { text, images: attached, ...(later && { later }) });
    sentImages.set(ui.key, images.take());
    input.value = '';
    follow = true;
    edited();
    toBottom();
  }

  const action = (name) => post('action', { name });

  const canSee = () => about[task.agent]?.images !== false
    && ui.modelFor(about[task.agent]?.models, state.options || {})?.images !== false;
  /** The choices of "Send later". The host works out the time, and takes no other. */
  function laterMenu(anchor, container) {
    const choose = (label, later) => ({ label, run: () => submit(later) });
    const now = Date.now();
    const resets = (limits[task.agent]?.windows || [])
      .filter((w) => w.usedPercent >= 80 && w.resetsAt > now && w.resetsAt - now < 7 * 86_400_000);
    menu(anchor, container, 'Send later', [{
      title: 'Send later',
      items: [
        choose('In 1 hour', { when: 'hour' }),
        ...resets.map((w) => choose(`When the ${transcript.shortPeriod(w.label)} limit resets (${ui.clock(w.resetsAt)})`, { when: 'reset', at: w.resetsAt })),
        choose('Tomorrow at 9:00', { when: 'tomorrow' }),
        choose('At another time…', { when: 'time' }),
      ],
    }]);
  }

  const images = ui.attachments({
    thumbs: byId('thumbs'), refused: byId('refused'), attach: byId('attach'), file: byId('picker'),
    when: () => task !== NO_TASK,
    allowed: canSee,
    changed: () => drawChrome(),
  });
  function endSwitching() {
    if (!switching) return;
    clearTimeout(switching);
    switching = 0;
    drawChrome();
  }

  const picks = ui.pickers({
    model: byId('model'), mode: byId('mode'), effort: byId('effort'), fast: byId('fast'), container: bottom,
    get: () => ({
      agent: task.agent || 'claude', agents, label: task.agentLabel, about, options: state.options || {},
      noMode: task.isReview, isReview: task.isReview, others,
      isSwitching: !!switching || !!checking, waitWord: !switching && checking ? 'Checking…' : '',
      canConnect: document.body.classList.contains('sideBar'),
    }),
    turnOn(id) {
      checking = id;
      ui.turnOn(id);
      drawChrome();
    },
    other(agent, model) {
      post('switchAgent', { agent, model });
      // The host answers with the new chat. When it refuses, the button must come back anyway.
      switching = setTimeout(endSwitching, SWITCH_LIMIT);
      drawChrome();
    },
    set(options) {
      state.options = options;
      const { model, effort, mode } = options;
      const more = { ...('fast' in options && { fast: !!options.fast }), ...('style' in options && { style: options.style }) };
      post('setOptions', { options: { model, effort, mode, ...more } });
      drawChrome();
    },
  });
  const suggest = ui.suggestions({
    input,
    container: bottom,
    commands: () => about[task.agent]?.commands,
    edited,
    offered: () => extras().map(({ command, detail }) => [command, detail]),
    run(name) {
      const extra = extras().find((one) => one.command === name);
      if (extra) extra.run();
      else if (name === 'model') picks.openModels();
      else if (name === 'plan') picks.setMode('plan');
      else action({ new: 'newChat', review: task.isReview ? 'newChat' : 'handOver' }[name] || name);
    },
  });

  /** What only some agents offer, for the menu and the "/" list. */
  function extras() {
    const offers = about[task.agent] || {};
    const can = (name) => !!offers.can?.includes(name);
    const isAlone = !task.isReview && !strip.isOn();
    return [
      can('goal') && isAlone && { command: 'goal', label: 'Set a goal…', detail: 'Work on until a goal is reached', run: () => action('goal') },
      can('review') && !task.isReview && { command: 'own-review', label: `${visible(task.agentLabel)}'s own review…`, detail: 'Have it look over its work', run: () => action('ownReview') },
      offers.styles?.length && { command: 'style', label: 'Answer style', detail: 'How the answers are written', run: chooseStyle },
      can('tools') && { command: 'tools', label: 'Connected tools…', detail: 'See what is connected', run: () => ui.openTools() },
      !task.isReview && {
        command: 'suggestions', label: 'Suggest my next message', detail: `${suggests ? 'Turn off' : 'Turn on'} the grey text in an empty box`,
        isToggle: true, checked: suggests,
        run() {
          suggests = !suggests;
          action('toggleSuggestions');
          drawChrome();
        },
      },
    ].filter(Boolean);
  }

  function chooseStyle() {
    const now = state.options?.style || null;
    const names = [null, ...about[task.agent].styles.filter((name) => String(name).toLowerCase() !== 'default')];
    menu(byId('more'), byId('head'), 'Answer style', [{
      title: 'Answer style',
      items: names.map((name) => ({
        label: name === null ? 'Default' : visible(name),
        checked: name === now,
        run() {
          state.options = { model: null, effort: null, mode: null, ...state.options, style: name };
          picks.save(state.options);
        },
      })),
    }]);
  }

  const ghost = ui.greyText({
    input, node: byId('ghost'), live: byId('ghost-live'), fit: grow,
    read() {
      if (task === NO_TASK || task.isReview || switching || checking || transcript.openAsks(state).length) return null;
      const rules = ui.suggestRules;
      const isFree = suggests && !state.busy && !state.ended && !state.queue.length;
      return {
        chat: ui.key,
        next: isFree ? state.suggestion || rules.freeSuggestion(state.entries) : '',
        earlier: [...rules.messages(state.entries), ...ui.savedPrompts().map(({ text }) => rules.beforeHole(text))],
      };
    },
    taken() {
      edited();
      suggest.close(); // What was taken is not a command being typed.
    },
  });
  const earlier = ui.history({
    input,
    list: () => ui.suggestRules.messages(state.entries),
    put(text) {
      input.value = text;
      input.setSelectionRange(text.length, text.length);
      edited();
      if (text) ghost.putAway(); // Tab keeps its meaning on a message that was brought back.
    },
  });
  const drawHelpers = ui.helpersCard();
  const drawGoal = ui.goalLine();
  const drawApp = ui.appCard(byId('app'));
  const drawContext = ui.contextMeter(() => action('compact'));
  const start = ui.startPage({
    about: () => about,
    agents: () => agents,
    others: () => others,
    memory: { get: () => vscode.getState()?.who, set: (who) => vscode.setState({ ...vscode.getState(), who }) },
    draft: { get: () => drafts[''] || '', set: (text) => keepDraft('', text) },
  });
  ui.promptRow({ node: byId('start-prompts'), container: byId('start-menu'), input: start.input, used: start.edited });
  byId('prompts').addEventListener('click', () => ui.promptMenu(byId('prompts'), bottom, input, () => {
    suggest.close(); // A text that begins with "/" is not a command being typed.
    edited();
  }));
  const strip = ui.teamStrip({ node: byId('team'), live: byId('team-live') });
  const find = ui.findBar({ log, onShow: () => { follow = false; } });

  function moreMenu() {
    const item = (label, name) => ({ label, run: () => action(name) });
    const sideBar = document.body.classList.contains('sideBar');
    const checkers = agents.filter((a) => a.canReview && a.id !== task.agent);
    const mayCheck = !task.isReview && !strip.isOn() && checkers.length && state.entries.some((e) => e.type === 'user');
    const check = () => menu(byId('more'), byId('head'), 'Have another AI check this', [{
      title: 'Who should check?',
      items: checkers.map(({ id, label }) => ({
        label: visible(label || id),
        detail: `${visible(label || id)} reads the changes, and what it finds goes back to ${visible(task.agentLabel)}, who fixes it. Sends up to 2 messages.`,
        run: () => post('checkWith', { agent: id }),
      })),
    }]);
    const hasText = !!input.value.trim() && !switching;
    menu(byId('more'), byId('head'), 'More actions', [{
      items: [
        { label: 'Send later…', disabled: !hasText, ...(!hasText && { detail: 'Write a message first' }), run: () => laterMenu(byId('more'), byId('head')) },
        // The side bar has no room for this button in its head.
        ...(sideBar && !task.isReview ? [item('Hand over for review', 'handOver')] : []),
        ...(mayCheck ? [{ label: 'Have Another AI Check This…', run: check }] : []),
        ...(task.isReview ? [] : [item('Run checks', 'runChecks'), item('Run app', 'runApp')]),
        ...(strip.isRunning() ? [{ label: 'End the teamwork', run: () => post('team', { name: 'end' }) }] : []),
        item('New task', 'newTask'),
        ...(task.isReview ? [] : [item('Finish this task…', 'finish')]),
        ...extras(),
        item('Past conversations', 'history'),
        ...(task.canCopy === false ? [] : [item('Continue in a copy of this conversation', 'fork')]),
        item('Compact: sum up to make room', 'compact'),
        item('Save as a file', 'export'),
        { label: 'Find in this chat', run: () => find.open() },
      ],
    }, {
      title: 'Elsewhere',
      items: [
        item('Side by side in the editor', 'sideBySide'),
        ...(sideBar ? [item('Open in an editor tab', 'openInTab')] : []),
        ...(task.canTerminal === false ? [] : [item('Open in terminal', 'openInTerminal')]),
      ],
    }]);
  }

  input.addEventListener('input', () => {
    edited();
    suggest.update();
  });
  input.addEventListener('keydown', (event) => {
    if (suggest.key(event) || ghost.key(event) || earlier(event)) return;
    if (event.key === 'Tab' && event.shiftKey) {
      if (picks.nextMode()) event.preventDefault();
      return;
    }
    // keyCode 229: the Enter that only finishes composing a character in an input method.
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });
  byId('later').addEventListener('click', () => laterMenu(byId('later'), bottom));
  document.addEventListener('keydown', (event) => {
    if (ui.dialogOpen()) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f' && task !== NO_TASK) {
      if (ui.changesOpen()) return;
      event.preventDefault();
      find.open();
    } else if (event.key === 'Escape' && !event.defaultPrevented && atWork() && !event.isComposing && !event.repeat) {
      post('stop');
    }
  });
  send.addEventListener('click', (event) => {
    // After sending, this button becomes Stop: the second click of a double click must not stop.
    if (event.detail > 1) return;
    if (send.dataset.mode === 'Stop') post('stop');
    else submit();
    input.focus();
  });
  // The same list as for a typed "@".
  byId('file').addEventListener('click', () => {
    const { selectionStart: from, selectionEnd: to } = input;
    const space = from && !/\s/.test(input.value[from - 1]) ? ' ' : '';
    input.setRangeText(`${space}@`, from, to, 'end');
    input.focus();
    edited();
    suggest.update();
  });
  byId('more').addEventListener('click', moreMenu);
  for (const node of document.querySelectorAll('[data-action]')) {
    node.addEventListener('click', () => action(node.dataset.action));
  }
  for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));

  scroller.addEventListener('scroll', () => {
    follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    if (follow) jump.hidden = true;
  });
  jump.addEventListener('click', () => {
    follow = true;
    jump.hidden = true;
    toBottom();
  });
  // The message box growing or a question appearing must not hide the newest text.
  const resized = new ResizeObserver(() => { if (follow) toBottom(); });
  resized.observe(scroller);
  resized.observe(log);
  resized.observe(byId('app'));
  // On the home page short messages stay above the box for a new task, clear of the top of the list.
  const newTask = document.querySelector('.newtask');
  new ResizeObserver(() => { byId('toasts').style.bottom = newTask.offsetHeight ? `${newTask.offsetHeight}px` : ''; }).observe(newTask);
  window.addEventListener('resize', () => {
    fit();
    start.fit();
  });

  window.addEventListener('message', ({ data }) => {
    // The host said no, or asked and was told no: there may be no new chat.
    if (data.type === 'toast' || data.type === 'dialogGone') endSwitching();
    if (data.type === 'init') init(data);
    else if (data.type === 'event') {
      receive(data.event);
      schedule();
    } else if (data.type === 'agents') {
      // Which agents there are has changed. The conversation stays as it is.
      if (data.agents?.length) agents = data.agents;
      others = data.others || [];
      Object.assign(about, data.offers);
      drawChrome();
      start.draw();
    } else if (data.type === 'app') {
      if (data.key === ui.key) drawApp(data.app);
    } else if (data.type === 'tasks') {
      start.usual(data.from);
    } else if (data.type === 'branches') {
      start.branches(data);
    } else if (data.type === 'started') {
      start.started();
    } else if (data.type === 'prompts') {
      ui.setPrompts(data.prompts);
    } else if (data.type === 'used') {
      if (checking === data.id) checking = '';
      drawChrome();
      start.used(data.id);
    } else if (data.type === 'completions') {
      if (data.key === ui.key) suggest.completions(data);
    } else if (data.type === 'notSent' && !data.key) {
      start.failed(data.text); // No task was made: the start page still has the text and the images.
    } else if (data.type === 'notSent') {
      images.restore(data.key, sentImages.get(data.key));
      if (data.key !== ui.key) {
        if (!drafts[data.key]) keepDraft(data.key, data.text);
      } else if (!input.value) {
        input.value = data.text;
        edited();
      }
    } else if (data.type === 'insert' && data.add) {
      // A note from a line of a diff. The focus stays there, and the chat need not be the one shown.
      if (data.key !== ui.key) keepDraft(data.key, after(drafts[data.key], data.text));
      else {
        input.value = after(input.value, data.text);
        edited();
      }
    } else if (data.type === 'insert' && data.key === ui.key) {
      const box = task === NO_TASK ? start.input : input;
      box.setRangeText(data.text, box.selectionStart, box.selectionEnd, 'end');
      box.focus();
      if (box === input) {
        images.put(data.images || []);
        edited();
      } else {
        start.put(data.images || []);
        start.edited();
      }
    }
  });

  document.body.classList.add('none');
  fit();
  drawChrome();
  post('ready');
})();
