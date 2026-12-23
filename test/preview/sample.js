'use strict';

// A stand-in for the host, with a sample conversation. Only for looking at the page in a browser.

(() => {
  const query = new URLSearchParams(location.search);
  const wanted = query.get('state') || 'chat';
  if (query.get('theme') === 'light') document.documentElement.dataset.theme = 'light';

  const chat = [
    { type: 'session', id: 'sample', model: 'sample' },
    { type: 'busy', busy: true },
    { type: 'user', text: 'The login form submits twice when you press Enter. Can you fix it and add a test?' },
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
    { type: 'usage', used: 68000, size: 200000 },
  ];
  const ask = [
    { type: 'tool', id: 't4', kind: 'command', title: 'Install jsdom', detail: 'npm install --save-dev jsdom', status: 'running' },
    { type: 'ask', id: 'q1', kind: 'command', title: 'Run a command', notes: ['This downloads a package from the internet.'], detail: 'npm install --save-dev jsdom', reason: 'The test needs a DOM to press Enter in.', choices: [
      { id: 'allow', label: 'Allow' }, { id: 'allowSession', label: 'Allow for this conversation' }, { id: 'deny', label: 'Deny' },
    ] },
  ];
  const events = {
    chat: [...chat, { type: 'text', id: 'a2', text: 'The test failed because there is no DOM in Node. I will write it against a small fake form instead.' }, { type: 'busy', busy: false }, { type: 'turn', status: 'done' }],
    ask: [...chat, ...ask],
    empty: [],
    ended: [...chat, { type: 'end', error: 'Claude Code is not signed in with a subscription.' }],
  }[wanted] || chat;

  let saved;
  const send = (data) => window.postMessage(data, '*');
  window.acquireVsCodeApi = () => ({
    getState: () => saved,
    setState: (value) => { saved = value; },
    postMessage(message) {
      console.log('to host', JSON.stringify(message));
      if (message.type === 'ready') {
        const place = query.get('place') || 'tab';
        const task = { name: 'fix-login', branch: 'claude/fix-login', agent: 'claude', agentLabel: 'Claude', isReview: false };
        send(wanted === 'none' ? { type: 'init', place, key: '', events: [] } : { type: 'init', place, key: 'sample', task, events });
      } else if (message.type === 'send') {
        send({ type: 'event', event: { type: 'user', text: message.text } });
      } else if (message.type === 'answer') {
        send({ type: 'event', event: { type: 'asked', id: message.id, choice: message.choice } });
      } else if (message.type === 'stop') {
        send({ type: 'event', event: { type: 'busy', busy: false } });
      } else if (message.type === 'pickFile') {
        send({ type: 'insert', key: message.key, text: '@src/login.js ' });
      }
    },
  });
})();
