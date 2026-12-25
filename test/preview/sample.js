'use strict';

// A stand-in for the host, with a sample conversation. Only for looking at the page in a browser.

(() => {
  const query = new URLSearchParams(location.search);
  const wanted = query.get('state') || 'chat';
  const theme = query.get('theme') === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  document.body.classList.add(`vscode-${theme}`);

  const chat = [
    { type: 'session', id: 'sample', model: 'sample' },
    { type: 'busy', busy: true },
    { type: 'user', id: 'u1', checkpoint: 'sample', text: 'The login form submits twice when you press Enter. Can you fix it and add a test?' },
    { type: 'thinking', id: 'th1', text: 'The form probably has both a keydown handler and a native submit.' },
    { type: 'plan', steps: [
      { text: 'Find why Enter submits twice', status: 'done' },
      { text: 'Fix the handler', status: 'done' },
      { text: 'Add a test', status: 'active' },
      { text: 'Run the test suite', status: 'pending' },
    ] },
    { type: 'tool', id: 't1', kind: 'read', title: 'Read src/login.js', status: 'done', files: [{ path: 'src/login.js', diff: '' }] },
    { type: 'tool', id: 't2', kind: 'edit', title: 'Edit src/login.js', status: 'done', files: [{ path: 'src/login.js', diff: "@@ -12,7 +12,4 @@ export function attach(form) {\n   form.addEventListener('submit', onSubmit);\n-  form.addEventListener('keydown', (event) => {\n-    if (event.key === 'Enter') onSubmit(event);\n-  });\n+  // Enter already submits a form, so no key handler is needed.\n }\n" }] },
    { type: 'text', id: 'a1', text: 'The form had **two** ways to submit: the browser\'s own, and a `keydown` handler. I removed the handler.\n\n```js\nform.addEventListener(\'submit\', onSubmit);\n```\n\nNext:\n\n- [x] one `submit` listener\n- [ ] a test that presses Enter once\n\nSee [the HTML spec](https://html.spec.whatwg.org/#implicit-submission).' },
    { type: 'tool', id: 't3', kind: 'command', title: 'Run npm test', detail: 'npm test', status: 'failed', output: '✖ submits once (4.1ms)\n  AssertionError: 0 !== 1' },
    { type: 'check', id: 'c1', kind: 'setup', status: 'passed', command: 'npm ci', output: 'added 120 packages in 8s\n', seconds: 9 },
    { type: 'check', id: 'c2', kind: 'checks', status: 'failed', command: 'npm test\nnpm run lint', note: '"npm test" ended with exit code 1.', output: '✖ submits once (4.1ms)\n  AssertionError: 0 !== 1\n<img src=x onerror=alert(1)>\n', seconds: 74 },
    { type: 'changes', id: 'card', message: 'u1', from: 'a', to: 'b', added: 14, removed: 3, files: [
      { path: 'src/login.js', status: 'M', added: 1, removed: 3 },
      { path: 'test/forms/login/submits-only-once-when-enter-is-pressed.test.js', status: 'A', added: 13, removed: 0 },
      { path: 'docs/old-notes.md', status: 'D', added: 0, removed: 90 },
      { path: 'assets/logo.png', status: 'M', note: 'This file is not text, so its changes cannot be shown here.' },
    ] },
    { type: 'compact', status: 'done', before: 158000, size: 200000, after: 24000 },
    { type: 'usage', used: 68000, size: 200000, compactsAt: 167000, parts: [
      { name: 'Messages', tokens: 41000 }, { name: 'System prompt', tokens: 3000 }, { name: 'Tools', tokens: 18000 }, { name: 'Memory files', tokens: 6000 },
    ] },
    { type: 'notice', level: 'info', undo: 'sample', text: 'The files were changed back (2 files). Commits stayed. The files as they were before are saved. Claude is told with your next message.' },
    { type: 'ask', id: 'old1', kind: 'question', title: 'Questions', questions: [{ id: 'a', text: 'Which browser should the test use?' }], choices: [] },
    { type: 'asked', id: 'old1', choice: 'submit', answers: { a: ['None, a fake form'] } },
    { type: 'ask', id: 'old2', kind: 'plan', title: 'Plan', markdown: '1. Find the handler', choices: [] },
    { type: 'asked', id: 'old2', choice: 'planAsk' },
  ];
  const ask = [
    { type: 'tool', id: 't4', kind: 'command', title: 'Install jsdom', detail: 'npm install --save-dev jsdom', status: 'running' },
    { type: 'ask', id: 'q1', kind: 'command', title: 'Run a command', notes: ['This downloads a package from the internet.'], detail: 'npm install --save-dev jsdom', reason: 'The test needs a DOM to press Enter in.', choices: [
      { id: 'allow', label: 'Allow' }, { id: 'allowSession', label: 'Allow for this conversation' }, { id: 'deny', label: 'Deny' },
    ] },
  ];
  const extra = {
    plan: { type: 'ask', id: 'p1', kind: 'plan', title: 'Plan', markdown: 'The fix:\n\n1. Find the handler\n2. Remove it\n\n- then run the tests', choices: [{ id: 'planAsk' }, { id: 'planEdits' }, { id: 'deny', label: 'Keep planning' }] },
    question: { type: 'ask', id: 'p2', kind: 'question', title: 'Questions', questions: [{ id: 'a', header: 'Tests', text: 'Which test runner?', options: [{ label: 'node:test', detail: 'Built in' }, { label: 'Jest' }] }, { id: 'b', text: 'Also run', multi: true, options: [{ label: 'The linter' }, { label: 'The type check' }] }], choices: [{ id: 'submit' }, { id: 'deny', label: 'Skip' }] },
    queue: { type: 'queue', items: [{ id: '1', text: 'Also update the README when you are done', images: [] },
      { id: '2', text: 'Run the whole test suite once more', images: [], at: Date.now() + 2 * 86400000 },
      { id: '3', text: 'Ask about the slow test', images: [], due: Date.now() - 3600000 }] },
  }[wanted];
  const about = {
    models: [{ id: 'default', label: 'Default', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'], defaultEffort: 'high', fast: { label: 'Fast', detail: 'Answers about 1.5 times as fast.' } }],
    can: ['goal', 'review', 'tools', 'suggest'],
    styles: ['default', 'Explanatory', 'Learning'],
    commands: [{ name: 'init', detail: 'Write a guide to this project' }],
  };
  const limits = { claude: { windows: [{ label: '5 hours', usedPercent: 61, resetsAt: Date.now() + 3600000 }, { label: '7 days', usedPercent: 24 }] }, astra: { windows: [{ label: '5 hours', usedPercent: 12 }, { label: '7 days', usedPercent: 97 }] }, gemini: { windows: [{ label: '5 hours', usedPercent: 33 }, { label: '7 days', usedPercent: 8 }] } };
  const models = (...labels) => ({ models: labels.map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), label })) });
  const events = {
    chat: [...chat, { type: 'text', id: 'a2', text: 'The test failed because there is no DOM in Node. I will write it against a small fake form instead.' }, { type: 'busy', busy: false }, { type: 'turn', status: 'done' }],
    ask: [...chat, ...ask],
    empty: [],
    ended: [...chat, { type: 'end', error: 'Claude Code is not signed in with a subscription.', signIn: [{ id: 'web', label: 'Sign in' }] }],
  }[wanted] || (extra ? [...chat, extra] : chat);

  const prompts = ['Write tests', 'Explain this code', 'Find bugs', 'Tidy up', 'Check the <b>spelling</b> of every page']
    .map((name) => ({ name, text: `${name} in the part I name here: . Then tell me the result.` }));

  let saved;
  const send = (data) => window.postMessage(data, '*');
  window.acquireVsCodeApi = () => ({
    getState: () => saved,
    setState: (value) => { saved = value; },
    postMessage(message) {
      console.log('to host', JSON.stringify(message));
      if (message.type === 'ready') {
        const place = query.get('place') || 'tab';
        const isHome = wanted === 'none' || wanted === 'home';
        const agents = [{ id: 'claude', label: 'Claude', canReview: true, hasPlan: true }, { id: 'astra', label: 'Codex', canReview: true, hasPlan: true }, { id: 'gemini', label: 'Gemini' }, { id: 'local', label: 'Local', isLocal: true }];
        const others = [{ id: 'grok', label: 'Grok' }];
        const offers = {
          claude: { ...about, models: [...about.models, ...models('Sample large', 'Sample small').models] },
          astra: models('Sample one', 'Sample two'),
          gemini: models('Sample pro', 'Sample flash'),
          local: models('sample-coder', 'sample-mini'),
        };
        const member = (agent, label, more) => ({ key: agent, agent, label, status: 'idle', ...more });
        const team = query.get('team') ? { id: 't', kind: 'together', step: 'combine', steps: ['work', 'combine', 'check', 'fix'], status: query.get('team'), reason: 'Codex was stopped.', members: [member('claude', 'Claude', { isLead: true, status: 'working' }), member('astra', 'Codex')] } : null;
        // The card of "Run app": ?app=running, failed or passed.
        const app = query.get('app') ? { id: 'a1', command: 'npm run dev', status: query.get('app'), seconds: 74,
          note: query.get('app') === 'failed' ? '"npm run dev" ended with exit code 1.' : '',
          url: query.get('app') === 'running' ? 'http://localhost:5173/' : '',
          output: '> fix-login@1.0.0 dev\n> vite\n\n  VITE ready in 412 ms\n\n  Local:   http://localhost:5173/\n  Network: use --host to expose\n<img src=x onerror=alert(1)>\n' } : null;
        const task = { name: 'fix-login', branch: 'claude/fix-login', agent: 'claude', agentLabel: 'Claude', isReview: false };
        send(isHome ? { type: 'init', place, key: '', events: [], prompts, limits, agents, others, offers, about: offers } : { type: 'init', place, key: 'sample', task, events, prompts, limits, about, offers, agents, others, team, app });
        const names = { claude: 'Claude', astra: 'Codex', gemini: 'Gemini', grok: 'Grok' };
        const task_ = (id, name, agent, state, more) => ({ id, name, branch: `${agent}/${name}`, agent, agentLabel: names[agent], state, detail: '', ...more });
        // What the agents do now, in every kind that the host has.
        const live = (model, effort, kind, line, more) => ({ live: { model, effort, kind, line, ...more } });
        const needs = [
          task_('1', 'fix-login', 'claude', 'needs', { current: true, busy: true, pinned: true, detail: '2 files changed', ...live('Sample large', 'high', 'ask', 'Asks: Run a command', { queued: 1 }) }),
          task_('5', 'release-notes', 'grok', 'needs', { busy: true, detail: '1 file changed', ...live('Sample four', undefined, 'ask', 'Asks: Which browser should the test use?') }),
        ];
        const working = [
          task_('2', 'shopping-cart-total-is-wrong-again', 'astra', 'working', { busy: true, detail: '3 files changed', also: 'also in "dark-mode"', hint: 'Branch: codex/shopping-cart-total-is-wrong-again\nAlso changed in "dark-mode": src/cart.js', ...live('Sample one', 'xhigh', 'tool', 'Run npm test -- --runInBand --coverage src/components/checkout/cart-total.test.js', { helpers: 2, queued: 2 }) }),
          task_('6', 'search-box', 'gemini', 'working', { busy: true, detail: 'no files changed', ...live('Sample pro', undefined, 'think', 'Thinking') }),
          task_('7', 'tidy-config', 'claude', 'working', { busy: true, detail: '1 file changed', ...live('Sample small', 'low', 'write', 'Writing the answer') }),
          task_('8', 'login-tests', 'astra', 'working', { busy: true, detail: '4 files changed', ...live('Sample two', 'medium', 'helpers', 'Helpers go on', { helpers: 1 }) }),
        ];
        // ?tasks=12 makes the list long.
        for (let i = 9; i <= Number(query.get('tasks') || 0); i += 1) {
          const agent = Object.keys(names)[i % 4];
          working.push(task_(String(i), `another-task-${i}`, agent, 'working', { detail: '1 file changed', ...live('Sample', 'high', 'tool', `Read src/part-${i}.js`) }));
        }
        send({ type: 'tasks', from: 'main', groups: wanted === 'none' ? [] : [
          { id: 'needs', title: 'Needs you', tasks: needs },
          { id: 'working', title: 'Working', tasks: working },
          { id: 'ready', title: 'Ready for review', tasks: [task_('3', 'dark-mode', 'claude', 'ready', { unread: true, detail: '2 files, 1 commit', live: { model: 'Sample large', effort: 'high', kind: 'asked', line: 'Asked: Should the theme follow the system setting?' } })] },
          { id: 'done', title: 'Done', tasks: [task_('4', 'typo', 'astra', 'done', { done: true, merged: true, detail: 'Merged' })] },
        ] });
        // The work of a day: bursts and pauses. ?work=none|quiet leaves it out or shows a silent hour.
        const minute = Math.floor(Date.now() / 60000);
        const burst = (seed, often) => Object.fromEntries(Array.from({ length: 1440 }, (_, back) => {
          const wave = Math.sin((back + seed * 37) / (11 + seed * 3)) + Math.sin((back + seed * 91) / (47 + seed));
          return [minute - back, wave > often && (back * 7 + seed) % 3 ? 1 + ((back * 13 + seed * 5) % 4) : 0];
        }).filter(([, steps]) => steps));
        const minutes = query.get('work') === 'quiet' ? {} : { claude: burst(1, 0.2), astra: burst(4, 0.7), gemini: burst(9, 1.1) };
        const hours = Object.fromEntries(['claude', 'astra', 'gemini'].map((id, i) => [id, Object.fromEntries(Array.from({ length: 168 }, (_, back) => [Math.floor(minute / 60) - back, Math.max(0, Math.round(30 * Math.sin(back / (4 + i)) + 12 - i * 9))]).filter(([, steps]) => steps))]));
        if (query.get('work') !== 'none') send({ type: 'work', now: Date.now(), isAll: true, minutes, hours, busy: query.get('work') === 'quiet' ? [] : ['claude', 'astra'] });
        // ?open=connect shows one program in each state.
        const programs = [
          { id: 'claude', label: 'Claude', tool: 'Claude Code', state: 'ready', detail: 'Signed in with your plan.', isOn: true, isFixed: true },
          { id: 'astra', label: 'Codex', tool: 'Codex', state: 'signedOut', detail: 'Sign in with your ChatGPT account.', isOn: true, isFixed: true, signIn: [{ id: 'chatgpt', label: 'Sign in with ChatGPT' }] },
          { id: 'gemini', label: 'Gemini', tool: 'Antigravity', state: 'ready', detail: 'What it bills cannot be seen from here.', isOn: false, isFixed: false },
          { id: 'grok', label: 'Grok', tool: 'Grok Build', state: 'signingIn', detail: 'Finish signing in on the page that opened.', isOn: false, isFixed: false },
          { id: 'local', label: 'Local', tool: 'Ollama, through Codex', state: 'missing', detail: 'Ollama is needed for this.', isOn: false, isFixed: false, install: { text: 'Install Ollama, then download a model:', command: 'ollama pull qwen3-coder:30b' } },
          { id: 'copilot', label: 'Copilot', tool: 'GitHub Copilot CLI', state: 'failed', detail: 'The program ended before it answered.', isOn: false, isFixed: false },
          { id: 'other', label: 'Another', tool: 'another', state: 'checking', detail: '', isOn: false, isFixed: false },
        ];
        if (query.get('open') === 'connect') send({ type: 'connect', programs, open: true });
        const diff = "@@ -1,3 +1,3 @@\n one\n-two <img src=x onerror=alert(1)>\n+three\n";
        const dialogs = {
          confirm: { kind: 'confirm', title: 'Remove the folder and branch of "typo"?', detail: 'These files are not in Git and will be lost:\n\n' + Array.from({ length: 30 }, (_, i) => `cache/file-${i}.tmp`).join('\n'), buttons: [{ id: 'remove', label: 'Remove Folder and Branch', danger: true }] },
          pick: { kind: 'pick', title: 'Which tasks should be side by side?', many: true, most: 4, items: Array.from({ length: 10 }, (_, i) => ({ id: String(i), label: `task-${i}`, detail: 'claude' })) },
          commands: { kind: 'input', title: 'Checks: the command', lines: true, value: 'npm test\ncargo test', detail: '"Run checks" runs it in the folder of a task. It runs on this computer, in the task\'s folder, with your rights, and it also runs what an AI wrote there.\n\nOne command per line, without a shell (Shift+Enter for a new line). Leave empty to have none.\n\nThe text in the box is a suggestion from the files of this project. It is used only if you press OK.' },
          cleanup: { kind: 'pick', title: 'Clean up finished tasks', many: true, button: 'Next', detail: '3 tasks cannot be removed now: 2 not merged yet, 1 with changes not committed.', items: [{ id: '0', label: 'typo', detail: 'codex/typo' }, { id: '1', label: 'shopping-cart-total-is-wrong-again', detail: 'claude/shopping-cart-total-is-wrong-again' }] },
          commit: { kind: 'input', button: 'Commit', title: 'Commit 2 files', value: 'fix-login', detail: 'All 2 files that are not committed go into the branch "claude/fix-login". Nothing is uploaded by Agent Board. Type the message.\n\nWarning: these new files may hold passwords or keys:\n.env\n\nThe project\'s Git hooks run too: pre-commit.' },
          input: { kind: 'input', title: 'New name for the task', value: 'fix-login', error: 'A task with this name is already there.' },
        };
        if (dialogs[query.get('dialog')]) send({ type: 'dialog', id: 'd', ...dialogs[query.get('dialog')] });
        if (query.get('toasts')) {
          send({ type: 'toast', id: 'i', level: 'info', text: 'Claude finished "fix-login".', button: 'Open' });
          send({ type: 'toast', id: 'w', level: 'warning', text: 'The terminal of "dark-mode" is still open.' });
          send({ type: 'toast', id: 'e', level: 'error', text: 'The task could not be merged: both sides changed src/login.js.' });
        }
        if (query.get('changes')) {
          send({ type: 'changes', id: 'c', title: 'fix-login', detail: 'Compared with main', notes: { of: 'sample', agent: 'Claude' }, files: [
            { path: 'src/components/forms/login/submit-handler.js', status: 'M' }, { path: 'test/login.test.js', status: 'A' }, { path: 'src/login.js', status: 'M', reviewed: true }, { path: 'logo.png', status: 'D', note: 'Not a text file.' }],
            uncommitted: { detail: '2 files', files: [{ path: 'src/components/forms/login/submit-handler.js', status: 'M' }, { path: '.env', status: 'A' }] } });
          send({ type: 'fileDiff', id: 'c', path: 'src/components/forms/login/submit-handler.js', diff, reviewable: true });
        }
        // ?open=model or ?open=slash shows that menu.
        setTimeout(() => {
          // ?open=search shows the search of the list, with ?find= typed into it.
          if (query.get('open') === 'search') {
            document.getElementById('tasks-find').click();
            const find = document.getElementById('tasks-filter');
            find.value = query.get('find') || 'claude';
            find.dispatchEvent(new Event('input'));
          }
          if (query.get('open') === 'list') document.getElementById('tasks-more').click();
          if (query.get('open') === 'head') document.getElementById('changes-head').click();
          if (query.get('open') === 'task') document.querySelector('.taskline button.small').click();
          if (query.get('open') === 'compare') {
            document.getElementById('start-several').click();
            const box = document.getElementById('start-input');
            box.value = 'Fix the total in the shopping cart';
            box.dispatchEvent(new Event('input'));
          }
          const input = document.getElementById('input');
          // ?open=typed|branches|later: a text in the box, the starting branches, the choices of "Send later".
          if (['typed', 'branches', 'later'].includes(query.get('open'))) {
            const box = document.getElementById(wanted === 'home' ? 'start-input' : 'input');
            box.value = 'Fix the total in the shopping cart';
            box.dispatchEvent(new Event('input'));
          }
          if (query.get('open') === 'branches') document.getElementById('start-branch').click();
          if (query.get('open') === 'later') document.getElementById(window.innerWidth < 300 ? 'more' : 'later').click();
          if (query.get('open') === 'later' && window.innerWidth < 300) document.querySelector('#head .menuitem').click();
          if (query.get('open') === 'model') document.getElementById(wanted === 'none' || wanted === 'home' ? 'start-model' : 'model').click();
          if (query.get('open') === 'more') document.getElementById('more').click();
          // ?open=hover shows the buttons of the messages.
          if (query.get('open') === 'hover') document.getElementById('scroll').scrollTop = 0;
          if (query.get('open') === 'hover') for (const node of document.querySelectorAll('.msgactions')) node.style.opacity = 1;
          if (query.get('open') === 'slash') {
            input.focus();
            input.value = '/';
            input.setSelectionRange(1, 1);
            input.dispatchEvent(new Event('input'));
          }
        }, 100);
      } else if (message.type === 'action' && message.name === 'tools') {
        send({ type: 'tools', key: message.key, tools: [
          { name: 'github', status: 'ready', tools: 26 }, { name: 'a-server-with-a-rather-long-name', status: 'signIn' },
          { name: 'database', status: 'failed', note: 'The program ended before it answered: <img src=x>' }, { name: 'browser', status: 'starting' }, { name: 'old', status: 'off', tools: 1 },
        ] });
      } else if (message.type === 'connect' && message.name === 'use') {
        setTimeout(() => send({ type: 'used', id: message.id }), 1000);
      } else if (message.type === 'turnDiff') {
        const diff = message.path === 'src/login.js'
          ? "@@ -12,7 +12,4 @@\n   form.addEventListener('submit', onSubmit);\n-  form.addEventListener('keydown', (event) => {\n-    if (event.key === 'Enter') onSubmit(event);\n-  });\n+  // Enter already submits a form, so no key handler is needed.\n }"
          : `@@ -0,0 +1,13 @@\n+const test = require('node:test');\n${'+// a line of the test\n'.repeat(12)}`;
        send({ type: 'turnDiff', key: message.key, id: message.id, path: message.path, diff });
      } else if (message.type === 'note') {
        send({ type: 'noted', seq: message.seq, name: message.name });
      } else if (message.type === 'branches') {
        send({ type: 'branches', usual: 'main', names: ['main', 'release/2.1', 'feature/a-branch-with-a-very-long-name-that-has-to-wrap', '<img src=x>'] });
      } else if (message.type === 'send') {
        send({ type: 'event', event: { type: 'user', text: message.text } });
      } else if (message.type === 'answer') {
        send({ type: 'event', event: { type: 'asked', id: message.id, choice: message.choice } });
      } else if (message.type === 'stop') {
        send({ type: 'event', event: { type: 'busy', busy: false } });
      } else if (message.type === 'complete') {
        send({ type: 'completions', key: message.key, seq: message.seq, items: [{ label: 'src/login.js', insert: '@src/login.js' }] });
      }
    },
  });
})();
