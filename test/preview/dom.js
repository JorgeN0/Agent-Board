'use strict';

// Just enough of a browser to run the page's scripts in Node, for test/page.test.js. It lays
// nothing out: every size is 0.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const media = path.join(__dirname, '..', '..', 'media');
const VOID = new Set(['input', 'br', 'hr', 'img']);
const camel = (name) => name.replace(/-(\w)/g, (all, c) => c.toUpperCase());

/** `saved`: what the page kept the last time, as after a reload. */
function createPage(saved) {
  const sent = [];
  const timers = []; // { run, at }; those of a second or more wait for wait().
  let clock = 0;
  let document;

  class Node {
    constructor() {
      this.childNodes = [];
      this.parentNode = null;
    }

    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes.at(-1) || null; }
    get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] || null; }
    get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
    get lastElementChild() { return this.children.at(-1) || null; }
    get textContent() { return this.childNodes.map((n) => n.textContent).join(''); }
    set textContent(text) { this.replaceChildren(...(text === '' ? [] : [new Text(String(text))])); }
    append(...nodes) { this.insert(this.childNodes.length, nodes); }
    prepend(...nodes) { this.insert(0, nodes); }
    insert(at, nodes) {
      const real = nodes.map((n) => (typeof n === 'string' ? new Text(n) : n));
      for (const node of real) node.remove();
      this.childNodes.splice(at, 0, ...real);
      for (const node of real) node.parentNode = this;
    }

    replaceChildren(...nodes) {
      for (const child of [...this.childNodes]) child.remove();
      this.append(...nodes);
    }

    insertBefore(node, next) {
      node.remove();
      this.insert(next ? this.childNodes.indexOf(next) : this.childNodes.length, [node]);
    }

    replaceWith(node) {
      const parent = this.parentNode;
      const at = parent.childNodes.indexOf(this);
      this.remove();
      parent.insert(at, [node]);
    }

    remove() {
      const parent = this.parentNode;
      if (!parent) return;
      // As in a browser, a removed node loses the focus.
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      parent.childNodes.splice(parent.childNodes.indexOf(this), 1);
      this.parentNode = null;
    }

    contains(node) {
      for (let at = node; at; at = at.parentNode) if (at === this) return true;
      return false;
    }
  }

  class Text extends Node {
    constructor(data) {
      super();
      this.data = data;
    }

    get nodeType() { return 3; }
    get nodeName() { return '#text'; }
    get textContent() { return this.data; }
    set textContent(text) { this.data = text; }
    appendData(more) { this.data += more; }
  }

  function matches(node, selector) {
    const parts = selector.match(/^[a-z0-9]+|[.#][\w-]+|\[[^\]]+\]/gi);
    return parts.every((part) => {
      if (part[0] === '.') return node.classList.contains(part.slice(1));
      if (part[0] === '#') return node.id === part.slice(1);
      if (part[0] !== '[') return node.nodeName === part.toUpperCase();
      const [, name, value] = /^\[([\w-]+)(?:="(.*)")?\]$/.exec(part);
      return value === undefined ? node.hasAttribute(name) : node.getAttribute(name) === value;
    });
  }

  class Element extends Node {
    constructor(tag) {
      super();
      this.tag = tag;
      this.attrs = new Map();
      this.listeners = {};
      this.style = Object.defineProperty({}, 'setProperty', { value(name, value) { this[name] = value; } });
      this.value = '';
      this.checked = false;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      const names = () => (this.getAttribute('class') || '').split(' ').filter(Boolean);
      const set = (list) => this.setAttribute('class', list.join(' '));
      this.classList = {
        contains: (name) => names().includes(name),
        add: (name) => set([...new Set([...names(), name])]),
        remove: (name) => set(names().filter((n) => n !== name)),
        toggle: (name, on = !names().includes(name)) => (on ? this.classList.add(name) : this.classList.remove(name)),
      };
      this.dataset = new Proxy({}, {
        get: (all, name) => this.attrs.get(`data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`),
        set: (all, name, value) => {
          this.setAttribute(`data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, value);
          return true;
        },
      });
    }

    get nodeType() { return 1; }
    get nodeName() { return this.tag.toUpperCase(); }
    get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }
    getAttribute(name) { return this.attrs.get(name) ?? null; }
    hasAttribute(name) { return this.attrs.has(name); }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    removeAttribute(name) { this.attrs.delete(name); }
    addEventListener(type, listener) { if (listener) (this.listeners[type] ||= []).push(listener); }
    querySelectorAll(selector) {
      const steps = selector.trim().split(/\s+(?![^[]*\])/);
      const all = [];
      const walk = (node) => {
        for (const child of node.children) {
          let up = child.parentNode;
          let i = steps.length - 2;
          for (; up && i >= 0; up = up.parentNode) if (up.nodeType === 1 && matches(up, steps[i])) i -= 1;
          if (i < 0 && matches(child, steps.at(-1))) all.push(child);
          walk(child);
        }
      };
      walk(this);
      return all;
    }

    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

    focus() {
      if (document.activeElement === this || this.disabled) return;
      const old = document.activeElement;
      document.activeElement = this;
      old?.dispatch('blur', {}, false);
      this.dispatch('focusin');
    }

    select() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; }

    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }

    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    }

    /** Sends an event up the tree. Returns it, to see whether its default was prevented. */
    dispatch(type, more = {}, bubbles = true) {
      const event = {
        type, target: this, detail: 1, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...more,
      };
      for (let at = this; at; at = bubbles ? at.parentNode : null) {
        for (const listener of at.listeners?.[type] || []) listener(event);
      }
      return event;
    }

    click(more) {
      if (this.disabled) return;
      if (this.type === 'radio') {
        for (const other of document.body.querySelectorAll('input')) if (other.name === this.name) other.checked = false;
        this.checked = true;
        this.dispatch('change');
      } else if (this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatch('change');
      }
      this.dispatch('click', more);
    }
  }

  // A few properties that are the same as their attribute.
  for (const [property, name] of [['className', 'class'], ['id', 'id'], ['type', 'type'], ['title', 'title'], ['name', 'name']]) {
    Object.defineProperty(Element.prototype, property, {
      get() { return this.getAttribute(name) || ''; },
      set(value) { this.setAttribute(name, value); },
    });
  }
  Object.defineProperty(Element.prototype, 'tabIndex', {
    get() { return Number(this.getAttribute('tabindex') ?? -1); },
    set(value) { this.setAttribute('tabindex', value); },
  });
  for (const name of ['hidden', 'disabled']) {
    Object.defineProperty(Element.prototype, name, {
      get() { return this.hasAttribute(name); },
      set(value) { if (value) this.setAttribute(name, ''); else this.removeAttribute(name); },
    });
  }

  document = new Element('html');
  document.body = new Element('body');
  document.append(document.body);
  document.createElement = (tag) => new Element(tag);
  document.createElementNS = (ns, tag) => new Element(tag);
  document.getElementById = (id) => document.querySelector(`#${id}`);
  document.activeElement = document.body;

  // The body of the page: plain tags with quoted attributes, which is all it has.
  let parent = document.body;
  const body = fs.readFileSync(path.join(media, 'chat-body.html'), 'utf8');
  for (const [, close, tag, attributes, text] of body.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/g).map((m) => [m[0], m[1], m[2], m[3], m[4]])) {
    if (text !== undefined) {
      if (text.trim()) parent.append(new Text(text));
    } else if (close) {
      parent = parent.parentNode;
    } else {
      const node = new Element(tag);
      for (const [, name, value] of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, value ?? '');
      node.value = node.getAttribute('value') || '';
      node.checked = node.hasAttribute('checked');
      parent.append(node);
      if (!VOID.has(tag)) parent = node;
    }
  }

  const window = new Element('window');
  let state = saved;
  Object.assign(window, {
    window,
    document,
    Node: { TEXT_NODE: 3 },
    console,
    URL,
    innerHeight: 800,
    navigator: { clipboard: { writeText: async (text) => { window.copied = text; } } },
    getSelection: () => ({ isCollapsed: true, containsNode: () => false }),
    getComputedStyle: () => ({ paddingTop: '4px', paddingBottom: '4px', lineHeight: '20px' }),
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: (run) => timers.push({ run, at: 0 }),
    performance: { now: () => clock },
    cancelAnimationFrame: () => {},
    setTimeout: (run, ms = 0) => timers.push({ run, at: ms < 1000 ? 0 : clock + ms }),
    clearTimeout: (n) => { if (n) timers[n - 1] = null; },
    FileReader: class {
      readAsDataURL(file) {
        this.result = `data:${file.type};base64,QUJD`;
        this.onload();
      }
    },
    acquireVsCodeApi: () => ({
      getState: () => state,
      setState: (value) => { state = value; },
      postMessage: (message) => sent.push(JSON.parse(JSON.stringify(message))),
    }),
  });
  window.stored = () => state;
  vm.createContext(window);
  for (const file of JSON.parse(fs.readFileSync(path.join(media, 'scripts.json'), 'utf8'))) {
    vm.runInContext(fs.readFileSync(path.join(media, file), 'utf8'), window, { filename: file });
  }

  /** Runs everything that was put off: drawing and timers. */
  const tick = () => {
    for (let i = 0; i < timers.length; i++) {
      const timer = timers[i];
      if (!timer || timer.at > clock) continue;
      timers[i] = null;
      timer.run();
    }
  };
  /** Lets time pass. */
  const wait = (ms) => {
    clock += ms;
    tick();
  };
  const $ = (selector) => document.querySelector(selector);
  return {
    window,
    document,
    sent,
    tick,
    wait,
    $,
    $$: (selector) => document.querySelectorAll(selector),
    last: () => sent.at(-1),
    /** A message from the host. */
    host(data) {
      window.dispatch('message', { data: JSON.parse(JSON.stringify(data)) });
      tick();
    },
    event(event) { this.host({ type: 'event', event }); },
    /** A key on the element that has the focus, or on `node`. */
    key(key, more, node = document.activeElement) {
      return node.dispatch('keydown', { key, ...more });
    },
    type(text, node = $('#input')) {
      node.focus();
      node.value = text;
      node.selectionStart = node.selectionEnd = text.length;
      node.dispatch('input');
    },
  };
}

module.exports = { createPage };
