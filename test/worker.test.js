import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createApp } from '../src/index.js';
import { toRss, toJsonFeed } from '../src/feed.js';
import { sources as registry, validateRegistry, activeSources } from '../src/sources.js';

const T0 = Date.parse('2026-12-12T08:00:00.000Z');
const MINUTE = 60_000;
const silent = () => {};
let originCounter = 0;
// Each test uses its own host so the per-isolate snapshot memory never leaks between tests.
const freshHost = () => `worker-test-${++originCounter}.example`;
const freshOrigin = () => `https://${freshHost()}`;
const SUPABASE_URL = 'https://proj-ref.supabase.co';
const READ_ENV = { DATA_BACKEND: 'supabase', SUPABASE_URL, SUPABASE_READ_KEY: 'sb_publishable_READKEY123' };
const WRITE_ENV = { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_WRITEKEY456' };

function clock(start = T0) {
  let current = start;
  return { now: () => new Date(current), advance: (ms) => { current += ms; } };
}

function fakeSource(id, overrides = {}) {
  return {
    id,
    name: `Source ${id}`,
    category: 'ssc',
    type: 'official',
    format: 'json',
    url: `https://${id}.example/notices`,
    officialSite: `https://${id}.example`,
    verified: false,
    pollMinutes: 5,
    parse: (body) => JSON.parse(body),
    ...overrides,
  };
}

function fakeFetch(routes, calls = []) {
  return async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, init });
    const handler = routes[new URL(url).hostname];
    if (!handler) throw new TypeError('fetch failed');
    return handler(url, init);
  };
}

const ok = (items) => () => new Response(JSON.stringify(items), { status: 200, headers: { 'content-type': 'application/json' } });
const failWith = (status) => () => new Response('upstream error', { status });

function waitUntilCollector() {
  const pending = [];
  return { waitUntil: (promise) => pending.push(promise), flush: () => Promise.all(pending.splice(0)) };
}

const ITEMS_A = [
  { title: 'Admit card <PwBD> & scribe notice', url: 'https://a.example/n/1.pdf', publishedAt: '2026-12-11T10:00:00.000Z', publishedPrecision: 'datetime', exam: 'CGL 2026' },
  { title: 'Older notice', url: 'https://a.example/n/0.pdf', publishedAt: '2026-12-01T18:30:00.000Z', publishedPrecision: 'date' },
  { title: 'Unsafe link', url: 'javascript:alert(1)', publishedAt: null, publishedPrecision: null },
];
const ITEMS_B = [
  { title: 'Railway CEN 06/2026 notification', url: 'https://b.example/cen-06-2026.pdf', publishedAt: '2026-12-11T18:30:00.000Z', publishedPrecision: 'date', exam: 'CEN 06/2026', noticeType: 'Notification' },
  { title: 'Undated railway notice', url: 'https://b.example/undated.pdf', publishedAt: null, publishedPrecision: null },
];
const ITEMS_D = [
  { title: 'Bank PO recruitment news', url: 'https://news.example/article-1', publishedAt: '2026-12-12T06:00:00.000Z', publishedPrecision: 'datetime' },
];

function threeSourceApp({ routes = {}, calls = [], time = clock(), log = silent, ingest } = {}) {
  const sources = [
    fakeSource('a'),
    fakeSource('b', { category: 'rrb' }),
    fakeSource('d', { category: 'banking', type: 'discovery', name: 'Banking (Google News discovery)', url: 'https://d.example/rss', officialSite: 'https://bank.example' }),
  ];
  const app = createApp({
    sources,
    now: time.now,
    log,
    ingest,
    fetchImpl: fakeFetch({ 'a.example': ok(ITEMS_A), 'b.example': ok(ITEMS_B), 'd.example': ok(ITEMS_D), ...routes }, calls),
  });
  return { app, sources, time, calls };
}

// A Supabase project that answers the three read views used by the Worker.
function fakeSupabase() {
  const rows = {
    api_news_items: [{
      id: '0123456789abcdef0123456789abcdef', title: 'CGL 2026 admit card', url: 'https://a.example/n/1.pdf',
      canonical_url: 'https://a.example/n/1.pdf', category: 'ssc', source: 'Source a', source_id: 'a', source_type: 'official',
      official_site: 'https://a.example', verified: false, published_at: '2026-12-11T10:00:00+00:00', published_precision: 'datetime',
      first_seen_at: '2026-12-11T10:04:00+00:00', exam: 'CGL 2026', notice_type: null,
      provenance: [{ sourceId: 'a', sourceType: 'official', url: 'https://a.example/n/1.pdf', firstSeenAt: '2026-12-11T10:04:00+00:00' }],
    }],
    api_source_status: [
      {
        id: 'a', name: 'Source a', category: 'ssc', type: 'official', ok: true, stale: false, error: null, item_count: 3,
        last_attempt_at: '2026-12-12T07:55:00+00:00', last_completed_at: '2026-12-12T07:55:02+00:00', last_success_at: '2026-12-12T07:55:02+00:00', duration_ms: 812,
      },
      {
        id: 'b', name: 'Source b', category: 'rrb', type: 'official', ok: false, stale: true, error: 'http_503', item_count: 2,
        last_attempt_at: '2026-12-12T07:56:00+00:00', last_completed_at: '2026-12-12T07:56:01+00:00', last_success_at: '2026-12-12T06:00:00+00:00', duration_ms: 1500,
      },
    ],
    api_source_lag: [
      { source_id: 'a', precision: 'datetime', sample_size: 12, p50_minutes: 4, p95_minutes: 9.5, p50_days: null, p95_days: null, window_days: 30 },
      { source_id: 'b', precision: 'date', sample_size: 3, p50_minutes: null, p95_minutes: null, p50_days: 1, p95_days: 2, window_days: 30 },
    ],
  };
  return (url) => {
    const view = new URL(url).pathname.replace('/rest/v1/', '');
    const range = view === 'api_news_items' ? { 'content-range': '0-0/57' } : {};
    return new Response(JSON.stringify(rows[view] ?? []), { status: 200, headers: { 'content-type': 'application/json', ...range } });
  };
}

async function getJson(app, path, { origin = freshOrigin(), env = {}, ctx = waitUntilCollector(), headers } = {}) {
  const response = await app.fetch(new Request(`${origin}${path}`, { headers }), env, ctx);
  const text = await response.text();
  return { response, text, body: text ? JSON.parse(text) : null };
}

// Supabase calls per view, for example { api_news_items: 1, api_source_status: 1 }.
function viewCounts(calls) {
  const counts = {};
  for (const call of calls) {
    const { hostname, pathname } = new URL(call.url);
    if (hostname !== 'proj-ref.supabase.co') continue;
    const view = pathname.replace('/rest/v1/', '');
    counts[view] = (counts[view] ?? 0) + 1;
  }
  return counts;
}

// A Cache API stand-in shared by every app while installed as caches.default. Entries never expire.
function fakeCacheApi() {
  const entries = new Map();
  return {
    async match(key) {
      const entry = entries.get(String(key));
      return entry ? new Response(entry.body, { headers: entry.headers }) : undefined;
    },
    async put(key, response) {
      entries.set(String(key), { body: await response.text(), headers: [...response.headers] });
    },
  };
}

async function withCaches(cache, run) {
  globalThis.caches = { default: cache };
  try {
    return await run();
  } finally {
    delete globalThis.caches;
  }
}

// Workers isolates share the Cache API but no module state. Importing src/index.js with
// ?isolate=<name> through this resolve hook gives each name its own module graph, and so its own
// snapshot memory in src/ingest/store.js, inside this one Node process.
const ISOLATE_HOOK = `export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  const query = context.parentURL?.match(/\\?isolate=[\\w-]+$/)?.[0];
  return query && result.url.startsWith('file:') && !result.url.includes('?') ? { ...result, url: result.url + query } : result;
}`;
let isolateHookRegistered = false;
async function isolatedCreateApp(name) {
  if (!isolateHookRegistered) {
    register(`data:text/javascript,${encodeURIComponent(ISOLATE_HOOK)}`);
    isolateHookRegistered = true;
  }
  return (await import(new URL(`../src/index.js?isolate=${name}`, import.meta.url).href)).createApp;
}

test('the real source registry is valid and covers every category', () => {
  assert.deepEqual(validateRegistry(), []);
  for (const category of ['ssc', 'rrb', 'banking', 'other']) {
    assert.ok(registry.some((source) => source.category === category), `no source for ${category}`);
  }
  assert.ok(registry.some((source) => source.type === 'official'), 'at least one official source');
});

test('DISCOVERY_FEEDS=off keeps only official sources; disabled sources are never active', () => {
  const official = activeSources({ DISCOVERY_FEEDS: 'off' });
  const enabled = registry.filter((source) => !source.disabled);
  assert.ok(official.length > 0);
  assert.ok(official.every((source) => source.type === 'official' && !source.disabled));
  assert.equal(activeSources({}).length, enabled.length);
  assert.equal(activeSources({ DISCOVERY_FEEDS: 'on' }).length, enabled.length);
  assert.ok(registry.some((source) => source.disabled), 'the blocked UPSC source stays in the registry, disabled');
  for (const category of ['ssc', 'rrb', 'banking', 'other']) {
    assert.ok(official.some((source) => source.category === category), `official coverage for ${category}`);
  }
});

test('rejects malformed query parameters before fetching anything', async () => {
  const { app, calls } = threeSourceApp();
  for (const query of ['limit=999', 'limit=0', 'limit=1.5', 'offset=-1', 'offset=1001', 'category=jobs', 'sourceType=blog']) {
    const { response, body } = await getJson(app, `/api/v1/news?${query}`);
    assert.equal(response.status, 400, query);
    assert.match(body.error, /^invalid_/);
  }
  assert.equal(calls.length, 0);
});

test('serves the v1 news contract with the additive fields', async () => {
  const { app } = threeSourceApp();
  const { response, body } = await getJson(app, '/api/v1/news?limit=100');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  assert.ok(response.headers.get('etag'));

  const item = body.data.find((entry) => entry.url === 'https://a.example/n/1.pdf');
  assert.ok(item);
  assert.match(item.id, /^[0-9a-f]{32}$/);
  assert.equal(item.title, 'Admit card <PwBD> & scribe notice');
  assert.equal(item.canonicalUrl, 'https://a.example/n/1.pdf');
  assert.equal(item.category, 'ssc');
  assert.equal(item.source, 'Source a');
  assert.equal(item.sourceId, 'a');
  assert.equal(item.sourceType, 'official');
  assert.equal(item.officialSite, 'https://a.example');
  assert.equal(item.verified, false);
  assert.equal(item.publishedAt, '2026-12-11T10:00:00.000Z');
  assert.equal(item.publishedPrecision, 'datetime');
  assert.equal(item.firstSeenAt, null, 'first observation of a source is the baseline');
  assert.equal(item.exam, 'CGL 2026');
  assert.deepEqual(item.provenance.map((entry) => entry.sourceId), ['a']);
  assert.ok(!body.data.some((entry) => entry.url.startsWith('javascript:')), 'unsafe URLs are dropped');

  const { meta } = body;
  assert.equal(meta.total, body.data.length);
  assert.equal(meta.limit, 100);
  assert.equal(meta.offset, 0);
  assert.deepEqual(meta.categories, ['ssc', 'rrb', 'banking', 'other']);
  assert.equal(meta.provisional, true);
  assert.equal(meta.ingestedAt, new Date(T0).toISOString());
  assert.equal(meta.lastSuccessfulIngestAt, new Date(T0).toISOString());
  assert.equal(meta.servedAt, new Date(T0).toISOString());
  assert.equal(meta.stale, false);
  assert.equal(meta.staleAfterSeconds, 1200, 'twice the default CACHE_TTL_SECONDS');
  assert.equal(meta.partial, false);
  assert.equal(meta.staleSourceCount, 0);
  assert.equal(meta.backend, 'live');
  assert.deepEqual(meta.sourceStatus.map((entry) => entry.id), ['a', 'b', 'd']);
  for (const entry of meta.sourceStatus) {
    assert.equal(entry.ok, true);
    assert.equal(entry.stale, false);
    assert.equal(entry.error, null);
    for (const field of ['name', 'category', 'type', 'itemCount', 'lastAttemptAt', 'lastSuccessAt', 'durationMs']) assert.ok(field in entry, field);
  }
  assert.equal(body.data.find((entry) => entry.sourceId === 'd').sourceType, 'discovery');
});

test('filters by category and source type, paginates, and sorts newest first', async () => {
  const { app } = threeSourceApp();
  const origin = freshOrigin();
  const all = (await getJson(app, '/api/v1/news?limit=100', { origin })).body;
  const order = all.data.map((entry) => entry.title);
  assert.deepEqual(order, [
    'Bank PO recruitment news',
    'Railway CEN 06/2026 notification',
    'Admit card <PwBD> & scribe notice',
    'Older notice',
    'Undated railway notice',
  ]);

  const rrb = (await getJson(app, '/api/v1/news?category=rrb', { origin })).body;
  assert.equal(rrb.meta.total, 2);
  assert.ok(rrb.data.every((entry) => entry.category === 'rrb'));

  const official = (await getJson(app, '/api/v1/news?sourceType=official&limit=100', { origin })).body;
  assert.equal(official.meta.total, 4);
  assert.ok(official.data.every((entry) => entry.sourceType === 'official'));

  const page = (await getJson(app, '/api/v1/news?limit=2&offset=1', { origin })).body;
  assert.deepEqual(page.data.map((entry) => entry.title), order.slice(1, 3));
  assert.equal(page.meta.total, 5);
});

test('a failing source does not hide healthy sources', async () => {
  const { app } = threeSourceApp({ routes: { 'b.example': failWith(503) } });
  const { response, body } = await getJson(app, '/api/v1/news?limit=100');
  assert.equal(response.status, 200);
  assert.ok(body.data.some((entry) => entry.sourceId === 'a'));
  assert.ok(!body.data.some((entry) => entry.sourceId === 'b'));
  const failed = body.meta.sourceStatus.find((entry) => entry.id === 'b');
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'http_503');
  assert.equal(body.meta.partial, true);
  assert.equal(body.meta.staleSourceCount, 1);
});

test('returns 503 with per-source status when every source fails and nothing is cached', async () => {
  const down = () => { throw new TypeError('fetch failed'); };
  const { app } = threeSourceApp({ routes: { 'a.example': down, 'b.example': failWith(500), 'd.example': down } });
  const { response, body } = await getJson(app, '/api/v1/news');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(body.error, 'upstream_unavailable');
  assert.deepEqual(body.sources.map((entry) => entry.id), ['a', 'b', 'd']);
  assert.ok(body.sources.every((entry) => entry.ok === false && entry.error));
});

test('serves the last snapshot while refreshing, then labels stale and failing sources', async () => {
  const time = clock();
  let healthy = true;
  const flaky = (items) => () => (healthy ? ok(items)() : failWith(502)());
  const { app } = threeSourceApp({ time, routes: { 'a.example': flaky(ITEMS_A), 'b.example': flaky(ITEMS_B), 'd.example': flaky(ITEMS_D) } });
  const origin = freshOrigin();
  const env = { CACHE_TTL_SECONDS: '600' };

  const first = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  assert.equal(first.body.meta.stale, false);

  healthy = false;
  time.advance(601_000);
  const ctx = waitUntilCollector();
  const during = await getJson(app, '/api/v1/news?limit=100', { origin, env, ctx });
  assert.equal(during.response.status, 200);
  assert.equal(during.body.meta.ingestedAt, new Date(T0).toISOString(), 'previous snapshot served immediately');
  await ctx.flush();

  const after = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  assert.equal(after.response.status, 200);
  assert.equal(after.body.data.length, first.body.data.length, 'failed sources keep their last items');
  assert.equal(after.body.meta.lastSuccessfulIngestAt, new Date(T0).toISOString());
  assert.equal(after.body.meta.partial, true);
  assert.equal(after.body.meta.stale, false, 'not yet older than twice the TTL');
  for (const entry of after.body.meta.sourceStatus) {
    assert.equal(entry.ok, false);
    assert.equal(entry.stale, true);
    assert.equal(entry.error, 'http_502');
    assert.equal(entry.lastSuccessAt, new Date(T0).toISOString());
  }

  time.advance(700_000);
  const laterCtx = waitUntilCollector();
  const later = await getJson(app, '/api/v1/news?limit=100', { origin, env, ctx: laterCtx });
  assert.equal(later.response.status, 200);
  assert.equal(later.body.meta.stale, true, 'last success is older than twice the TTL');
  await laterCtx.flush();
});

test('an old snapshot is served at once; a refresh that finds nothing usable keeps old items, labelled stale', async () => {
  const time = clock();
  let healthy = true;
  const flaky = (items) => () => (healthy ? ok(items)() : failWith(500)());
  const { app } = threeSourceApp({
    time, ingest: { retryDelayMs: 1 }, routes: { 'a.example': flaky(ITEMS_A), 'b.example': flaky(ITEMS_B), 'd.example': flaky(ITEMS_D) },
  });
  const origin = freshOrigin();
  const env = { CACHE_TTL_SECONDS: '600', STALE_SOURCE_MAX_HOURS: '1' };

  const first = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  healthy = false;
  time.advance(2 * 60 * MINUTE);
  const ctx = waitUntilCollector();
  const during = await getJson(app, '/api/v1/news?limit=100', { origin, env, ctx });
  assert.equal(during.response.status, 200);
  assert.equal(during.body.meta.ingestedAt, new Date(T0).toISOString(), 'even a 2-hour-old snapshot is served without waiting for upstream');
  assert.equal(during.body.meta.stale, true);
  await ctx.flush();

  const { response, body } = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  assert.equal(response.status, 200);
  assert.equal(body.meta.stale, true);
  assert.equal(body.meta.partial, true);
  assert.equal(body.meta.ingestedAt, new Date(T0 + 2 * 60 * MINUTE).toISOString(), 'the failed attempt is reported, not the old snapshot');
  assert.equal(body.meta.lastSuccessfulIngestAt, new Date(T0).toISOString());
  assert.deepEqual(body.data.map((item) => item.id), first.body.data.map((item) => item.id), 'old items are kept');
  for (const entry of body.meta.sourceStatus) {
    assert.equal(entry.ok, false, entry.id);
    assert.equal(entry.stale, true, entry.id);
    assert.equal(entry.error, 'http_500', entry.id);
    assert.equal(entry.lastSuccessAt, new Date(T0).toISOString(), entry.id);
    const shown = body.data.filter((item) => item.provenance.some((p) => p.sourceId === entry.id)).length;
    assert.ok(shown > 0, entry.id);
    assert.equal(entry.itemCount, shown, `${entry.id} counts the items still shown`);
  }
});

test('RSS escapes text, skips unsafe links, and uses the stable id as guid', async () => {
  const { app } = threeSourceApp();
  const origin = freshOrigin();
  const json = (await getJson(app, '/api/v1/news?limit=100', { origin })).body;
  const response = await app.fetch(new Request(`${origin}/rss.xml?limit=100`), {}, waitUntilCollector());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/rss\+xml/);
  const xml = await response.text();
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?><rss version="2.0">/);
  assert.match(xml, /Admit card &lt;PwBD&gt; &amp; scribe notice/);
  assert.ok(!xml.includes('<PwBD>'));
  assert.ok(!xml.includes('javascript:'));
  assert.match(xml, /<lastBuildDate>Sat, 12 Dec 2026 08:00:00 GMT<\/lastBuildDate>/);
  for (const item of json.data) assert.ok(xml.includes(`<guid isPermaLink="false">${item.id}</guid>`));
  assert.match(xml, /Discovery result, unverified/);

  const filtered = await (await app.fetch(new Request(`${origin}/rss.xml?category=rrb`), {}, waitUntilCollector())).text();
  assert.equal((filtered.match(/<item>/g) ?? []).length, 2);
});

test('/feed.json serves JSON Feed 1.1 with the same items, filters and caching as RSS', async () => {
  const { app } = threeSourceApp();
  const origin = freshOrigin();
  const json = (await getJson(app, '/api/v1/news?limit=100', { origin })).body;
  const response = await app.fetch(new Request(`${origin}/feed.json?limit=100`), {}, waitUntilCollector());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/feed\+json/);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const feed = await response.json();
  assert.equal(feed.version, 'https://jsonfeed.org/version/1.1');
  assert.equal(feed.feed_url, `${origin}/feed.json`);
  assert.equal(feed._exam_news.provisional, true);
  const safe = json.data.filter((item) => /^https?:/.test(item.url));
  assert.deepEqual(feed.items.map((item) => item.id), safe.map((item) => item.id));
  assert.ok(feed.items.every((item) => /^https?:/.test(item.url)), 'unsafe links are skipped');
  assert.ok(feed.items.some((item) => item.content_text.endsWith('Discovery result, unverified')));
  const etag = response.headers.get('etag');
  assert.notEqual(etag, (await app.fetch(new Request(`${origin}/rss.xml?limit=100`), {}, waitUntilCollector())).headers.get('etag'));
  assert.equal((await app.fetch(new Request(`${origin}/feed.json?limit=100`, { headers: { 'if-none-match': etag } }), {}, waitUntilCollector())).status, 304);
  const filtered = await (await app.fetch(new Request(`${origin}/feed.json?category=rrb`), {}, waitUntilCollector())).json();
  assert.equal(filtered.items.length, 2);
  assert.equal((await app.fetch(new Request(`${origin}/feed.json?limit=0`), {}, waitUntilCollector())).status, 400);
});

test('toJsonFeed drops invalid characters and non-http links', () => {
  const feed = toJsonFeed([
    { id: 'a', title: 'A\u0000B', url: 'https://x.example/a', category: 'ssc', source: 'S', sourceType: 'official', publishedAt: '2026-12-12T08:00:00.000Z', officialSite: 'javascript:alert(1)' },
    { id: 'b', title: 'bad', url: 'javascript:alert(1)', category: 'ssc', source: 'S', sourceType: 'official' },
  ], { origin: 'https://o.example' });
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].title, 'AB');
  assert.equal(feed.items[0].date_published, '2026-12-12T08:00:00.000Z');
  assert.equal(feed.items[0].external_url, undefined);
});

test('toRss strips characters that are invalid in XML and skips non-http links', () => {
  const item = (id, title, url) => ({ id, title, url, category: 'ssc', source: 'Source a', sourceType: 'official', publishedAt: null });
  const xml = toRss([
    item('a1', 'A\u0008B￾ ]]> <x>\u0001', 'https://a.example/n/1'),
    item('j1', 'Script link', 'javascript:alert(1)'),
    item('d1', 'Data link', 'data:text/html,x'),
  ], { origin: 'https://exams.example', ingestedAt: new Date(T0).toISOString() });
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/.test(xml), 'no character that makes the feed invalid XML');
  assert.ok(xml.includes('<title>AB ]]&gt; &lt;x&gt;</title>'));
  assert.equal((xml.match(/<item>/g) ?? []).length, 1);
  assert.ok(!xml.includes('javascript:'));
  assert.ok(!xml.includes('data:'));
});

test('ETags change with freshness and differ between JSON and RSS', async () => {
  const time = clock();
  const { app } = threeSourceApp({ time });
  const origin = freshOrigin();
  const env = { CACHE_TTL_SECONDS: '600' };
  const send = (path, etag, ctx = waitUntilCollector()) => app.fetch(
    new Request(`${origin}${path}`, { headers: etag ? { 'if-none-match': etag } : {} }), env, ctx,
  );

  const first = await send('/api/v1/news');
  const e1 = first.headers.get('etag');
  assert.match(e1, /^W\/".+"$/);
  const second = await send('/api/v1/news', e1);
  assert.equal(second.status, 304);
  assert.equal(await second.text(), '');
  assert.equal(second.headers.get('access-control-allow-origin'), '*');
  assert.equal((await send('/api/v1/news?limit=5', e1)).status, 200, 'different query, different ETag');

  // Past twice the TTL the same snapshot is served, now labelled stale, so the old ETag must not match.
  time.advance(1_201_000);
  const ctx = waitUntilCollector();
  const stale = await send('/api/v1/news', e1, ctx);
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).meta.stale, true);
  const e2 = stale.headers.get('etag');
  assert.notEqual(e2, e1);
  await ctx.flush();

  // The background refresh produced a new snapshot, so the stale ETag no longer matches either.
  const refreshed = await send('/api/v1/news', e2);
  assert.equal(refreshed.status, 200);
  const body = await refreshed.json();
  assert.equal(body.meta.ingestedAt, new Date(T0 + 1_201_000).toISOString());
  assert.equal(body.meta.stale, false);
  const e3 = refreshed.headers.get('etag');
  assert.notEqual(e3, e2);
  assert.notEqual(e3, e1, 'same stale flag as e1, but a newer ingest');
  assert.equal((await send('/api/v1/news', e3)).status, 304);

  const rss = await send('/rss.xml');
  const rssEtag = rss.headers.get('etag');
  assert.match(rssEtag, /^W\/".+"$/);
  assert.notEqual(rssEtag, e3);
  assert.equal((await send('/rss.xml', rssEtag)).status, 304);
  assert.equal((await send('/api/v1/news', rssEtag)).status, 200, 'an RSS ETag never validates JSON');

  // An ordinary refresh within twice the TTL keeps meta.stale false, so only the new ingestedAt
  // can invalidate the ETag a client already holds.
  time.advance(601_000);
  const dueCtx = waitUntilCollector();
  assert.equal((await send('/api/v1/news', e3, dueCtx)).status, 304, 'the same snapshot is served while it refreshes');
  await dueCtx.flush();
  const next = await send('/api/v1/news', e3);
  assert.equal(next.status, 200, 'a new ingest changes the ETag even when stale is unchanged');
  const nextBody = await next.json();
  assert.equal(nextBody.meta.ingestedAt, new Date(T0 + 1_802_000).toISOString());
  assert.equal(nextBody.meta.stale, false);
  assert.notEqual(next.headers.get('etag'), e3);
});

test('/api/v1/sources returns registry metadata, status, and delay without internals', async () => {
  const { app } = threeSourceApp();
  const { response, text, body } = await getJson(app, '/api/v1/sources');
  assert.equal(response.status, 200);
  assert.ok(!text.includes('parse'), 'parser functions are not serialised');
  assert.deepEqual(body.sources.map((entry) => entry.id), ['a', 'b', 'd']);
  for (const entry of body.sources) {
    for (const field of ['name', 'category', 'type', 'format', 'feedUrl', 'officialSite', 'pollMinutes']) assert.ok(field in entry, field);
    assert.equal(entry.verified, false);
    assert.equal(entry.status.ok, true);
    assert.equal(typeof entry.lag.sampleSize, 'number');
    assert.equal(entry.lag.windowDays, 30);
  }
  assert.equal(body.meta.backend, 'live');
  assert.ok(body.meta.lagBasis);
});

test('health, method, unknown routes, errors, and CORS on every response', async () => {
  const logs = [];
  const { app } = threeSourceApp({ log: (entry) => logs.push(entry) });
  const origin = freshOrigin();
  const cors = (response) => response.headers.get('access-control-allow-origin');
  const health = await getJson(app, '/health', { origin });
  assert.deepEqual(health.body, { status: 'ok', service: 'exam-news-feed', backend: 'live', configuredBackend: 'live' });
  assert.equal(health.response.headers.get('cache-control'), 'no-store');
  assert.equal(cors(health.response), '*');

  const post = await app.fetch(new Request(`${origin}/api/v1/news`, { method: 'POST' }), {}, {});
  assert.equal(post.status, 405);
  assert.match(post.headers.get('allow'), /GET/);
  assert.equal((await post.json()).error, 'method_not_allowed');
  assert.equal(cors(post), '*');

  const missing = await getJson(app, '/api/v1/nothing', { origin });
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error, 'not_found');
  assert.equal(cors(missing.response), '*');

  // A configuration read that throws stands in for any unexpected exception.
  const exploding = { get CACHE_TTL_SECONDS() { throw new Error('boom'); } };
  const failed = await app.fetch(new Request(`${origin}/api/v1/news`), exploding, waitUntilCollector());
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'internal_error' });
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal(cors(failed), '*');
  assert.ok(logs.some((entry) => entry.event === 'request_failed'));

  const preflight = await app.fetch(new Request(`${origin}/api/v1/news`, { method: 'OPTIONS' }), {}, {});
  assert.equal(preflight.status, 204);
  assert.equal(cors(preflight), '*');

  const head = await app.fetch(new Request(`${origin}/api/v1/news`, { method: 'HEAD' }), {}, waitUntilCollector());
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('never exposes Supabase keys in responses or logs', async () => {
  const logs = [];
  const sources = [fakeSource('a')];
  const secrets = { SUPABASE_URL: 'https://proj-ref.supabase.co', SUPABASE_READ_KEY: 'sb_publishable_READKEY123', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_WRITEKEY456' };
  const app = createApp({
    sources,
    now: clock().now,
    log: (entry) => logs.push(JSON.stringify(entry)),
    fetchImpl: fakeFetch({ 'a.example': ok(ITEMS_A), 'proj-ref.supabase.co': failWith(500) }),
  });
  const origin = freshOrigin();
  const env = { ...secrets, DATA_BACKEND: 'supabase' };
  const bodies = [];
  for (const path of ['/api/v1/news', '/rss.xml', '/api/v1/sources', '/health']) {
    const response = await app.fetch(new Request(`${origin}${path}`), env, waitUntilCollector());
    bodies.push(await response.text());
  }
  await app.scheduled({ scheduledTime: T0, cron: '*/5 * * * *' }, env, waitUntilCollector());
  const everything = [...bodies, ...logs].join('\n');
  for (const value of [secrets.SUPABASE_READ_KEY, secrets.SUPABASE_SERVICE_ROLE_KEY]) assert.ok(!everything.includes(value), 'key leaked');
});

test('falls back to live data when Supabase reads fail, unless LIVE_FALLBACK is false', async () => {
  const sources = [fakeSource('a')];
  const supabaseCalls = [];
  const app = createApp({
    sources,
    now: clock().now,
    log: silent,
    fetchImpl: fakeFetch({
      'a.example': ok(ITEMS_A),
      'proj-ref.supabase.co': (url) => { supabaseCalls.push(url); return failWith(500)(); },
    }),
  });
  const env = { DATA_BACKEND: 'supabase', SUPABASE_URL, SUPABASE_READ_KEY: 'sb_publishable_x' };
  const origin = freshOrigin();
  const fallback = await getJson(app, '/api/v1/news', { origin, env });
  assert.equal(fallback.response.status, 200);
  assert.equal(fallback.body.meta.backend, 'live');
  const before = supabaseCalls.length;
  await getJson(app, '/api/v1/news', { origin, env });
  assert.ok(supabaseCalls.length > before, 'a failed read is not cached');

  const strictEnv = { ...env, LIVE_FALLBACK: 'false' };
  for (const path of ['/api/v1/news', '/rss.xml', '/api/v1/sources']) {
    const strict = await getJson(app, path, { env: strictEnv });
    assert.equal(strict.response.status, 503, path);
    assert.deepEqual(strict.body, { error: 'storage_unavailable' }, path);
    assert.equal(strict.response.headers.get('retry-after'), '60', path);
    assert.equal(strict.response.headers.get('cache-control'), 'no-store', path);
    assert.equal(strict.response.headers.get('access-control-allow-origin'), '*', path);
  }
});

test('DATA_BACKEND=supabase with incomplete read config is a read failure, not a silent switch to live', async () => {
  const calls = [];
  const logs = [];
  const app = createApp({
    sources: [fakeSource('a')],
    now: clock().now,
    log: (entry) => logs.push(entry),
    fetchImpl: fakeFetch({ 'a.example': ok(ITEMS_A) }, calls),
  });
  const incomplete = [
    { DATA_BACKEND: 'supabase', SUPABASE_URL },
    { DATA_BACKEND: 'supabase', SUPABASE_URL: 'http://proj-ref.supabase.co', SUPABASE_READ_KEY: 'sb_publishable_SECRETISH' },
  ];
  for (const config of incomplete) {
    const env = { ...config, LIVE_FALLBACK: 'false' };
    for (const path of ['/api/v1/news', '/rss.xml', '/api/v1/sources']) {
      const { response, body } = await getJson(app, path, { env });
      assert.equal(response.status, 503, path);
      assert.deepEqual(body, { error: 'storage_unavailable' }, path);
      assert.equal(response.headers.get('retry-after'), '60', path);
    }
    const health = await getJson(app, '/health', { env });
    assert.deepEqual(health.body, { status: 'ok', service: 'exam-news-feed', backend: 'live', configuredBackend: 'supabase' });
  }
  assert.equal(calls.length, 0, 'nothing is fetched upstream when LIVE_FALLBACK is false');
  assert.ok(logs.some((entry) => entry.event === 'supabase_read_not_configured'));
  assert.ok(!JSON.stringify(logs).includes('SECRETISH'), 'no configuration value is logged');

  const fallback = await getJson(app, '/api/v1/news', { env: incomplete[0] });
  assert.equal(fallback.response.status, 200, 'with the default LIVE_FALLBACK the live snapshot is served');
  assert.equal(fallback.body.meta.backend, 'live');

  const complete = await getJson(app, '/health', { env: READ_ENV });
  assert.equal(complete.body.backend, 'supabase');
});

test('reads from Supabase map status, lag and the database total without fetching upstream', async () => {
  const calls = [];
  const { app } = threeSourceApp({ calls, routes: { 'proj-ref.supabase.co': fakeSupabase() } });
  const origin = freshOrigin();

  const news = await getJson(app, '/api/v1/news?limit=1', { origin, env: READ_ENV });
  assert.equal(news.response.status, 200);
  const { meta } = news.body;
  assert.equal(meta.backend, 'supabase');
  assert.equal(meta.total, 57, 'total comes from the content-range count');
  assert.equal(meta.ingestedAt, '2026-12-12T07:56:01.000Z');
  assert.equal(meta.lastSuccessfulIngestAt, '2026-12-12T07:55:02.000Z');
  assert.equal(meta.stale, false);
  assert.equal(meta.staleAfterSeconds, 1200);
  assert.equal(meta.partial, true);
  assert.equal(meta.staleSourceCount, 2);
  assert.match(news.response.headers.get('etag'), /supabase/);
  const itemsCall = calls.find((call) => new URL(call.url).pathname === '/rest/v1/api_news_items');
  assert.equal(new URL(itemsCall.url).searchParams.get('last_seen_at'), 'gte.2026-12-09T08:00:00.000Z',
    'the cutoff is the Worker clock minus the default 72 hours, not the wall clock');
  assert.equal(news.body.data.length, 1);
  assert.equal(news.body.data[0].canonicalUrl, 'https://a.example/n/1.pdf');
  assert.equal(news.body.data[0].firstSeenAt, '2026-12-11T10:04:00.000Z');
  assert.deepEqual(news.body.data[0].provenance.map((entry) => entry.sourceId), ['a']);
  const status = Object.fromEntries(meta.sourceStatus.map((entry) => [entry.id, entry]));
  assert.deepEqual(Object.keys(status), ['a', 'b', 'd']);
  assert.deepEqual(status.a, {
    id: 'a', ok: true, name: 'Source a', category: 'ssc', type: 'official', stale: false, error: null, itemCount: 3,
    lastAttemptAt: '2026-12-12T07:55:00.000Z', lastSuccessAt: '2026-12-12T07:55:02.000Z', durationMs: 812,
  });
  assert.equal(status.b.ok, false);
  assert.equal(status.b.stale, true);
  assert.equal(status.b.error, 'http_503');
  assert.equal(status.b.itemCount, 2);
  assert.equal(status.d.ok, false);
  assert.equal(status.d.error, 'not_attempted', 'a source with no status row');

  const sources = await getJson(app, '/api/v1/sources', { origin, env: READ_ENV });
  assert.equal(sources.response.status, 200);
  assert.equal(sources.body.meta.backend, 'supabase');
  assert.equal(sources.body.meta.lagNote, null);
  const byId = Object.fromEntries(sources.body.sources.map((entry) => [entry.id, entry]));
  assert.equal(byId.a.status.ok, true);
  assert.equal(byId.b.status.error, 'http_503');
  assert.deepEqual(byId.a.lag, { precision: 'datetime', sampleSize: 12, p50Minutes: 4, p95Minutes: 9.5, windowDays: 30 });
  assert.deepEqual(byId.b.lag, { precision: 'date', sampleSize: 3, p50Days: 1, p95Days: 2, windowDays: 30 });
  assert.deepEqual(byId.d.lag, { precision: null, sampleSize: 0, windowDays: 30 });

  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(new URL(call.url).hostname, 'proj-ref.supabase.co', 'no upstream source is fetched');
    assert.equal(new Headers(call.init.headers).get('apikey'), READ_ENV.SUPABASE_READ_KEY);
  }
});

test('Supabase reads honour STALE_SOURCE_MAX_HOURS and the Worker clock', async () => {
  const calls = [];
  const { app } = threeSourceApp({ calls, routes: { 'proj-ref.supabase.co': fakeSupabase() } });
  const origin = freshOrigin();
  const env = { ...READ_ENV, STALE_SOURCE_MAX_HOURS: '1' };

  const news = await getJson(app, '/api/v1/news', { origin, env });
  assert.equal(news.response.status, 200);
  assert.equal(news.body.meta.backend, 'supabase');
  const itemsCall = calls.find((call) => new URL(call.url).pathname === '/rest/v1/api_news_items');
  assert.equal(new URL(itemsCall.url).searchParams.get('last_seen_at'), 'gte.2026-12-12T07:00:00.000Z', 'T0 minus 1 hour');
  // b last succeeded 2 hours before T0, so with a 1-hour limit its items are no longer listed.
  const b = news.body.meta.sourceStatus.find((entry) => entry.id === 'b');
  assert.equal(b.ok, false);
  assert.equal(b.stale, false);
  assert.equal(b.itemCount, 0);

  const sources = await getJson(app, '/api/v1/sources', { origin, env });
  const bSource = sources.body.sources.find((entry) => entry.id === 'b');
  assert.equal(bSource.status.stale, false);
  assert.equal(bSource.status.itemCount, 0);
});

test('meta.staleAfterSeconds is twice CACHE_TTL_SECONDS in both backends', async () => {
  const { app } = threeSourceApp({ routes: { 'proj-ref.supabase.co': fakeSupabase() } });
  const live = await getJson(app, '/api/v1/news', { env: { CACHE_TTL_SECONDS: '300' } });
  assert.equal(live.body.meta.backend, 'live');
  assert.equal(live.body.meta.staleAfterSeconds, 600);
  const supabase = await getJson(app, '/api/v1/news', { env: { ...READ_ENV, CACHE_TTL_SECONDS: '900' } });
  assert.equal(supabase.body.meta.backend, 'supabase');
  assert.equal(supabase.body.meta.staleAfterSeconds, 1800);
  const clamped = await getJson(app, '/api/v1/news', { env: { CACHE_TTL_SECONDS: '5' } });
  assert.equal(clamped.body.meta.staleAfterSeconds, 120, 'the TTL is clamped to at least 60 s');
});

test('Supabase reads are cached per isolate, shared by concurrent requests, and bounded', async () => {
  const time = clock();
  const calls = [];
  const { app } = threeSourceApp({ time, calls, routes: { 'proj-ref.supabase.co': fakeSupabase() } });
  const host = freshHost();
  const read = (path, origin = `https://${host}`) => getJson(app, path, { origin, env: READ_ENV });

  const concurrent = await Promise.all([1, 2, 3].map(() => read('/api/v1/news')));
  assert.ok(concurrent.every(({ response, body }) => response.status === 200 && body.meta.backend === 'supabase'));
  assert.equal(calls.length, 2, 'one items read and one status read for three concurrent requests');
  await read('/api/v1/news', `http://${host}:8443`);
  const rss = await app.fetch(new Request(`https://${host}/rss.xml`), READ_ENV, waitUntilCollector());
  assert.equal(rss.status, 200);
  assert.equal(calls.length, 2, 'scheme and port variants and the RSS route share the cached read');
  await read('/api/v1/sources');
  await read('/api/v1/sources');
  assert.equal(calls.length, 3, 'sources read once: only lag, as the status read is shared');

  time.advance(61_000);
  await read('/api/v1/news');
  assert.equal(calls.length, 5, 'items and status reloaded after the response max-age');

  for (let offset = 1; offset <= 100; offset += 1) await read(`/api/v1/news?offset=${offset}`);
  assert.deepEqual(viewCounts(calls), { api_news_items: 102, api_source_status: 2, api_source_lag: 1 },
    'each new query variant costs one items read');
  await read('/api/v1/news?offset=100');
  assert.equal(calls.length, 105, 'the newest entry is still cached');
  await read('/api/v1/news');
  assert.equal(calls.length, 106, 'the oldest entry was evicted to keep the cache bounded; the status entry was not');
});

test('the status read has its own query-independent entry, in memory and in the Cache API', async () => {
  const time = clock();
  const calls = [];
  const routes = { 'proj-ref.supabase.co': fakeSupabase() };
  const origin = freshOrigin();
  await withCaches(fakeCacheApi(), async () => {
    const { app } = threeSourceApp({ time, calls, routes });
    const ctx = waitUntilCollector();
    await getJson(app, '/api/v1/news', { origin, env: READ_ENV, ctx });
    assert.deepEqual(viewCounts(calls), { api_news_items: 1, api_source_status: 1 });
    const variant = await getJson(app, '/api/v1/news?category=ssc&limit=5', { origin, env: READ_ENV, ctx });
    assert.equal(variant.body.meta.backend, 'supabase');
    assert.equal(variant.body.meta.ingestedAt, '2026-12-12T07:56:01.000Z');
    assert.equal(variant.body.meta.sourceStatus.find((entry) => entry.id === 'b').error, 'http_503');
    assert.deepEqual(viewCounts(calls), { api_news_items: 2, api_source_status: 1 }, 'a new query variant costs one Supabase call');
    await ctx.flush();

    // Another isolate has its own memory but shares the Cache API.
    calls.length = 0;
    const other = threeSourceApp({ time, calls, routes }).app;
    const news = await getJson(other, '/api/v1/news?offset=1', { origin, env: READ_ENV });
    assert.equal(news.body.meta.ingestedAt, '2026-12-12T07:56:01.000Z');
    const sources = await getJson(other, '/api/v1/sources', { origin, env: READ_ENV });
    assert.equal(sources.body.sources.find((entry) => entry.id === 'b').status.error, 'http_503');
    assert.deepEqual(viewCounts(calls), { api_news_items: 1, api_source_lag: 1 }, 'status rows come from the Cache API');
  });
});

test('a failed or unusable status read is not cached and keeps its error code', async () => {
  const logs = [];
  const calls = [];
  const supabase = fakeSupabase();
  const statusAnswers = [
    () => new Response(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }), { status: 401, headers: { 'content-type': 'application/json' } }),
    () => new Response('{"not":"rows"}', { status: 200, headers: { 'content-type': 'application/json' } }),
  ];
  const routes = {
    'proj-ref.supabase.co': (url, init) => (new URL(url).pathname.endsWith('/api_source_status') && statusAnswers.length
      ? statusAnswers.shift()()
      : supabase(url, init)),
  };
  const { app } = threeSourceApp({ calls, routes, log: (entry) => logs.push(entry) });
  const origin = freshOrigin();
  const env = { ...READ_ENV, LIVE_FALLBACK: 'false' };

  assert.equal((await getJson(app, '/api/v1/news', { origin, env })).response.status, 503);
  assert.equal((await getJson(app, '/api/v1/news', { origin, env })).response.status, 503);
  assert.deepEqual(logs.filter((entry) => entry.event === 'supabase_read_failed').map((entry) => entry.error),
    ['supabase_http_401_pgrst301', 'supabase_bad_response']);
  const recovered = await getJson(app, '/api/v1/news', { origin, env });
  assert.equal(recovered.response.status, 200);
  assert.equal(recovered.body.meta.backend, 'supabase');
  assert.deepEqual(viewCounts(calls), { api_news_items: 3, api_source_status: 3 });
});

test('scheme and port variants of a host share one live snapshot; PUBLIC_ORIGIN shares it across hosts', async () => {
  const calls = [];
  const { app } = threeSourceApp({ calls });
  const host = freshHost();
  for (const origin of [`https://${host}`, `http://${host}`, `https://${host}:8443`, `https://${host.toUpperCase()}`]) {
    assert.equal((await getJson(app, '/api/v1/news', { origin })).response.status, 200, origin);
  }
  assert.equal(calls.length, 3, 'one upstream fetch per source');
  const rss = await (await app.fetch(new Request(`http://${host}:8443/rss.xml`), {}, waitUntilCollector())).text();
  assert.ok(rss.includes(`<link>http://${host}:8443/</link>`), 'the RSS channel link still uses the request origin');

  calls.length = 0;
  const env = { PUBLIC_ORIGIN: freshOrigin() };
  for (const origin of [freshOrigin(), freshOrigin()]) {
    assert.equal((await getJson(app, '/api/v1/news', { origin, env })).response.status, 200);
  }
  assert.equal(calls.length, 3, 'two hostnames, one snapshot');
});

test('a cold outage is fetched once for concurrent requests and remembered for a minute', async () => {
  const time = clock();
  const calls = [];
  let healthy = false;
  const flaky = (items) => () => (healthy ? ok(items)() : failWith(503)());
  const app = createApp({
    sources: [fakeSource('a'), fakeSource('b')],
    now: time.now,
    log: silent,
    ingest: { retryDelayMs: 1 },
    fetchImpl: fakeFetch({ 'a.example': flaky(ITEMS_A), 'b.example': flaky(ITEMS_B) }, calls),
  });
  const origin = freshOrigin();

  const cold = await Promise.all([1, 2, 3].map(() => getJson(app, '/api/v1/news', { origin })));
  assert.deepEqual(cold.map(({ response }) => response.status), [503, 503, 503]);
  assert.equal(calls.length, 4, 'one attempt and one retry per source, shared by all three requests');

  time.advance(30_000);
  assert.equal((await getJson(app, '/api/v1/news', { origin })).response.status, 503);
  assert.equal(calls.length, 4, 'the failure is remembered');

  time.advance(31_000);
  assert.equal((await getJson(app, '/api/v1/news', { origin })).response.status, 503);
  assert.equal(calls.length, 8, 'retried after a minute');

  healthy = true;
  time.advance(61_000);
  const recovered = await getJson(app, '/api/v1/news', { origin });
  assert.equal(recovered.response.status, 200, 'the failed attempt was never saved as a snapshot');
  assert.ok(recovered.body.data.length > 0);
});

test('an isolate serves the refresh another isolate saved instead of refreshing again', async () => {
  const time = clock();
  const calls = [];
  const options = {
    sources: [fakeSource('a'), fakeSource('b', { category: 'rrb' })],
    now: time.now,
    log: silent,
    fetchImpl: fakeFetch({ 'a.example': ok(ITEMS_A), 'b.example': ok(ITEMS_B) }, calls),
  };
  const first = (await isolatedCreateApp('first'))(options);
  const second = (await isolatedCreateApp('second'))(options);
  const origin = freshOrigin();
  const env = { CACHE_TTL_SECONDS: '600' };
  const read = async (app) => {
    const ctx = waitUntilCollector();
    const { body } = await getJson(app, '/api/v1/news', { origin, env, ctx });
    await ctx.flush();
    return body.meta.ingestedAt;
  };

  await withCaches(fakeCacheApi(), async () => {
    assert.equal(await read(second), new Date(T0).toISOString());
    assert.equal(calls.length, 2, 'cold start: one fetch per source');

    // second last checks the shared cache 20 s before its copy is due for a refresh.
    time.advance(580_000);
    assert.equal(await read(second), new Date(T0).toISOString());
    assert.equal(calls.length, 2);

    // first's first request finds the copy due and saves a refreshed snapshot.
    time.advance(30_000);
    assert.equal(await read(first), new Date(T0).toISOString(), 'served at once, refreshed in the background');
    assert.equal(calls.length, 4);

    // second's memory was checked under 60 s ago, but its copy has since become due.
    time.advance(20_000);
    assert.equal(await read(second), new Date(T0 + 610_000).toISOString(), 'the refresh saved by first is served');
    assert.equal(calls.length, 4, 'no duplicate refresh');
  });
});

test('cron does nothing without Supabase write secrets', async () => {
  const calls = [];
  const logs = [];
  const app = createApp({ sources: [fakeSource('a')], log: (entry) => logs.push(entry), fetchImpl: fakeFetch({ 'a.example': ok(ITEMS_A) }, calls) });
  await app.scheduled({ scheduledTime: T0, cron: '*/5 * * * *' }, {}, waitUntilCollector());
  assert.equal(calls.length, 0);
  assert.equal(logs[0].event, 'cron_skipped');
});

test('cron fetches only due sources and writes one RPC call to Supabase', async () => {
  const calls = [];
  const sources = [fakeSource('fast', { pollMinutes: 5 }), fakeSource('slow', { pollMinutes: 15 })];
  const rpc = [];
  const app = createApp({
    sources,
    now: clock().now,
    log: silent,
    fetchImpl: fakeFetch({
      'fast.example': ok(ITEMS_A),
      'slow.example': ok(ITEMS_B),
      'proj-ref.supabase.co': (url, init) => {
        rpc.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    }, calls),
  });
  const env = { SUPABASE_URL: 'https://proj-ref.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_WRITEKEY456' };
  const scheduledTime = Date.parse('2026-12-12T08:05:00.000Z'); // minute divisible by 5, not by 15
  await app.scheduled({ scheduledTime, cron: '*/5 * * * *' }, env, waitUntilCollector());

  assert.ok(calls.some((call) => call.url.startsWith('https://fast.example/')));
  assert.ok(!calls.some((call) => call.url.startsWith('https://slow.example/')), 'slow source is not due');
  assert.equal(rpc.length, 1);
  assert.equal(new URL(rpc[0].url).pathname, '/rest/v1/rpc/ingest_snapshot');
  assert.equal((rpc[0].init.method ?? 'GET').toUpperCase(), 'POST');
  const headers = new Headers(rpc[0].init.headers);
  assert.equal(headers.get('apikey'), env.SUPABASE_SERVICE_ROLE_KEY);
  assert.equal(headers.get('authorization'), null, 'non-JWT keys are not sent as bearer tokens');
  const payload = JSON.parse(rpc[0].init.body).p_payload;
  assert.deepEqual(payload.runs.map((run) => run.source_id), ['fast'], 'only the attempted source gets a run row');
  assert.ok(payload.items.every((item) => item.observations.every((observation) => observation.source_id === 'fast')));
});

test('the cron keeps its own snapshot, so a partial cron run never replaces live data', async () => {
  const time = clock(Date.parse('2026-12-12T08:05:00.000Z')); // fast is due; slow and half are not
  const calls = [];
  let etagCounter = 0;
  const withEtag = (items) => () => new Response(JSON.stringify(items), {
    status: 200, headers: { 'content-type': 'application/json', etag: `"v${++etagCounter}"` },
  });
  const app = createApp({
    sources: [fakeSource('fast', { pollMinutes: 5 }), fakeSource('slow', { pollMinutes: 15 }), fakeSource('half', { pollMinutes: 30 })],
    now: time.now,
    log: silent,
    fetchImpl: fakeFetch({
      'fast.example': withEtag(ITEMS_A),
      'slow.example': ok(ITEMS_B),
      'half.example': ok(ITEMS_D),
      'proj-ref.supabase.co': () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    }, calls),
  });
  const origin = freshOrigin();
  const env = { ...WRITE_ENV, PUBLIC_ORIGIN: origin, CACHE_TTL_SECONDS: '600' };
  const cron = () => app.scheduled({ scheduledTime: time.now().getTime(), cron: '*/5 * * * *' }, env, waitUntilCollector());
  const fetched = (id) => calls.filter((call) => call.url.startsWith(`https://${id}.example/`));

  await cron();
  assert.equal(fetched('fast').length, 1);
  assert.equal(fetched('slow').length, 0);

  const live = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  assert.equal(live.response.status, 200);
  assert.equal(live.body.meta.partial, false);
  for (const entry of live.body.meta.sourceStatus) {
    assert.equal(entry.ok, true, entry.id);
    assert.notEqual(entry.error, 'not_attempted', entry.id);
  }
  assert.equal(fetched('slow').length, 1, 'the live request ran its own full refresh');
  assert.equal(fetched('half').length, 1);

  time.advance(5 * MINUTE);
  calls.length = 0;
  await cron();
  const conditional = new Headers(fetched('fast')[0].init.headers).get('if-none-match');
  assert.equal(conditional, '"v1"', 'the cron continues from its own snapshot, not from the live one ("v2")');

  const again = await getJson(app, '/api/v1/news?limit=100', { origin, env });
  assert.equal(again.body.meta.ingestedAt, '2026-12-12T08:05:00.000Z', 'the cron did not overwrite the live snapshot');
  assert.equal(again.body.meta.partial, false);
});

test('the cron log reports the rejected-item count and no row contents', async () => {
  const logs = [];
  const summaries = [
    {
      items_received: 2, items_new: 1, items_merged: 0, items_rejected: 1,
      rejected: [{ id: '0123456789abcdef0123456789abcdef', title: 'Rejected row title', sqlstate: '23514', constraint: 'news_items_title_check' }],
      sources: [{ source_id: 'fast', items_new: 1, items_rejected: 1 }],
    },
    { items_received: 2, items_new: 0 },
  ];
  const app = createApp({
    sources: [fakeSource('fast', { pollMinutes: 5 })],
    now: clock().now,
    log: (entry) => logs.push(entry),
    fetchImpl: fakeFetch({
      'fast.example': ok(ITEMS_A),
      'proj-ref.supabase.co': () => new Response(JSON.stringify(summaries.shift()), { status: 200, headers: { 'content-type': 'application/json' } }),
    }),
  });
  const env = { ...WRITE_ENV, PUBLIC_ORIGIN: freshOrigin() };
  const run = async () => {
    await app.scheduled({ scheduledTime: Date.parse('2026-12-12T08:05:00.000Z'), cron: '*/5 * * * *' }, env, waitUntilCollector());
    return logs.filter((entry) => entry.event === 'cron_ingest').at(-1);
  };

  const first = await run();
  assert.deepEqual(first, { event: 'cron_ingest', due: 1, written: true, error: null, itemsRejected: 1 });
  assert.ok(!JSON.stringify(logs).includes('Rejected row title'));
  assert.equal((await run()).itemsRejected, null, 'null when the summary has no count');
});
