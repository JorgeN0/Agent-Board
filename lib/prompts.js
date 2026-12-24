'use strict';

// The saved prompts: short texts that a click puts into the message box. They are kept for all projects.
// Nothing here imports `vscode`.

const SAVED = 'agentBoard.prompts';
const MOST = 30;
const NAME = 40;
const TEXT = 4000;

// The page puts the cursor where ": ." leaves a gap.
const FIRST = [
  { name: 'Write tests', text: 'Write tests for the code that was changed last, or for the part I name here: . Cover normal use and mistakes. Run them and tell me the result.' },
  { name: 'Explain this code', text: 'Explain in everyday words what the code does, or the part I name here: . Say what each main piece is for. Do not change anything.' },
  { name: 'Find bugs', text: 'Look for mistakes in the code that was changed last, or in the part I name here: . Tell me what could go wrong and how to see it happen. Do not fix anything until I say so.' },
  { name: 'Tidy up', text: 'Tidy up the code that was changed last, or the part I name here: . Make it easier to read without changing what it does. Then check that it still works and tell me what you changed.' },
];

const isName = (name) => typeof name === 'string' && name !== '' && name === name.trim() && name.length <= NAME && !/[\r\n\u2028\u2029]/.test(name);
const isText = (text) => typeof text === 'string' && text.trim() !== '' && text.length <= TEXT;
const same = (name) => (one) => one.name.toLowerCase() === name.toLowerCase();

/** `confirm`, `pick` and `input` are those of dialogs.js. `onChange` hears that the list is another. */
function createPrompts({ memory, confirm, pick, input, onChange }) {
  /** What is stored is checked each time: another version or another window may have written it. */
  function list() {
    const saved = memory.get(SAVED);
    if (!Array.isArray(saved)) return FIRST.map((one) => ({ ...one }));
    const names = new Set();
    return saved
      .filter((one) => isName(one?.name) && isText(one.text) && !names.has(one.name.toLowerCase()) && names.add(one.name.toLowerCase()))
      .slice(0, MOST)
      .map(({ name, text }) => ({ name, text }));
  }

  async function keep(prompts) {
    await memory.update(SAVED, prompts);
    onChange();
  }

  async function save(typed) {
    if (typeof typed !== 'string') return undefined;
    const text = typed.trim();
    if (!text) return confirm('Write the text first', 'Type into the box what the button should put there. Then choose "Save as a button…" again.');
    if (text.length > TEXT) return confirm('This text is too long for a button', `A button can hold ${TEXT.toLocaleString('en')} characters. This has ${text.length.toLocaleString('en')}.`);
    const given = await input({
      title: 'Name of the button',
      prompt: 'A short name, such as "Check the spelling".',
      validate(value) {
        if (!value.trim()) return 'Type a name.';
        return isName(value.trim()) ? undefined : `A name is one line of at most ${NAME} characters.`;
      },
    });
    const name = given?.trim();
    if (!isName(name)) return undefined;
    const old = list().find(same(name));
    if (old && await confirm(`Replace the button "${old.name}"?`, 'There is a button with this name already. Its text is replaced with what is in the box.', ['Replace']) !== 'Replace') return undefined;
    const prompts = list(); // Read again: another window may have changed it meanwhile.
    const at = prompts.findIndex(same(name));
    if (at < 0 && prompts.length >= MOST) return confirm('There is no room for another button', `You have ${MOST}. Remove one first.`);
    prompts.splice(at < 0 ? prompts.length : at, 1, { name, text });
    return keep(prompts);
  }

  async function remove() {
    const offered = list().map(({ name, text }) => ({ label: name, description: text.length > 100 ? `${text.slice(0, 100)}…` : text }));
    if (!offered.length) return undefined;
    const chosen = await pick(offered, { title: 'Which button should be removed?' });
    return chosen && keep(list().filter((one) => one.name !== chosen.label));
  }

  return {
    list,
    /** What a page asks for. Its messages are not trusted. */
    async receive({ name, text }) {
      if (name === 'save') await save(text);
      else if (name === 'remove') await remove();
    },
  };
}

module.exports = { createPrompts };
