// Dashboard behaviour tests. public/app.js is a classic browser script with no build step, so it runs here
// in a vm context against a small fake DOM built from the real public/index.html.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PUBLIC_DIR = process.env.DASHBOARD_PUBLIC_DIR || fileURLToPath(new URL('../public/', import.meta.url));
const readPublic = (name) => readFileSync(`${PUBLIC_DIR}/${name}`, 'utf8');
const APP_JS = readPublic('app.js');
const INDEX_HTML = readPublic('index.html');

const MINUTE = 60_000;
const T0 = Date.parse('2026-12-12T08:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

// ---------- fake DOM ----------

class FakeNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get textContent() { return this.childNodes.map((child) => child.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); if (value !== '' && value != null) this.append(String(value)); }
  append(...nodes) {
    for (let node of nodes) {
      if (typeof node === 'string') node = new FakeText(node, this.ownerDocument);
      if (node instanceof FakeFragment) { this.append(...node.childNodes); continue; }
      node.remove();
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  contains(node) { for (let current = node; current; current = current.parentNode) if (current === this) return true; return false; }
}
class FakeText extends FakeNode {
  constructor(data, doc) { super(doc); this.data = data; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
}
class FakeFragment extends FakeNode {}

function parseSelector(selector) {
  return selector.split(',').map((part) => {
    const s = part.trim();
    const compounds = [];
    let current = null;
    const take = () => (current ??= { tag: null, id: null, classes: [], attrs: [] });
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { if (current) compounds.push(current); current = null; i += 1; continue; }
      if (ch === '#' || ch === '.') {
        const name = /^[\w-]+/.exec(s.slice(i + 1))[0];
        if (ch === '#') take().id = name; else take().classes.push(name);
        i += 1 + name.length;
        continue;
      }
      if (ch === '[') {
        let j = i + 1;
        let name = '';
        while (/[\w-]/.test(s[j])) name += s[j++];
        let op = null;
        let value = null;
        if (s[j] === '*' && s[j + 1] === '=') { op = '*='; j += 2; } else if (s[j] === '=') { op = '='; j += 1; }
        if (op) {
          const quote = s[j++];
          value = '';
          while (s[j] !== quote) { if (s[j] === '\\') j += 1; value += s[j++]; }
          j += 1;
        }
        while (s[j] !== ']') j += 1;
        take().attrs.push({ name, op, value });
        i = j + 1;
        continue;
      }
      const tag = /^[a-zA-Z][\w-]*/.exec(s.slice(i))[0];
      take().tag = tag.toLowerCase();
      i += tag.length;
    }
    if (current) compounds.push(current);
    return compounds;
  });
}

function matchesCompound(element, compound) {
  if (compound.tag && element.localName !== compound.tag) return false;
  if (compound.id && element.id !== compound.id) return false;
  if (compound.classes.some((name) => !element.classList.contains(name))) return false;
  return compound.attrs.every(({ name, op, value }) => {
    const actual = element.getAttribute(name);
    if (actual === null) return false;
    if (op === '=') return actual === value;
    if (op === '*=') return actual.includes(value);
    return true;
  });
}

function matchesSelector(element, selector) {
  return parseSelector(selector).some((compounds) => {
    if (!matchesCompound(element, compounds.at(-1))) return false;
    let ancestor = element.parentNode;
    for (let k = compounds.length - 2; k >= 0; k -= 1) {
      while (ancestor instanceof FakeElement && !matchesCompound(ancestor, compounds[k])) ancestor = ancestor.parentNode;
      if (!(ancestor instanceof FakeElement)) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  });
}

const dataAttr = (prop) => `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

class FakeElement extends FakeNode {
  constructor(tag, doc) {
    super(doc);
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.attributes = new Map();
    this.listeners = new Map();
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.dataset = new Proxy({}, {
      get: (_, prop) => (typeof prop === 'string' ? this.getAttribute(dataAttr(prop)) ?? undefined : undefined),
      set: (_, prop, value) => { this.setAttribute(dataAttr(prop), value); return true; },
    });
  }
  getAttribute(name) { return this.attributes.get(name.toLowerCase()) ?? null; }
  setAttribute(name, value) { this.attributes.set(name.toLowerCase(), String(value)); }
  removeAttribute(name) { this.attributes.delete(name.toLowerCase()); }
  hasAttribute(name) { return this.attributes.has(name.toLowerCase()); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (name) => names().includes(name),
      toggle: (name, force) => {
        const on = force === undefined ? !names().includes(name) : Boolean(force);
        this.className = [...names().filter((n) => n !== name), ...(on ? [name] : [])].join(' ');
        return on;
      },
    };
  }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value) { if (value) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get href() { return this.getAttribute('href') ?? ''; }
  set href(value) { this.setAttribute('href', value); }
  set target(value) { this.setAttribute('target', value); }
  set rel(value) { this.setAttribute('rel', value); }
  set dateTime(value) { this.setAttribute('datetime', value); }
  set colSpan(value) { this.setAttribute('colspan', value); }
  get tabIndex() { return Number(this.getAttribute('tabindex') ?? -1); }
  set tabIndex(value) { this.setAttribute('tabindex', value); }
  get children() { return this.childNodes.filter((child) => child instanceof FakeElement); }
  matches(selector) { return matchesSelector(this, selector); }
  closest(selector) {
    for (let node = this; node instanceof FakeElement; node = node.parentNode) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => { for (const child of node.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, once: Boolean(options?.once) });
  }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter((entry) => entry.fn !== fn)); }
  dispatch(type, extra = {}) {
    const results = [];
    for (const entry of [...(this.listeners.get(type) || [])]) {
      if (entry.once) this.removeEventListener(type, entry.fn);
      results.push(entry.fn({ type, target: this, ...extra }));
    }
    return Promise.all(results);
  }
  click() { return this.disabled || this.hidden ? Promise.resolve([]) : this.dispatch('click'); }
  get focusable() {
    if (this.disabled) return false;
    if (this.hasAttribute('tabindex')) return true;
    return (this.localName === 'a' && this.hasAttribute('href')) || ['button', 'input'].includes(this.localName);
  }
  focus() {
    const doc = this.ownerDocument;
    if (doc.root.contains(this) && this.focusable && !doc.isHidden(this)) doc.focused = this;
  }
}

const VOID_TAGS = new Set(['meta', 'link', 'input', 'br', 'img', 'hr']);
const decode = (text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name]);

class FakeDocument {
  constructor(html) {
    this.root = new FakeElement('#document', this);
    this.focused = null;
    this.visibilityState = 'visible';
    this.listeners = new Map();
    const stack = [this.root];
    const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/gi;
    for (const match of html.matchAll(token)) {
      const [, close, open, attrs, text] = match;
      const top = stack.at(-1);
      if (text !== undefined) top.append(new FakeText(decode(text), this));
      else if (close) { while (stack.length > 1 && stack.pop().localName !== close.toLowerCase()); }
      else if (open) {
        const element = new FakeElement(open, this);
        for (const [, name, dq, sq, bare] of (attrs || '').matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
          element.setAttribute(name, decode(dq ?? sq ?? bare ?? ''));
        }
        top.append(element);
        if (!VOID_TAGS.has(element.localName)) stack.push(element);
      }
    }
    this.body = this.root.querySelector('body');
  }
  isHidden(element) { for (let node = element; node instanceof FakeElement; node = node.parentNode) if (node.hidden) return true; return false; }
  get activeElement() {
    const current = this.focused;
    return current && this.root.contains(current) && !this.isHidden(current) ? current : this.body;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createDocumentFragment() { return new FakeFragment(this); }
  createTextNode(text) { return new FakeText(text, this); }
  querySelector(selector) { return this.root.querySelector(selector); }
  querySelectorAll(selector) { return this.root.querySelectorAll(selector); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  dispatch(type) { return Promise.all((this.listeners.get(type) || []).map((fn) => fn({ type }))); }
}

// ---------- fake clock, timers, API ----------

function makeClock(start = T0) {
  let now = start;
  class FakeDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(now); }
    static now() { return now; }
  }
  const timers = new Map();
  let nextId = 1;
  return {
    Date: FakeDate,
    now: () => now,
    setTimeout: (fn, ms = 0) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every: 0 }); return id; },
    setInterval: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms, every: ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    // Moves time forward, firing due timers in order (as a sleeping tab does when it wakes).
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        now = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.fn();
      }
      now = end;
    },
  };
}

const response = (status, body, { json = true } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => { if (!json) throw new SyntaxError('Unexpected token <'); return structuredClone(body); },
});

function makeItems(count, prefix = 'n') {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${String(i).padStart(4, '0')}`,
    title: `Notice ${prefix}${i}`,
    url: `https://ssc.example/notice/${prefix}${i}`,
    category: i % 4 === 0 ? 'ssc' : 'rrb',
    sourceType: i % 3 === 0 ? 'discovery' : 'official',
    source: i % 4 === 0 ? 'SSC Western Region' : 'RRB Mumbai',
    officialSite: 'https://ssc.gov.in',
    publishedAt: iso(T0 - (i + 1) * 30 * MINUTE),
    publishedPrecision: 'datetime',
    firstSeenAt: null,
    provenance: [],
  }));
}

// clockOffset sets the server's clock relative to the page's (negative: the page clock runs ahead).
// staleAfterSeconds is sent in meta only when set, as an older API would omit it.
function makeServer(clock, { total = 30, clockOffset = 0, staleAfterSeconds } = {}) {
  const serverNow = () => clock.now() + clockOffset;
  const server = {
    now: serverNow,
    items: makeItems(total),
    ingestedAt: iso(serverNow() - 5 * MINUTE),
    lastSuccessfulIngestAt: iso(serverNow() - 5 * MINUTE),
    staleAfterSeconds,
    statuses: [
      { id: 'ssc-wr', name: 'SSC Western Region', category: 'ssc', type: 'official', ok: true, stale: false, error: null, itemCount: 10, lastSuccessAt: iso(serverNow() - 5 * MINUTE) },
      { id: 'rrb-mumbai', name: 'RRB Mumbai', category: 'rrb', type: 'official', ok: true, stale: false, error: null, itemCount: 10, lastSuccessAt: iso(serverNow() - 5 * MINUTE) },
      { id: 'google-news-ssc', name: 'Google News SSC', category: 'ssc', type: 'discovery', ok: true, stale: false, error: null, itemCount: 10, lastSuccessAt: iso(serverNow() - 5 * MINUTE) },
    ],
    lag: null,
    lagNote: null,
    calls: [],
    override: null,
  };
  server.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://localhost:8795/');
    server.calls.push({ path: parsed.pathname + parsed.search, cache: init.cache });
    const custom = server.override?.(parsed);
    if (custom) return custom();
    return server.handle(parsed);
  };
  // The default answer for a URL, so an override can change part of it.
  server.handle = async (parsed) => {
    const now = serverNow();
    if (parsed.pathname === '/api/v1/news') {
      const limit = Number(parsed.searchParams.get('limit') || 50);
      const offset = Number(parsed.searchParams.get('offset') || 0);
      const failing = server.statuses.filter((s) => !s.ok).length;
      const threshold = Number.isInteger(server.staleAfterSeconds) && server.staleAfterSeconds > 0 ? server.staleAfterSeconds * 1000 : 20 * MINUTE;
      return response(200, {
        data: server.items.slice(offset, offset + limit),
        meta: {
          total: server.items.length, limit, offset, categories: ['ssc', 'rrb', 'banking', 'other'], sourceStatus: server.statuses, provisional: true,
          ingestedAt: server.ingestedAt, lastSuccessfulIngestAt: server.lastSuccessfulIngestAt, servedAt: iso(now),
          stale: now - Date.parse(server.lastSuccessfulIngestAt) > threshold, partial: failing > 0, staleSourceCount: failing, backend: 'live',
          ...(server.staleAfterSeconds !== undefined ? { staleAfterSeconds: server.staleAfterSeconds } : {}),
        },
      });
    }
    if (parsed.pathname === '/api/v1/sources') {
      return response(200, {
        sources: server.statuses.map((s) => ({
          id: s.id, name: s.name, category: s.category, type: s.type, format: 'html', feedUrl: `https://${s.id}.example/`,
          officialSite: `https://${s.id}.example/`, verified: false, pollMinutes: 10, status: s, lag: server.lag ?? { precision: null, sampleSize: 0 },
        })),
        meta: { ingestedAt: server.ingestedAt, lastSuccessfulIngestAt: server.lastSuccessfulIngestAt, backend: 'live', servedAt: iso(now), lagBasis: 'x', lagNote: server.lagNote },
      });
    }
    return response(404, { error: 'not_found' });
  };
  return server;
}

const flush = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

async function loadApp({ clock = makeClock(), server = makeServer(clock), reduced = false, gsap } = {}) {
  const document = new FakeDocument(INDEX_HTML);
  const media = {
    matches: reduced,
    listeners: [],
    addEventListener(type, fn) { this.listeners.push(fn); },
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((entry) => entry !== fn); },
    set(matches) { this.matches = matches; for (const fn of [...this.listeners]) fn({ matches }); },
  };
  const sandbox = {
    document, Node: FakeNode, location: { href: 'http://localhost:8795/' }, URL, AbortController, console,
    CSS: { escape: (value) => String(value).replace(/["\\]/g, '\\$&') },
    fetch: server.fetch, Date: clock.Date,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, setInterval: clock.setInterval, clearInterval: clock.clearTimeout,
    matchMedia: () => media, gsap,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(APP_JS, context, { filename: 'public/app.js' });
  await flush();
  const $ = (selector) => document.querySelector(selector);
  return {
    clock, server, document, media, sandbox, $,
    run: (code) => vm.runInContext(code, context),
    text: (selector) => $(selector).textContent,
    cards: () => document.querySelectorAll('#news-list .news-card'),
    async click(selector) { await $(selector).click(); await flush(); },
  };
}

async function loadMoreTimes(app, times) {
  for (let i = 0; i < times; i += 1) await app.click('#load-more');
}

// ---------- tests ----------

test('dashboard loads the first page and renders cards, counts and source rows', async () => {
  const app = await loadApp();
  assert.equal(app.cards().length, 12);
  assert.equal(app.text('#status-label'), 'Live');
  assert.match(app.text('#result-count'), /^Showing 12 of 30 updates$/);
  assert.equal(app.document.querySelectorAll('#source-rows tr').length, 3);
  assert.equal(app.server.calls[0].path, '/api/v1/news?limit=100', 'first request must match the preload link');
});

test('dashboard-1: a silent refresh keeps pages loaded with "Load more" and keeps focus', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 250 }) });
  await loadMoreTimes(app, 9);
  assert.equal(app.run('state.items.length'), 200);
  assert.equal(app.cards().length, 120);

  const link = app.cards()[110].querySelector('h3 a');
  link.focus();
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.cards()[110].querySelector('h3 a'), link, 'unchanged data must not rebuild the list');

  // A new ingest: the list is re-fetched up to the loaded count and replaced as a whole.
  app.server.ingestedAt = iso(clock.now());
  app.server.lastSuccessfulIngestAt = iso(clock.now());
  app.server.items = [...makeItems(1, 'fresh'), ...app.server.items];
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.run('state.items.length'), 200);
  assert.equal(app.run('state.total'), 251);
  assert.equal(app.cards().length, 120);
  assert.equal(app.cards()[0].dataset.id, 'fresh0000');
  assert.equal(app.document.activeElement.closest('.news-card')?.dataset.id, link.closest('.news-card').dataset.id);
  assert.match(app.text('#result-count'), /^Showing 120 of 200 updates \(51 older not loaded yet\)$/);
});

test('dashboard-1: a failed page keeps the old list, and a vanished focused card moves focus to #updates', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 250 }) });
  await loadMoreTimes(app, 9);

  app.server.ingestedAt = iso(clock.now());
  app.server.override = (url) => (url.searchParams.get('offset') === '100' ? () => response(503, { error: 'upstream_unavailable' }) : null);
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.run('state.items.length'), 200, 'a partial reload must not shrink the list');

  app.server.override = null;
  app.cards()[5].querySelector('h3 a').focus();
  app.server.items = app.server.items.filter((item) => item.id !== app.cards()[5].dataset.id);
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.run('state.items.length'), 200);
  assert.equal(app.document.activeElement, app.$('#updates'));
});

test('dashboard-1: when later pages come from another ingest, the new first page still shows and the next poll retries', async () => {
  const clock = makeClock();
  const server = makeServer(clock, { total: 250 });
  const app = await loadApp({ clock, server });
  await loadMoreTimes(app, 9);
  const oldIngest = server.ingestedAt;
  app.cards()[110].querySelector('h3 a').focus();

  clock.advance(MINUTE);
  server.ingestedAt = iso(clock.now());
  server.lastSuccessfulIngestAt = iso(clock.now());
  server.items = [...makeItems(1, 'fresh'), ...server.items];
  // Offset pages answered from another isolate that still holds the previous ingest.
  server.override = (url) => (url.searchParams.has('offset') ? async () => {
    const body = await (await server.handle(url)).json();
    body.meta.ingestedAt = oldIngest;
    return response(200, body);
  } : null);
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.cards()[0].dataset.id, 'fresh0000', 'the new top notice is shown');
  assert.equal(app.run('state.items.length'), 200, 'the list neither shrinks nor grows');
  assert.equal(new Set(app.run('state.items.map(itemKey)')).size, 200, 'no duplicates');
  assert.equal(app.run('state.itemsIngestedAt'), oldIngest, 'the full reload is still owed');
  assert.equal(app.run('state.total'), 251);
  assert.equal(app.document.activeElement.closest('.news-card')?.dataset.id, 'n0110', 'focus stays on the same notice');
  assert.match(app.text('#header-updated'), /just now$/);

  // The next poll gets a consistent set of pages and replaces the list as a whole.
  server.override = null;
  await app.run('refresh({ silent: true })');
  await flush();
  assert.equal(app.run('state.itemsIngestedAt'), server.ingestedAt);
  assert.deepEqual([...app.run('state.items.map(itemKey)')], server.items.slice(0, 200).map((item) => item.id));
});

test('dashboard-1: a failed later page still shows the new first page', async () => {
  const clock = makeClock();
  const server = makeServer(clock, { total: 250 });
  const app = await loadApp({ clock, server });
  await loadMoreTimes(app, 9);
  server.ingestedAt = iso(clock.now());
  server.items = [...makeItems(2, 'fresh'), ...server.items];
  server.override = (url) => (url.searchParams.get('offset') === '100' ? () => Promise.reject(new TypeError('Failed to fetch')) : null);
  await app.run('refresh({ silent: true })');
  await flush();
  assert.deepEqual([...app.cards()].slice(0, 3).map((card) => card.dataset.id), ['fresh0000', 'fresh0001', 'n0000']);
  assert.equal(app.run('state.items.length'), 200);
});

test('dashboard-1: day labels and "New" chips stay correct while the ingest does not change', async () => {
  // T0 is 1:30 pm IST. The notice was published and first seen at 1:20 pm IST.
  const clock = makeClock();
  const server = makeServer(clock);
  server.items[0].publishedAt = iso(T0 - 10 * MINUTE);
  server.items[0].firstSeenAt = iso(T0 - 10 * MINUTE);
  const app = await loadApp({ clock, server });
  const card = () => app.cards()[0];
  const link = card().querySelector('h3 a');
  link.focus();
  assert.equal(card().querySelector('time').textContent, '12 Dec 2026, 1:20 pm IST · Today');
  assert.match(card().querySelector('.chip-new').textContent, /^New · seen 10 min ago$/);

  // Past IST midnight (12:30 am), polling all the while, with the same ingest.
  clock.advance(11 * 60 * MINUTE);
  await flush();
  assert.equal(app.run('state.itemsIngestedAt'), server.ingestedAt);
  assert.equal(card().querySelector('time').textContent, '12 Dec 2026, 1:20 pm IST · Yesterday');
  assert.match(card().querySelector('.chip-new').textContent, /^New · seen 11 hr ago$/);
  assert.equal(app.document.activeElement, link, 'updated in place, so focus is kept');

  // 24 hours after it was first seen the chip goes; a day later the label moves on again.
  clock.advance(13 * 60 * MINUTE);
  await flush();
  assert.equal(card().querySelector('.chip-new'), null);
  assert.equal(card().querySelector('time').textContent, '12 Dec 2026, 1:20 pm IST · Yesterday');
  clock.advance(24 * 60 * MINUTE);
  await flush();
  assert.equal(card().querySelector('time').textContent, '12 Dec 2026, 1:20 pm IST · 2 days ago');
  assert.equal(app.document.activeElement, link);
});

test('dashboard-5: the "New · seen <age>" chip is not a flex container, which would drop the space before the age', () => {
  const css = readPublic('style.css');
  const rule = /\.chip-new\s*{([^}]*)}/.exec(css)[1];
  assert.match(rule, /display:\s*inline-block/);
});

test('dashboard-2: the freshness label ages on the client while the tab sleeps, and waking refreshes', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock });
  assert.equal(app.text('#status-label'), 'Live');

  app.document.visibilityState = 'hidden';
  clock.advance(3 * 60 * MINUTE);
  await flush();
  assert.equal(app.text('#status-label'), 'Stale');
  assert.equal(app.$('#notice').dataset.tone, 'warning');
  assert.match(app.text('#notice'), /^Stale data: showing saved results from /);

  const before = app.server.calls.length;
  app.document.visibilityState = 'visible';
  await app.document.dispatch('visibilitychange');
  await flush();
  assert.ok(app.server.calls.length > before, 'becoming visible must refresh at once');
});

test('dashboard-2: client ageing uses servedAt plus local elapsed time, not the client clock', async () => {
  for (const clockOffset of [-30 * MINUTE, 30 * MINUTE]) {
    // The page clock is 30 minutes ahead of (then behind) the server; the data is 5 minutes old by the server's clock.
    const clock = makeClock();
    const app = await loadApp({ clock, server: makeServer(clock, { clockOffset }) });
    assert.equal(app.text('#status-label'), 'Live', `offset ${clockOffset / MINUTE} min`);
    assert.match(app.text('#header-updated'), / · 5 min ago$/, 'the header age agrees with the status');
    app.document.visibilityState = 'hidden';
    clock.advance(14 * MINUTE);
    assert.equal(app.text('#status-label'), 'Live', '19 min old');
    clock.advance(2 * MINUTE);
    assert.equal(app.text('#status-label'), 'Stale', '21 min old');
    assert.match(app.text('#header-updated'), / · 21 min ago$/);
  }
});

test('dashboard-2: a repeated servedAt (a 304 or HTTP-cached body) does not restart the age clock', async () => {
  const clock = makeClock();
  const server = makeServer(clock);
  const app = await loadApp({ clock, server });
  const cached = await (await server.handle(new URL('http://localhost:8795/api/v1/news?limit=100'))).json();
  assert.equal(cached.meta.servedAt, iso(clock.now()), 'same body the page received at load');
  server.override = (url) => (url.pathname === '/api/v1/news' ? () => response(200, cached) : null);
  const polls = () => server.calls.filter((call) => call.path.startsWith('/api/v1/news')).length;
  const before = polls();
  for (let minute = 0; minute < 16; minute += 1) {
    clock.advance(MINUTE);
    await flush();
  }
  assert.ok(polls() >= before + 3, 'the page kept polling');
  assert.equal(app.text('#status-label'), 'Stale', '5 min old at load + 16 min');
  assert.match(app.text('#notice'), /No newer update has been received yet\./);
});

test('D6: meta.staleAfterSeconds sets the client-side ageing threshold when present', async () => {
  // A longer threshold: 35 minutes old is still live, 65 minutes old is stale.
  let clock = makeClock();
  let app = await loadApp({ clock, server: makeServer(clock, { staleAfterSeconds: 3600 }) });
  app.document.visibilityState = 'hidden';
  clock.advance(30 * MINUTE);
  assert.equal(app.text('#status-label'), 'Live');
  clock.advance(30 * MINUTE);
  assert.equal(app.text('#status-label'), 'Stale');

  // A shorter threshold: 5 minutes old is live (the server agrees), 7 minutes old is already stale.
  clock = makeClock();
  app = await loadApp({ clock, server: makeServer(clock, { staleAfterSeconds: 300 }) });
  assert.equal(app.text('#status-label'), 'Live');
  app.document.visibilityState = 'hidden';
  clock.advance(2 * MINUTE);
  assert.equal(app.text('#status-label'), 'Stale');
  assert.match(app.text('#notice'), /No newer update has been received yet\./);
});

test('D6: without a valid meta.staleAfterSeconds the client falls back to 20 minutes', async () => {
  for (const staleAfterSeconds of [undefined, 0, -60, 90.5, '3600', null]) {
    const clock = makeClock();
    const app = await loadApp({ clock, server: makeServer(clock, { staleAfterSeconds }) });
    const label = `staleAfterSeconds=${JSON.stringify(staleAfterSeconds)}`;
    assert.equal(app.run('state.meta.staleAfterSeconds'), staleAfterSeconds, label);
    app.document.visibilityState = 'hidden';
    clock.advance(14 * MINUTE);
    assert.equal(app.text('#status-label'), 'Live', `${label}: 19 min old`);
    clock.advance(2 * MINUTE);
    assert.equal(app.text('#status-label'), 'Stale', `${label}: 21 min old`);
  }
});

test('dashboard-3: hero copy makes no completeness, speed or verification claim and stays provisional', () => {
  const hero = /<section class="hero[\s\S]*?<\/section>/.exec(INDEX_HTML)[0];
  const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(hero)[1];
  const eyebrow = /<p class="eyebrow">([\s\S]*?)<\/p>/.exec(hero)[1];
  for (const text of [heading, eyebrow]) {
    assert.doesNotMatch(text, /\b(every|all|complete|one place|fastest|instant|first|verified|real[- ]time)\b/i, text);
  }
  assert.doesNotMatch(hero, /⚡/, 'no speed iconography in the hero');
  assert.match(hero, /provisional/i);
  assert.match(hero, /unverified/i);
});

test('dashboard-4: when no source is healthy the partial notice does not say other sources are current', async () => {
  const clock = makeClock();
  const server = makeServer(clock);
  for (const s of server.statuses) Object.assign(s, { ok: false, stale: true, error: 'timeout' });
  const app = await loadApp({ clock, server });
  assert.equal(app.text('#status-label'), 'Partial');
  const notice = app.text('#notice');
  assert.match(notice, /^No source responded at the last check: SSC Western Region timed out/);
  assert.match(notice, /Showing saved items from /);
  assert.doesNotMatch(notice, /Other sources are current/);

  server.statuses[0].ok = true;
  server.ingestedAt = iso(clock.now());
  await app.run('refresh({ fresh: true })');
  assert.match(app.text('#notice'), /^Partial results: RRB Mumbai timed out .*Other sources are current\./);
});

test('dashboard-5: the minute tick keeps focus in the source table and updates ages in place', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock });
  const link = app.document.querySelector('#source-rows tr a');
  link.focus();
  const ageBefore = app.document.querySelector('#source-rows tr').textContent;
  clock.advance(MINUTE);
  await flush();
  assert.equal(app.document.activeElement, link, 'the 60 s tick must not rebuild the rows');
  assert.notEqual(app.document.querySelector('#source-rows tr').textContent, ageBefore, 'relative age is updated in place');

  // Changed status data rebuilds the rows but restores focus to the same source.
  app.server.statuses[0].itemCount = 11;
  await app.run('refresh({ silent: true })');
  await flush();
  const rebuilt = app.document.querySelector('#source-rows tr a');
  assert.notEqual(rebuilt, link);
  assert.equal(app.document.activeElement, rebuilt);
});

test('dashboard-6: a filtered count says it covers loaded updates and keeps the unloaded hint', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 250 }) });
  await app.click('.filter[data-category="ssc"]');
  assert.match(app.text('#result-count'), /^Showing 12 of 25 matching loaded updates \(150 older not loaded yet\)$/);
  app.$('#official-only').checked = true;
  await app.$('#official-only').dispatch('change');
  assert.match(app.text('#result-count'), /^Showing \d+ of \d+ matching loaded updates \(150 older not loaded yet\)$/);
});

test('dashboard-6: an empty filtered list says only the loaded updates were checked until every page is loaded', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 250 }) });
  await app.click('.filter[data-category="banking"]');
  assert.equal(app.text('#news-list .empty'), 'No loaded updates match these filters. Load more to check older updates.');
  assert.equal(app.$('#load-more').hidden, false);

  await loadMoreTimes(app, 2);
  assert.equal(app.run('state.items.length'), 250);
  assert.equal(app.text('#news-list .empty'), 'No updates match these filters.');
  assert.equal(app.$('#load-more').hidden, true);
});

test('dashboard-6: at the loaded-items cap an empty filtered list does not offer "Load more"', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 1100 }) });
  await app.click('.filter[data-category="banking"]');
  await loadMoreTimes(app, 9);
  assert.equal(app.run('state.items.length'), 1000);
  assert.equal(app.$('#load-more').hidden, true);
  assert.equal(app.text('#news-list .empty'), 'No loaded updates match these filters.');
});

test('dashboard-7: a failed "Load more" reports the error and does not advance paging', async () => {
  const clock = makeClock();
  const app = await loadApp({ clock, server: makeServer(clock, { total: 250 }) });
  await loadMoreTimes(app, 8); // 108 visible, 100 loaded
  assert.equal(app.run('state.visible'), 108);
  app.server.override = (url) => (url.searchParams.has('offset') ? () => Promise.reject(new TypeError('Failed to fetch')) : null);
  await app.click('#load-more');
  await app.click('#load-more');
  assert.equal(app.text('#result-count'), 'Could not load more updates. Try again.');
  assert.equal(app.run('state.visible'), 108);
  assert.equal(app.$('#load-more').disabled, false);

  app.server.override = null;
  await app.click('#load-more');
  assert.equal(app.run('state.visible'), 120);
  assert.equal(app.cards().length, 120);
  assert.equal(app.document.activeElement, app.cards()[108].querySelector('h3 a'));
});

test('dashboard-7: when "Load more" hides itself with no new card, focus moves to the list', async () => {
  const clock = makeClock();
  const server = makeServer(clock, { total: 101 });
  server.items[100].category = 'rrb';
  const app = await loadApp({ clock, server });
  await app.click('.filter[data-category="banking"]');
  app.$('#load-more').focus();
  await app.click('#load-more');
  assert.equal(app.$('#load-more').hidden, true);
  assert.equal(app.document.activeElement, app.$('#updates'));
});

test('dashboard-8: delays are rounded before splitting into hours and minutes', async () => {
  const app = await loadApp();
  const delay = (lag) => app.run(`delayText(${JSON.stringify(lag)})`);
  assert.equal(delay({ precision: 'datetime', sampleSize: 9, p50Minutes: 119.7, p95Minutes: 1439.6 }), 'median 2 hr · p95 1 day (n=9)');
  assert.equal(delay({ precision: 'datetime', sampleSize: 9, p50Minutes: 59.6, p95Minutes: 90.2 }), 'median 1 hr · p95 1 hr 30 min (n=9)');
  assert.equal(delay({ precision: 'datetime', sampleSize: 9, p50Minutes: 4.2, p95Minutes: 2880 }), 'median 4 min · p95 2 days (n=9)');
  assert.equal(delay({ precision: 'date', sampleSize: 6, p50Days: 0, p95Days: 1 }), 'median same day · p95 1 day (n=6)');
});

test('dashboard-9: the live-mode lag caveat from /api/v1/sources is shown next to the delay column', async () => {
  const clock = makeClock();
  const server = makeServer(clock);
  server.lagNote = 'Live mode keeps first-seen times in one data centre, so these figures are indicative.';
  const app = await loadApp({ clock, server });
  const note = app.$('#lag-note');
  assert.ok(note, '#lag-note exists');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /these figures are indicative\.$/);

  server.lagNote = null;
  server.ingestedAt = iso(clock.now());
  await app.run('refresh({ fresh: true })');
  assert.equal(note.hidden, true);
});

test('dashboard-10: decorative motion is finite and stops when reduced motion is turned on', async () => {
  const tweens = [];
  const sets = [];
  const gsap = {
    to: (targets, vars) => { const tween = { targets, vars, killed: false, kill() { this.killed = true; } }; tweens.push(tween); return tween; },
    from: () => ({ kill() {} }),
    set: (targets, vars) => sets.push({ targets, vars }),
  };
  const app = await loadApp({ gsap });
  assert.ok(tweens.length >= 1);
  for (const { targets, vars } of tweens) {
    assert.notEqual(vars.repeat, -1, 'no endless repeat');
    // GSAP repeats a staggered tween as a whole group: (duration + stagger * (n - 1)) * (repeat + 1).
    const count = app.document.querySelectorAll(targets).length;
    assert.ok(count > 0, `${targets} matches the hero markup`);
    const total = (vars.duration + (vars.stagger || 0) * (count - 1)) * ((vars.repeat || 0) + 1);
    assert.ok(total <= 5, `ends within 5 s (${targets}: ${total} s)`);
  }
  app.media.set(true);
  assert.ok(tweens.every((tween) => tween.killed));
  assert.ok(sets.some(({ vars }) => /transform/.test(vars.clearProps)));
});

test('dashboard-10: no decorative motion when reduced motion is already on', async () => {
  const tweens = [];
  const gsap = { to: (t, vars) => { tweens.push(vars); return { kill() {} }; }, from: () => ({}), set: () => {} };
  await loadApp({ gsap, reduced: true });
  assert.equal(tweens.length, 0);
});

test('dashboard-11: error states are told apart by the API error code and the kind of failure', async () => {
  const cases = [
    [() => response(503, { error: 'storage_unavailable' }), /^Saved results are temporarily unavailable/],
    [() => response(503, { error: 'upstream_unavailable', sources: [] }), /^Sources are unavailable: none responded/],
    [() => response(500, { error: 'internal_error' }), /^The ExamPulse service returned an error/],
    [() => response(503, null, { json: false }), /^The ExamPulse service returned an error/],
    [() => response(200, null, { json: false }), /^The ExamPulse service returned an error/],
    [() => Promise.reject(new TypeError('Failed to fetch')), /^The ExamPulse service could not be reached\. Check your connection/],
  ];
  for (const [reply, expected] of cases) {
    const clock = makeClock();
    const server = makeServer(clock);
    server.override = (url) => (url.pathname === '/api/v1/news' ? reply : null);
    const app = await loadApp({ clock, server });
    assert.equal(app.text('#status-label'), 'Unavailable');
    assert.match(app.text('#notice'), expected);
  }
});

test('dashboard-13: without JavaScript the page offers the RSS feed and JSON API instead of an endless loading state', () => {
  const list = /<div id="news-list"[^>]*>([\s\S]*?)<\/div>\s*<div class="list-footer"/.exec(INDEX_HTML)[1];
  const noscript = /<noscript>([\s\S]*?)<\/noscript>/.exec(list)?.[1] ?? '';
  assert.match(noscript, /href="\/rss\.xml"/);
  assert.match(noscript, /href="\/api\/v1\/news"/);
  assert.match(list, /class="[^"]*\bload-fallback\b[^"]*"[^>]*>[\s\S]*href="\/rss\.xml"/, 'fallback links if app.js never runs');
  const notice = /<div id="notice"[^>]*>([^<]*)<\/div>/.exec(INDEX_HTML)[1];
  assert.doesNotMatch(notice, /loading/i);
  const css = readPublic('style.css');
  assert.match(css, /@media \(scripting: none\)\s*{\s*\.js-only\s*{\s*display: none/);
  assert.match(css, /\.load-fallback\s*{[^}]*animation:[^}]*8s/);
  assert.match(INDEX_HTML, /<p class="loading js-only">/);
});

test('dashboard-13: if app.js never runs, the header, stats and source table stop claiming work after 8 s', async () => {
  const doc = new FakeDocument(INDEX_HTML);
  const inProgress = /checking|contacting|loading|…/i;
  for (const selector of ['#status-label', '#header-updated', '#last-update', '#source-rows td']) {
    const swap = doc.querySelector(`${selector} .load-swap`);
    assert.ok(swap, `${selector} has a delayed fallback`);
    assert.equal(swap.children.length, 2);
    const [pending, late] = swap.children;
    assert.ok(pending.classList.contains('load-pending'), selector);
    assert.ok(late.classList.contains('load-late'), selector);
    assert.match(pending.textContent, inProgress, `${selector} starts with the in-progress text`);
    assert.doesNotMatch(late.textContent, inProgress, `${selector} fallback: ${late.textContent}`);
  }
  assert.ok(doc.querySelector('#source-rows .load-late a[href="/api/v1/sources"]'), 'the table fallback links to the sources API');

  const css = readPublic('style.css');
  assert.match(css, /\.load-swap\s*{[^}]*display:\s*inline-grid/);
  assert.match(css, /\.load-swap > \*\s*{[^}]*grid-area:\s*1 \/ 1/, 'both texts share one cell');
  assert.match(css, /\.load-swap > \.load-pending\s*{[^}]*animation:\s*hide-pending 0s 8s both/);
  assert.match(css, /\.load-swap > \.load-late\s*{[^}]*animation:\s*reveal-fallback 0s 8s both/);
  assert.match(css, /@keyframes hide-pending\s*{\s*from\s*{\s*visibility:\s*visible;\s*}\s*to\s*{\s*visibility:\s*hidden;\s*}\s*}/);
  const reduced = /@media \(prefers-reduced-motion: reduce\)\s*{([\s\S]*?)\n}/.exec(css)[1];
  assert.match(reduced, /\.load-swap > \.load-late[^{]*{[^}]*reveal-fallback 0s 8s both !important/, 'reduced motion keeps the reveal');
  assert.match(reduced, /\.load-swap > \.load-pending\s*{[^}]*hide-pending 0s 8s both !important/);

  // When app.js runs, it replaces both texts.
  const app = await loadApp();
  for (const selector of ['#status-label', '#header-updated', '#last-update', '#source-rows']) {
    assert.equal(app.document.querySelector(`${selector} .load-swap`), null, selector);
  }
  assert.equal(app.text('#status-label'), 'Live');
});

test('dashboard-14: the stale banner (a live region) does not change text as time passes', async () => {
  const clock = makeClock();
  const server = makeServer(clock);
  server.lastSuccessfulIngestAt = iso(clock.now() - 25 * MINUTE);
  const app = await loadApp({ clock, server });
  assert.equal(app.text('#status-label'), 'Stale');
  const first = app.text('#notice');
  assert.doesNotMatch(first, /ago/);
  clock.advance(5 * MINUTE + 1000);
  await flush();
  assert.equal(app.text('#notice'), first);
});

test('dashboard-12: the hero keeps clipping the decorative orbit on phones', () => {
  assert.match(readPublic('style.css'), /\.hero\s*{[^}]*overflow:\s*(hidden|clip)/);
});

test('security-7: script-src allows only the pinned GSAP file, which index.html loads with SRI', () => {
  const csp = /Content-Security-Policy:\s*(.*)/.exec(readPublic('_headers'))[1];
  const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src')).split(/\s+/).slice(1);
  const gsapUrl = 'https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js';
  assert.deepEqual(scriptSrc, ["'self'", gsapUrl]);
  const tag = /<script[^>]*gsap[^>]*>/.exec(INDEX_HTML)[0];
  assert.match(tag, new RegExp(`src="${gsapUrl.replace(/[.\/]/g, '\\$&')}"`));
  assert.match(tag, /integrity="sha512-[A-Za-z0-9+/=]+"/);
  assert.match(tag, /crossorigin="anonymous"/);
});
