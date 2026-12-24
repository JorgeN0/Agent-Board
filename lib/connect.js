'use strict';

// The Connect page: which AI programs are on this computer, whether they are signed in, and which of
// them the user wants to use. The programs sign in by themselves, in the browser. Agent Board starts
// that and hears whether it worked: it never reads what they print or keep. Nothing here imports `vscode`.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const agentsLib = require('./agents');
const { signIn: signInByProtocol } = require('./acp-session');
const { childEnv } = require('./json-process');

const { AGENTS } = agentsLib;
const CONNECTED = 'agentBoard.connected';
const LOGIN_LIMIT = 10 * 60_000;
const STOP_LIMIT = 3000; // For a login that does not end when it is told to.
const AT_ONCE = 2; // Each check starts a whole program.
const OLLAMA = 'ollama';

const READY = {
  claude: 'Signed in with your Claude plan.',
  astra: 'Signed in with your ChatGPT plan.',
  local: 'Free. The models run on this computer, usually slower and weaker than the others.',
};

const LOCAL = [
  'The models run on this computer and cost nothing. They are usually slower and weaker than the others.',
  'Ollama gives them too little room for this kind of work. So Agent Board adds a copy with more room of each model you use, with a name that starts with "agent-board/". It shares the download and takes almost no space. Turning this off deletes the copies.',
].join('\n\n');

/** Runs a program's own login. All it says goes nowhere: only whether it worked counts. */
function runLogin({ program, args, env, cwd }) {
  const child = spawn(program, args, { cwd, env: childEnv(env), stdio: 'ignore' });
  const done = new Promise((resolve, reject) => {
    child.on('error', (error) => reject(new Error(error.message)));
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('Signing in was not finished.'))));
  });
  function cancel() {
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), STOP_LIMIT).unref(); // Does nothing if it has ended.
  }
  return { done, cancel };
}

/**
 * @param {{memory: {get: (key: string) => any, update: (key: string, value: any) => any},
 *   settings: () => object, folder: string, check: (agent: string) => Promise<object>,
 *   confirm: (title: string, detail: string, buttons: string[]) => Promise<string|undefined>,
 *   openLink: (address: string) => any, post: (message: object) => void, onChange: () => void}} host
 *   `check` starts a program without a message and says { isReady, plan, models } or { error, signIn }.
 *   `folder` is where a program is started that does no work. `onChange` hears that another set of
 *   agents can be picked. `removeCopies` deletes what was added to Ollama for the local models.
 */
function createConnect({ memory, settings, folder, check, confirm, openLink, post, onChange, removeCopies = async () => {} }) {
  const known = new Map(); // id -> { state, detail, signIn, models }
  const logins = new Map(); // id -> { cancel, done }
  let isOpen = false;
  let looking; // The checks of all programs, while they run.

  const connected = () => {
    const saved = memory.get(CONNECTED);
    return Array.isArray(saved) ? saved.filter((id) => Object.hasOwn(AGENTS, id)) : [];
  };
  const isOn = (id) => !AGENTS[id].asksFirst || connected().includes(id);
  const isInstalled = (id) => agentsLib.programExists(agentsLib.programFor(id, settings()))
    && (!AGENTS[id].isLocal || agentsLib.programExists(OLLAMA));
  const shown = () => Object.keys(AGENTS).filter((id) => !AGENTS[id].isExtra || isOn(id) || isInstalled(id));

  function describe(id) {
    const { label, tool, asksFirst } = AGENTS[id];
    const { state = 'checking', detail = '', signIn, models } = known.get(id) || {};
    return {
      id, label, tool, state, detail, isOn: isOn(id), isFixed: !asksFirst,
      ...(state === 'signedOut' && { signIn }), ...(models && { models }),
      ...(state === 'missing' && { install: { text: 'Open this page again once it is installed.' } }),
    };
  }

  const draw = (open) => { if (isOpen) post({ type: 'connect', programs: shown().map(describe), ...(open && { open }) }); };
  function set(id, about) {
    known.set(id, about);
    draw();
  }

  function detailOf(id, { plan, models }) {
    const words = READY[id] || (plan ? `Signed in with your plan: ${plan}.` : 'It starts. Which account or plan it uses cannot be seen from here.');
    const count = AGENTS[id].isLocal && models ? ` ${models} ${models === 1 ? 'model' : 'models'} found.` : '';
    return `${words}${count}${AGENTS[id].isUntested ? ' It has not been tried with Agent Board yet.' : ''}`;
  }

  async function look(id) {
    if (logins.has(id)) return;
    if (!isInstalled(id)) {
      set(id, { state: 'missing', detail: `The program "${agentsLib.programFor(id, settings())}" is not on this computer.` });
      return;
    }
    // What is known stays on the page until something else is true.
    if (known.get(id)?.state !== 'ready') set(id, { state: 'checking' });
    let found;
    try {
      found = await check(id) || {};
    } catch (error) {
      found = { error: error.message };
    }
    if (logins.has(id)) return;
    if (found.isReady) set(id, { state: 'ready', detail: detailOf(id, found), models: found.models });
    else if (found.signIn?.length) set(id, { state: 'signedOut', detail: `Sign in to use ${AGENTS[id].label}.`, signIn: found.signIn });
    else set(id, { state: 'failed', detail: found.error || 'It could not be checked.' });
  }

  /** A second call while they run would start twice as many programs. */
  function lookAtAll() {
    if (looking) return looking;
    const left = shown();
    const lane = async () => { while (left.length) await look(left.shift()); };
    looking = Promise.all(Array.from({ length: AT_ONCE }, lane)).finally(() => { looking = undefined; });
    return looking;
  }

  async function signIn(id, method) {
    const offered = known.get(id)?.signIn || [];
    if (logins.has(id) || !offered.some((way) => way.id === method)) return;
    const { env, args, program } = agentsLib.buildChatLaunch(id, {}, settings());
    const { login: own } = AGENTS[id];
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const login = own ? runLogin({ program, args: own, env, cwd: folder }) : signInByProtocol({ program, args, env, cwd: folder, method });
    let isCancelled = false;
    logins.set(id, { done: login.done, cancel() { isCancelled = true; login.cancel(); } });
    set(id, { state: 'signingIn', detail: 'Finish signing in on the page that opened in your browser, then come back here.', signIn: offered });
    const limit = setTimeout(login.cancel, LOGIN_LIMIT);
    let problem;
    try {
      await login.done;
    } catch (error) {
      if (!isCancelled) problem = error.message;
    } finally {
      clearTimeout(limit);
      logins.delete(id);
    }
    known.delete(id);
    await look(id);
    const now = known.get(id);
    if (problem && now?.state === 'signedOut') set(id, { ...now, detail: `${problem} ${now.detail}` });
  }

  async function turnOn(id) {
    const { label, tool, asksFirst, isLocal, isUntested, plan } = AGENTS[id];
    if (!asksFirst || isOn(id) || known.get(id)?.state !== 'ready') return;
    const isWanted = await confirm(`Use ${label} in Agent Board?`, isLocal ? LOCAL : [
      plan
        ? `${tool} uses your own account. Before each conversation Agent Board checks that it names a plan, and sends nothing if it does not. Keys in your environment are not passed on to it.`
        : `${tool} uses your own account. Agent Board cannot see what it charges, so look at your plan there first. Keys in your environment are not passed on to it.`,
      'It starts in the mode that asks you before it changes files or runs commands. How well it keeps to that is up to the program.',
      isUntested && 'It has not been tried with Agent Board yet, so watch what it does at first.',
    ].filter(Boolean).join('\n\n'), [`Use ${label}`]) === `Use ${label}`;
    if (!isWanted || isOn(id)) return draw();
    await memory.update(CONNECTED, [...connected(), id]);
    draw();
    onChange();
  }

  /** The home page's button. What stands in the way of turning it on is shown on the Connect page. */
  async function use(id) {
    try {
      await look(id);
      if (known.get(id)?.state === 'ready') await turnOn(id);
      if (!isOn(id) && known.get(id)?.state !== 'ready') open(true).catch(() => {}); // Each card says what is wrong.
    } finally {
      post({ type: 'used', id }); // The page stops waiting, and picks it if it is on now.
    }
  }

  async function turnOff(id) {
    if (!AGENTS[id].asksFirst || !isOn(id)) return;
    await memory.update(CONNECTED, connected().filter((other) => other !== id));
    if (AGENTS[id].isLocal) await removeCopies().catch(() => {}); // Ollama may not be running. They do no harm.
    draw();
    onChange();
  }

  /** `show` also brings the page up, for when it was not opened from the page itself. */
  function open(show = false) {
    isOpen = true;
    draw(show);
    return lookAtAll();
  }

  return {
    open,
    /** The agents that can be picked, in their usual order. */
    available: () => Object.keys(AGENTS).filter(isOn),
    /** Those whose program is on this computer, but which the user has not turned on. */
    others: () => Object.keys(AGENTS).filter((id) => !isOn(id) && isInstalled(id)),
    /** What the page asks for. Its messages are not trusted. */
    async receive({ name, id, method } = {}) {
      if (name === 'open') return open();
      if (name === 'close') {
        isOpen = false;
        return undefined;
      }
      if (typeof id !== 'string' || !Object.hasOwn(AGENTS, id)) return undefined;
      switch (name) {
        case 'check': return look(id);
        case 'signIn': return signIn(id, method);
        case 'cancel': return logins.get(id)?.cancel();
        case 'on': return turnOn(id);
        case 'use': return use(id);
        case 'off': return turnOff(id);
        case 'help': return AGENTS[id].help && openLink(AGENTS[id].help);
        default: return undefined;
      }
    },
    /** For when VS Code closes. Resolves when every login has ended: one that will not is killed. */
    dispose() {
      isOpen = false;
      return Promise.allSettled([...logins.values()].map(({ cancel, done }) => {
        cancel();
        return done;
      }));
    },
  };
}

module.exports = { createConnect };
