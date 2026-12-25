'use strict';

// The questions an agent waits for: permission, a plan to approve, or questions of its own.
// Only a click, or a key on one of a card's own buttons, answers a card.

(() => {
  const ui = window.AgentBoardUI;
  const { h, icon, button, post, visible, warnings, diffs, renderMarkdown, disclosure } = ui;
  const answered = new Set();
  let cards = 0; // Keeps the radio buttons of one card apart from another's.

  const PLAN_LABELS = { planAsk: 'Approve, ask before edits', planEdits: 'Approve, accept edits', deny: 'Keep planning' };

  function answer(id, choice, more) {
    if (answered.has(id)) return false;
    answered.add(id);
    post('answer', { id, choice, ...more });
    return true;
  }

  /** A button of a card. `send` answers it. */
  function choiceButton(choice, label, primary, send) {
    const item = button(primary ? 'primary' : 'secondary', label, (event) => {
      // The second click of a double click must not answer the question that moved into place.
      if (event.detail < 2 && item.getAttribute('aria-disabled') !== 'true') send();
    });
    item.dataset.choice = choice.id;
    item.addEventListener('keydown', (event) => {
      if (event.repeat) event.preventDefault(); // A key held down answers nothing.
    });
    return item;
  }

  function headOf(entry) {
    const head = h('div', 'cardhead');
    const title = h('strong', '', visible(entry.title || { plan: 'The plan', question: 'A question' }[entry.kind] || ''));
    title.title = title.textContent;
    head.append(icon('shield'), title, h('span', 'count muted'), h('span', 'outcome'));
    return head;
  }

  /** One question with its choices and a field for an own answer. */
  function questionField(question, name, changed) {
    const set = h('fieldset', 'asked-question');
    const legend = h('legend');
    if (question.header) legend.append(h('span', 'qheader muted', visible(question.header)));
    legend.append(h('span', '', visible(question.text || '')));
    set.append(legend);
    const boxes = [];
    const own = h('input', 'own');
    own.type = 'text';
    own.placeholder = 'Or your own answer';
    own.setAttribute('aria-label', `Your own answer to: ${visible(question.text || question.header || '')}`);
    for (const option of question.options || []) {
      const label = h('label', 'option');
      const box = h('input');
      box.type = question.multi ? 'checkbox' : 'radio';
      box.name = name;
      box.value = option.label;
      box.addEventListener('change', () => {
        if (!question.multi && box.checked) own.value = '';
        changed();
      });
      const words = h('span', 'words');
      words.append(h('span', '', visible(option.label)));
      if (option.detail) words.append(h('span', 'itemdetail muted', visible(option.detail)));
      label.append(box, words);
      boxes.push(box);
      set.append(label);
    }
    own.addEventListener('input', () => {
      if (!question.multi && own.value.trim()) for (const box of boxes) box.checked = false;
      changed();
    });
    set.append(own);
    const value = () => [
      ...boxes.filter((box) => box.checked).map((box) => box.value),
      ...(own.value.trim() ? [own.value.trim()] : []),
    ];
    return { set, id: question.id, value };
  }

  function askCard(entry) {
    const node = h('section', 'card');
    node.dataset.id = String(entry.id);
    const body = h('div', 'cardbody');
    body.tabIndex = 0;
    if (entry.notes?.length) body.append(warnings(entry.notes));
    if (entry.detail) {
      const pre = h('pre', 'detail', visible(entry.detail));
      pre.tabIndex = 0;
      body.append(pre);
    }
    if (entry.reason) body.append(h('p', 'reason', visible(entry.reason)));
    if (entry.files?.length) body.append(diffs(entry.files, true, true));
    const choices = h('div', 'choices');
    const extra = [];
    const buttons = [];
    // aria-disabled and not disabled, so that the focus is not thrown away before the reply.
    const off = () => buttons.forEach((item) => item.setAttribute('aria-disabled', 'true'));
    const send = (choice, more) => { if (answer(entry.id, choice, more)) off(); };
    const add = (choice, label, primary, run) => {
      const item = choiceButton(choice, label, primary, run);
      buttons.push(item);
      choices.append(item);
      return item;
    };

    if (entry.kind === 'question') {
      const name = `question${++cards}`;
      let submit;
      const changed = () => {
        if (answered.has(entry.id)) return;
        submit.setAttribute('aria-disabled', String(!fields.every((field) => field.value().length)));
      };
      const fields = (entry.questions || []).map((question, i) => questionField(question, `${name}-${i}`, changed));
      body.append(...fields.map((field) => field.set));
      for (const choice of entry.choices || []) {
        if (choice.id === 'submit') {
          submit = add(choice, choice.label || 'Submit', true, () => {
            send('submit', { answers: Object.fromEntries(fields.map((field) => [field.id, field.value()])) });
          });
        } else add(choice, choice.label || 'Skip', false, () => send(choice.id));
      }
      if (submit) changed();
    } else if (entry.kind === 'plan') {
      const plan = h('div', 'answer planbody');
      renderMarkdown(plan, entry.markdown || '');
      body.append(plan);
      const why = h('input', 'feedback');
      why.type = 'text';
      why.placeholder = 'What should be different? (optional)';
      why.setAttribute('aria-label', 'What should be different about the plan (optional, sent with Keep planning)');
      extra.push(why);
      for (const choice of entry.choices || []) {
        add(choice, choice.label || PLAN_LABELS[choice.id] || choice.id, choice.id === 'planAsk', () => {
          const text = choice.id === 'deny' ? why.value.trim() : '';
          send(choice.id, text ? { text } : undefined);
        });
      }
    } else {
      for (const choice of entry.choices || []) add(choice, choice.label, choice.id === 'allow', () => send(choice.id));
    }

    if (answered.has(entry.id)) off();
    const more = h('span', 'more muted', 'Scroll to see all of it');
    more.hidden = true;
    choices.append(more);
    node.append(headOf(entry), body, ...extra, choices);
    // Until the end has been in view, say that there is more.
    let seen = false;
    const check = () => {
      if (!body.clientHeight) return;
      seen ||= body.scrollHeight - body.scrollTop - body.clientHeight < 4;
      more.hidden = seen;
    };
    body.addEventListener('scroll', check);
    new ResizeObserver(check).observe(body);
    return node;
  }

  /** The questions, each with what the user answered. */
  function answeredQuestions(entry) {
    const list = h('dl', 'answers');
    for (const question of entry.questions || []) {
      const given = entry.answers?.[question.id] || [];
      list.append(
        h('dt', '', visible(question.text || question.header || '')),
        h('dd', given.length ? '' : 'muted', given.length ? visible(given.join(', ')) : 'No answer'),
      );
    }
    return list;
  }

  /** What remains of a question in the conversation: one line, with the answer. */
  function askView(entry) {
    const node = h('section', 'card resolved');
    node.dataset.id = String(entry.id);
    const head = headOf(entry);
    const more = h('div', 'resolvedbody');
    node.append(head, more);
    const outcome = head.lastChild;
    let made;
    return {
      node,
      update() {
        node.hidden = entry.choice === undefined; // Until then it is shown above the message box.
        const label = entry.choices?.find((c) => c.id === entry.choice)?.label;
        const refused = { plan: 'Kept planning', question: 'Skipped' }[entry.kind] || 'Denied';
        outcome.textContent = {
          deny: refused, none: 'Not answered', allow: entry.auto ? 'Allowed automatically' : 'Allowed', submit: 'Answered',
          planAsk: 'Approved', planEdits: 'Approved, edits accepted',
        }[entry.choice] || label || 'Allowed';
        outcome.dataset.choice = entry.choice || '';
        const next = JSON.stringify([entry.choice, entry.answers, entry.text, entry.markdown]);
        if (node.hidden || next === made) return;
        made = next;
        more.replaceChildren();
        if (entry.kind === 'question') more.append(answeredQuestions(entry));
        if (entry.text) more.append(h('p', 'reason', `Reason: ${visible(entry.text)}`));
        if (entry.kind !== 'plan' || !entry.markdown) return;
        const toggle = button('quiet toggle');
        const plan = h('div', 'answer planbody');
        toggle.append(icon('chevron'), h('span', '', 'Read the plan'));
        disclosure(toggle, plan, () => renderMarkdown(plan, entry.markdown))(false);
        more.append(toggle, plan);
      },
    };
  }

  Object.assign(ui, { askCard, askView, forgetAnswers: () => answered.clear() });
})();
