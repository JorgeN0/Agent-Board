'use strict';

// What one agent is told of the conversation another had. Works on the events of a chat only.
// Nothing here imports `vscode`.

const GAP = '(Part of the conversation is left out here.)';
const MAX_STEP = 200;

const line = (text) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > MAX_STEP ? `${whole(one.slice(0, MAX_STEP))}…` : one;
};

// A cut must not leave half a surrogate pair behind, at either end.
const whole = (text) => text.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, '');

/** What the user said to a question. Nothing else of it is for the next agent. */
function answerText({ kind, title, questions = [], choices = [], choice, answers, text }) {
  if (choice === undefined || choice === 'none') return undefined;
  const reason = text ? `, and said: ${text}` : '';
  if (kind === 'question' && answers) {
    return questions.map((q) => `(User was asked "${line(q.text)}" and answered: ${answers[q.id]?.join(', ') || 'nothing'}${reason})`).join('\n');
  }
  const decision = choices.find((one) => one.id === choice)?.label || choice;
  return `(User was asked "${line(title)}" and answered: ${decision}${reason})`;
}

/** One line for a step, or for a run of edits. */
function stepText({ kind, title, detail, files = [], status }, label) {
  const failed = status === 'failed' || status === 'declined' ? `, which ${status === 'failed' ? 'failed' : 'was not allowed'}` : '';
  if (kind === 'edit') {
    const names = files.map((file) => line(file.path)).join(', ') || line(title);
    return { changed: !failed && names, text: `(${label} changed: ${names}${failed})` };
  }
  if (kind === 'command') return { text: `(${label} ran: ${line(detail || title)}${failed})` };
  return { text: `(${label} did: ${line(title)}${failed})` };
}

// Only a new part begins at the start of a line. So nothing an agent wrote, or only quoted, can look
// like a message of the user or like the end of the conversation.
const asPart = (text) => text.replace(/\r\n?|[\u2028\u2029\v\f]/g, '\n').replace(/\n/g, '\n  ');

/** The newest parts that fit in `room`. If not even the last one does, the end of that. */
function newest(parts, room) {
  let used = 0;
  let from = parts.length;
  while (from > 0 && used + parts[from - 1].length + 1 <= room) {
    from -= 1;
    used += parts[from].length + 1;
  }
  if (from < parts.length || !parts.length || room <= 2) return parts.slice(from).join('\n');
  return `  ${whole(parts.at(-1).slice(2 - room))}`;
}

/** The conversation as plain text, at most `most` characters long. */
function conversationText(events, { most = Infinity } = {}) {
  let label = events.find((event) => event.type === 'agent')?.fromLabel || 'Assistant';
  const parts = [];
  let changed; // The line of the run of edits that is going on.
  let first; // Where the first message of the user is.
  for (const event of events) {
    let text;
    if (event.type === 'user') {
      first ??= parts.length;
      text = [`User: ${event.text}`, ...(event.images || []).map((image) => `(picture: ${image.name})`)].join('\n');
    } else if (event.type === 'text' && event.text) text = `${label}: ${event.text}`;
    else if (event.type === 'ask') {
      // A plan is what the next agent may have to carry out, whether it was answered or not.
      const plan = event.kind === 'plan' && event.markdown ? `${label} proposed this plan: ${event.markdown}` : undefined;
      text = [plan, answerText(event)].filter(Boolean).join('\n') || undefined;
    }
    else if (event.type === 'agent') label = event.label;
    else if (event.type === 'tool') {
      const step = stepText(event, label);
      if (step.changed && changed !== undefined && changed === parts.length - 1) {
        parts[changed] = `${parts[changed].slice(0, -1)}, ${step.changed})`;
        continue;
      }
      if (step.changed) changed = parts.length;
      text = step.text;
    }
    if (text !== undefined) parts.push(asPart(text));
  }
  const full = parts.join('\n');
  if (full.length <= most) return full;
  // The first message says what the task is; after that the newest matters most.
  const head = whole((parts[first] ?? '').slice(0, Math.floor(most / 2)));
  const room = Math.max(0, most - head.length - GAP.length - 2);
  const tail = newest(parts.slice((first ?? -1) + 1), room);
  return [head, GAP, tail].filter(Boolean).join('\n');
}

/**
 * The events since this agent left the chat, or all of them. A line marked `unseen` does not count:
 * the agent left before it had got what came before.
 */
const sinceLeft = (events, agent) =>
  events.slice(events.findLastIndex((e) => e.type === 'agent' && e.from === agent && !e.unseen) + 1);

/** The texts that the agent wrote since the last message of the user. */
function textsSince(events) {
  const since = events.slice(events.findLastIndex((e) => e.type === 'user') + 1);
  return since.filter((e) => e.type === 'text' && e.text).map((e) => e.text);
}

/** All that the agent wrote since then. */
const lastAnswer = (events) => textsSince(events).join('\n\n');

/** What it wrote last: before that stands what it was about to do. */
const lastText = (events) => textsSince(events).at(-1) || '';

module.exports = { conversationText, sinceLeft, lastAnswer, lastText };
