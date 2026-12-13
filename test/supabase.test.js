import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  supabaseWriteConfigured,
  supabaseReadConfigured,
  supabaseHeaders,
  buildIngestPayload,
  writeSnapshotToSupabase,
  readNewsFromSupabase,
  readSourcesFromSupabase,
  parseContentRange,
  SupabaseError,
} from '../src/ingest/supabase.js';
import { publishedBeforeBaseline } from '../src/ingest/lag.js';

const JWT_KEY = 'eyJhbGciOiJIUzI1NiJ9.service-role-test.signature';
const SECRET_KEY = 'sb_secret_TESTONLY0123456789';
const READ_KEY = 'sb_publishable_TESTONLY0123456789';
const BASE = 'https://project-ref.supabase.co';
// Fixed clock for reads: STALE_SOURCE_MAX_HOURS is measured from it.
const NOW = () => new Date('2026-12-12T09:00:00.000Z');

const writeEnv = (key = SECRET_KEY) => ({ SUPABASE_URL: BASE, SUPABASE_SERVICE_ROLE_KEY: key });
const readEnv = (key = READ_KEY) => ({ SUPABASE_URL: `${BASE}/`, SUPABASE_READ_KEY: key, DATA_BACKEND: 'supabase' });

const hashId = (canonicalUrl) => createHash('sha256').update(canonicalUrl, 'utf8').digest('hex').slice(0, 32);

const registry = [
  { id: 'nta-notices', name: 'NTA official notices', category: 'other', type: 'official', format: 'html', url: 'https://nta.gov.in/notices', officialSite: 'https://nta.gov.in', verified: false, pollMinutes: 5, parse: () => [] },
  { id: 'ibps-crp', name: 'IBPS CRP updates', category: 'banking', type: 'official', format: 'html', url: 'https://www.ibps.in/index.php/crp-updates', officialSite: 'https://www.ibps.in', verified: false, pollMinutes: 5, parse: () => [] },
  { id: 'banking-discovery', name: 'Banking (Google News discovery)', category: 'banking', type: 'discovery', format: 'rss', url: 'https://news.google.com/rss/search?q=ibps', officialSite: 'https://www.ibps.in', verified: false, pollMinutes: 15, parse: () => [] },
  { id: 'ssc-nr', name: 'SSC Northern Region', category: 'ssc', type: 'official', format: 'html', url: 'https://sscnr.example/latest', officialSite: 'https://sscnr.example', verified: false, pollMinutes: 5, parse: () => [] },
];

function newsItem({ sourceId, sourceType = 'official', category, url, title, publishedAt = null, publishedPrecision = null, firstSeenAt = null, exam = null }) {
  return {
    id: hashId(url), title, url, canonicalUrl: url, category, source: sourceId, sourceId, sourceType,
    officialSite: 'https://example.gov.in', verified: false, publishedAt, publishedPrecision, firstSeenAt, exam, noticeType: null,
    provenance: [{ sourceId, sourceType, url, firstSeenAt }],
  };
}

// The merged item the Worker builds when members fold into primary (src/ingest/merge.js).
const fold = (primary, ...members) => ({ ...primary, provenance: [primary, ...members].flatMap((item) => item.provenance) });

// Run started at 08:00. NTA and IBPS were fetched in this run; the discovery feed was fetched and its
// item folds into the IBPS notice; SSC-NR failed and carries stale items; a removed source is ignored.
function sampleSnapshot() {
  const nta = newsItem({ sourceId: 'nta-notices', category: 'other', url: 'https://nta.gov.in/notices/abc/', title: 'Admit card &amp; notice', publishedAt: '2026-12-10T18:30:00.000Z', publishedPrecision: 'date', exam: 'UGC-NET' });
  const ibps = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'http://ibpsreg.ibps.in/crp/login.php?appid=1', title: 'Interview call letter for CRP-SPL-XVI', publishedAt: '2026-12-11T18:30:00.000Z', publishedPrecision: 'date', firstSeenAt: '2026-12-12T08:00:01.000Z' });
  const discovery = newsItem({ sourceId: 'banking-discovery', sourceType: 'discovery', category: 'banking', url: 'https://news.google.com/rss/articles/xyz?oc=5', title: 'Interview call letter for CRP-SPL-XVI - IBPS', publishedAt: '2026-12-12T06:00:00.000Z', publishedPrecision: 'datetime', firstSeenAt: '2026-12-12T08:00:02.000Z' });
  const stale = newsItem({ sourceId: 'ssc-nr', category: 'ssc', url: 'https://sscnr.example/n/1.pdf', title: 'Old SSC notice', publishedAt: '2026-12-01T18:30:00.000Z', publishedPrecision: 'date' });
  return {
    version: 2,
    startedAt: '2026-12-12T08:00:00.000Z',
    ingestedAt: '2026-12-12T08:00:03.000Z',
    lastSuccessfulIngestAt: '2026-12-12T08:00:03.000Z',
    sources: {
      'nta-notices': { id: 'nta-notices', ok: true, notModified: true, stale: false, error: null, httpStatus: 304, durationMs: 120, attemptedAt: '2026-12-12T08:00:00.000Z', lastSuccessAt: '2026-12-12T08:00:00.000Z', baselineAt: '2026-12-11T08:00:00.000Z', etag: '"x"', lastModified: null, itemCount: 1, items: [nta] },
      'ibps-crp': { id: 'ibps-crp', ok: true, notModified: false, stale: false, error: null, httpStatus: 200, durationMs: 900, attemptedAt: '2026-12-12T08:00:00.500Z', lastSuccessAt: '2026-12-12T08:00:00.500Z', baselineAt: '2026-12-11T08:00:00.000Z', etag: null, lastModified: null, itemCount: 1, items: [ibps] },
      'banking-discovery': { id: 'banking-discovery', ok: true, notModified: false, stale: false, error: null, httpStatus: 200, durationMs: 400, attemptedAt: '2026-12-12T08:00:00.200Z', lastSuccessAt: '2026-12-12T08:00:00.200Z', baselineAt: '2026-12-11T08:00:00.000Z', etag: null, lastModified: null, itemCount: 1, items: [discovery] },
      'ssc-nr': { id: 'ssc-nr', ok: false, notModified: false, stale: true, error: 'HTTP 503 / Service Unavailable', httpStatus: 503, durationMs: 50, attemptedAt: '2026-12-12T08:00:00.100Z', lastSuccessAt: '2026-12-11T08:00:00.000Z', baselineAt: '2026-12-10T08:00:00.000Z', etag: null, lastModified: null, itemCount: 1, items: [stale] },
      'removed-source': { id: 'removed-source', ok: true, notModified: false, stale: false, error: null, httpStatus: 200, durationMs: 10, attemptedAt: '2026-12-12T08:00:00.000Z', lastSuccessAt: '2026-12-12T08:00:00.000Z', baselineAt: null, etag: null, lastModified: null, itemCount: 0, items: [] },
    },
    items: [fold(ibps, discovery), nta, stale],
    lag: {},
  };
}

function recordingFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

const jsonResponse = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });

test('write config needs an https URL and the service key', () => {
  assert.equal(supabaseWriteConfigured(writeEnv()), true);
  assert.equal(supabaseWriteConfigured({ SUPABASE_URL: 'http://project.supabase.co', SUPABASE_SERVICE_ROLE_KEY: SECRET_KEY }), false);
  assert.equal(supabaseWriteConfigured({ SUPABASE_URL: 'not a url', SUPABASE_SERVICE_ROLE_KEY: SECRET_KEY }), false);
  assert.equal(supabaseWriteConfigured({ SUPABASE_URL: BASE, SUPABASE_SERVICE_ROLE_KEY: '   ' }), false);
  assert.equal(supabaseWriteConfigured({ SUPABASE_URL: BASE }), false);
  assert.equal(supabaseWriteConfigured(undefined), false);
});

test('read config needs DATA_BACKEND=supabase, an https URL and the read key', () => {
  assert.equal(supabaseReadConfigured(readEnv()), true);
  assert.equal(supabaseReadConfigured({ ...readEnv(), DATA_BACKEND: 'live' }), false);
  assert.equal(supabaseReadConfigured({ ...readEnv(), SUPABASE_READ_KEY: '' }), false);
  assert.equal(supabaseReadConfigured({ DATA_BACKEND: 'supabase', SUPABASE_URL: BASE, SUPABASE_SERVICE_ROLE_KEY: SECRET_KEY }), false, 'the service key is never used for reads');
});

test('JWT keys also go in Authorization; sb_ keys only in apikey', () => {
  assert.deepEqual(supabaseHeaders(JWT_KEY), { apikey: JWT_KEY, authorization: `Bearer ${JWT_KEY}` });
  assert.deepEqual(supabaseHeaders(SECRET_KEY), { apikey: SECRET_KEY });
  assert.deepEqual(supabaseHeaders(READ_KEY), { apikey: READ_KEY });
});

test('payload: runs for attempted sources, observations only for this run’s successes', () => {
  const payload = buildIngestPayload(sampleSnapshot(), { sources: registry });
  assert.equal(payload.version, 2);
  assert.equal(payload.run_started_at, '2026-12-12T08:00:00.000Z');
  assert.equal(payload.run_completed_at, '2026-12-12T08:00:03.000Z');
  assert.deepEqual(payload.sources.map((s) => s.id), ['nta-notices', 'ibps-crp', 'banking-discovery', 'ssc-nr']);
  assert.deepEqual(payload.sources[0], { id: 'nta-notices', name: 'NTA official notices', category: 'other', type: 'official', format: 'html', feed_url: 'https://nta.gov.in/notices', official_site: 'https://nta.gov.in', poll_minutes: 5 });

  const runs = Object.fromEntries(payload.runs.map((run) => [run.source_id, run]));
  assert.deepEqual(Object.keys(runs).sort(), ['banking-discovery', 'ibps-crp', 'nta-notices', 'ssc-nr'], 'removed sources are skipped');
  assert.deepEqual(runs['ssc-nr'], { source_id: 'ssc-nr', started_at: '2026-12-12T08:00:00.100Z', completed_at: '2026-12-12T08:00:00.150Z', success: false, not_modified: false, http_status: 503, duration_ms: 50, error_code: 'http_503_service_unavailable', items_found: 0 });
  assert.equal(runs['nta-notices'].not_modified, true);
  assert.equal(runs['nta-notices'].items_found, 1);
  assert.equal(runs['ibps-crp'].completed_at, '2026-12-12T08:00:01.400Z');

  const items = Object.fromEntries(payload.items.map((item) => [item.id, item]));
  assert.equal(payload.items.length, 2, 'stale carry-forward items are not re-observed');
  const ibpsId = hashId('http://ibpsreg.ibps.in/crp/login.php?appid=1');
  const discoveryId = hashId('https://news.google.com/rss/articles/xyz?oc=5');
  assert.deepEqual(items[ibpsId].observations.map((o) => o.source_id), ['ibps-crp', 'banking-discovery'], 'discovery observation is attached to the official item');
  assert.deepEqual(items[ibpsId].observations.map((o) => o.source_item_id), [ibpsId, discoveryId], 'each observation names its own source item');
  assert.equal(items[ibpsId].primary_source_id, 'ibps-crp');
  assert.equal(items[ibpsId].observations[1].url, 'https://news.google.com/rss/articles/xyz?oc=5');
  assert.equal(items[ibpsId].observations[1].fetched_at, '2026-12-12T08:00:00.200Z');
  assert.equal(items[ibpsId].observations[1].published_precision, 'datetime');
  assert.deepEqual(items[ibpsId].observations[1].raw, { canonicalUrl: 'https://news.google.com/rss/articles/xyz?oc=5', exam: null, noticeType: null });
  const nta = items[hashId('https://nta.gov.in/notices/abc/')];
  assert.equal(nta.published_at, '2026-12-10T18:30:00.000Z');
  assert.equal(nta.published_precision, 'date');
  assert.equal(nta.exam, 'UGC-NET');
  assert.equal(nta.observations[0].fetched_at, '2026-12-12T08:00:00.000Z', 'a 304 still confirms the item is listed');
});

test('payload: explicit attemptedSourceIds limits runs and observations', () => {
  const payload = buildIngestPayload(sampleSnapshot(), { sources: registry, attemptedSourceIds: ['nta-notices'] });
  assert.deepEqual(payload.runs.map((run) => run.source_id), ['nta-notices']);
  assert.deepEqual(payload.items.flatMap((item) => item.observations.map((o) => o.source_id)), ['nta-notices']);
});

test('payload: two items of one source folded into one notice are both sent', () => {
  const snapshot = sampleSnapshot();
  const [ibps] = snapshot.sources['ibps-crp'].items;
  const [first] = snapshot.sources['banking-discovery'].items;
  const second = newsItem({ sourceId: 'banking-discovery', sourceType: 'discovery', category: 'banking', url: 'https://news.google.com/rss/articles/second?oc=5', title: 'Interview call letter for CRP-SPL-XVI - NDTV', publishedAt: '2026-12-12T06:10:00.000Z', publishedPrecision: 'datetime' });
  snapshot.sources['banking-discovery'].items.push(second);
  snapshot.items[0] = fold(ibps, first, second);
  const payload = buildIngestPayload(snapshot, { sources: registry });
  const row = payload.items.find((item) => item.id === ibps.id);
  assert.deepEqual(row.observations.map((o) => [o.source_id, o.source_item_id]), [
    ['ibps-crp', ibps.id], ['banking-discovery', first.id], ['banking-discovery', second.id],
  ]);
  assert.equal(payload.items.length, 2, 'the second article is not sent as its own notice');
});

test('payload: text is safe for a Postgres jsonb payload', () => {
  const snapshot = sampleSnapshot();
  // The same object is the source item and the merged item. The emoji starts at index 1999.
  const nta = snapshot.sources['nta-notices'].items[0];
  nta.title = `Result\u0000 declared \uD83D for ${'a'.repeat(1977)}😀`;
  nta.exam = 'UGC\u0000NET \uDE00';
  const payload = buildIngestPayload(snapshot, { sources: [{ ...registry[0], name: `${'N'.repeat(199)}😀 tail` }, ...registry.slice(1)] });
  const body = JSON.stringify({ p_payload: payload });
  assert.ok(!body.includes('\\u0000'), 'no NUL escapes');
  assert.ok(!/\\ud[89a-f][0-9a-f]{2}/i.test(body), 'no unpaired surrogate escapes');
  const row = payload.items.find((item) => item.id === nta.id);
  assert.ok(row.title.startsWith('Result declared � for aaa'), row.title.slice(0, 30));
  assert.equal(row.title.length, 2000);
  assert.ok(row.title.endsWith('a�'), 'a surrogate pair cut at 2000 characters is replaced, not split');
  assert.equal(row.observations[0].title, row.title);
  assert.equal(row.exam, 'UGCNET �');
  assert.equal(row.observations[0].raw.exam, 'UGCNET �');
  assert.equal(payload.sources[0].name.length, 200, 'source names fit the 200-character column');
  assert.ok(payload.sources[0].name.endsWith('N�'));
});

test('payload: invalid items and unsafe URLs are dropped', () => {
  const snapshot = sampleSnapshot();
  snapshot.sources['ibps-crp'].items.push(
    { ...snapshot.sources['ibps-crp'].items[0], id: 'not-a-hash', url: 'https://www.ibps.in/x', canonicalUrl: 'https://www.ibps.in/x', provenance: [] },
    { ...snapshot.sources['ibps-crp'].items[0], url: 'javascript:alert(1)' },
  );
  const payload = buildIngestPayload(snapshot, { sources: registry });
  const urls = payload.items.flatMap((item) => item.observations.map((o) => o.url));
  assert.ok(!urls.includes('https://www.ibps.in/x'));
  assert.ok(!urls.some((url) => url.startsWith('javascript:')));
  assert.throws(() => buildIngestPayload(null, { sources: registry }), SupabaseError);
});

test('write: one RPC POST with the payload and the right headers', async () => {
  const { fetchImpl, calls } = recordingFetch(() => jsonResponse({ items_received: 2, items_new: 2, items_merged: 0, sources: [] }));
  const result = await writeSnapshotToSupabase(writeEnv(), sampleSnapshot(), { sources: registry, fetchImpl });
  assert.deepEqual(result, { ok: true, summary: { items_received: 2, items_new: 2, items_merged: 0, sources: [] } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/rest/v1/rpc/ingest_snapshot`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.apikey, SECRET_KEY);
  assert.equal(calls[0].init.headers.authorization, undefined, 'sb_secret_ keys are not sent as Bearer tokens');
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(body), ['p_payload']);
  assert.equal(body.p_payload.items.length, 2);

  const jwt = recordingFetch(() => jsonResponse({}));
  await writeSnapshotToSupabase(writeEnv(JWT_KEY), sampleSnapshot(), { sources: registry, fetchImpl: jwt.fetchImpl });
  assert.equal(jwt.calls[0].init.headers.authorization, `Bearer ${JWT_KEY}`);
});

test('write: errors become short codes and never include the key', async () => {
  const rejected = recordingFetch(() => new Response(JSON.stringify({ code: '42501', message: `permission denied; key ${SECRET_KEY}` }), { status: 401 }));
  const result = await writeSnapshotToSupabase(writeEnv(), sampleSnapshot(), { sources: registry, fetchImpl: rejected.fetchImpl });
  assert.deepEqual(result, { ok: false, error: 'supabase_http_401_42501' });
  assert.ok(!JSON.stringify(result).includes(SECRET_KEY));

  const plain = recordingFetch(() => new Response('upstream down', { status: 503 }));
  assert.deepEqual(await writeSnapshotToSupabase(writeEnv(), sampleSnapshot(), { sources: registry, fetchImpl: plain.fetchImpl }), { ok: false, error: 'supabase_http_503' });

  const network = recordingFetch(() => { throw new TypeError(`connect failed to ${BASE} with ${SECRET_KEY}`); });
  const failed = await writeSnapshotToSupabase(writeEnv(), sampleSnapshot(), { sources: registry, fetchImpl: network.fetchImpl });
  assert.deepEqual(failed, { ok: false, error: 'supabase_network' });

  assert.deepEqual(await writeSnapshotToSupabase({}, sampleSnapshot(), { sources: registry }), { ok: false, error: 'supabase_not_configured' });
});

test('write: times out even if fetch ignores the abort signal', async () => {
  const { fetchImpl } = recordingFetch(() => new Promise(() => {}));
  const started = Date.now();
  const result = await writeSnapshotToSupabase(writeEnv(), sampleSnapshot(), { sources: registry, fetchImpl, timeoutMs: 30 });
  assert.deepEqual(result, { ok: false, error: 'supabase_timeout' });
  assert.ok(Date.now() - started < 2000);
});

test('write: nothing attempted means no request', async () => {
  const { fetchImpl, calls } = recordingFetch(() => jsonResponse({}));
  const snapshot = { ...sampleSnapshot(), startedAt: '2026-12-13T00:00:00.000Z' };
  const result = await writeSnapshotToSupabase(writeEnv(), snapshot, { sources: registry, fetchImpl });
  assert.deepEqual(result, { ok: true, summary: { skipped: true, reason: 'nothing_attempted' } });
  assert.equal(calls.length, 0);
});

const NEWS_ROW = {
  id: hashId('https://nta.gov.in/notices/abc/'), title: 'Admit card', url: 'https://nta.gov.in/notices/abc/', canonical_url: 'https://nta.gov.in/notices/abc/',
  category: 'other', source: 'NTA official notices', source_id: 'nta-notices', source_type: 'official', official_site: 'https://nta.gov.in',
  verified: false, published_at: '2026-12-10T18:30:00+00:00', published_precision: 'date', first_seen_at: null, exam: 'UGC-NET', notice_type: null,
  provenance: [{ sourceId: 'nta-notices', sourceType: 'official', url: 'https://nta.gov.in/notices/abc/', firstSeenAt: null }, { sourceId: 'other-discovery', sourceType: 'discovery', url: 'https://news.google.com/x', firstSeenAt: '2026-12-12T08:05:00+00:00' }],
};
const STATUS_ROWS = [
  { id: 'nta-notices', name: 'NTA official notices', category: 'other', type: 'official', ok: true, stale: false, error: null, item_count: 50, last_attempt_at: '2026-12-12T08:00:00+00:00', last_completed_at: '2026-12-12T08:00:01+00:00', last_success_at: '2026-12-12T08:00:01+00:00', duration_ms: 812 },
  { id: 'ssc-nr', name: 'SSC Northern Region', category: 'ssc', type: 'official', ok: false, stale: true, error: 'http_503', item_count: 12, last_attempt_at: '2026-12-12T08:05:00+00:00', last_completed_at: '2026-12-12T08:05:02+00:00', last_success_at: '2026-12-11T08:00:00+00:00', duration_ms: 2000 },
  { id: 'new-source', name: 'New', category: 'rrb', type: 'official', ok: false, stale: false, error: 'not_attempted', item_count: 0, last_attempt_at: null, last_completed_at: null, last_success_at: null, duration_ms: null },
];
// Failed for longer than STALE_SOURCE_MAX_HOURS (72 h before NOW is 2026-12-09T09:00Z).
const LONG_FAILED_ROW = { id: 'ssc-old', name: 'SSC Old', category: 'ssc', type: 'official', ok: false, stale: true, error: 'layout_changed', item_count: 9, last_attempt_at: '2026-12-12T08:00:00+00:00', last_completed_at: '2026-12-12T08:00:01+00:00', last_success_at: '2026-12-09T08:59:00+00:00', duration_ms: 300 };

function readRouter({ newsStatus = 200, contentRange = '0-0/42', news = null, statusRows = STATUS_ROWS } = {}) {
  return recordingFetch((url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/api_news_items')) {
      if (news) return news(searchParams, init);
      return newsStatus === 200 ? jsonResponse([NEWS_ROW], { headers: { 'content-range': contentRange } }) : new Response('{"code":"PGRST301"}', { status: newsStatus });
    }
    if (pathname.endsWith('/api_source_status')) return jsonResponse(statusRows);
    if (pathname.endsWith('/api_source_lag')) {
      return jsonResponse([
        { source_id: 'nta-notices', precision: 'date', sample_size: 9, p50_minutes: null, p95_minutes: null, p50_days: 0, p95_days: 1, window_days: 30 },
        { source_id: 'other-discovery', precision: 'datetime', sample_size: 4, p50_minutes: 12, p95_minutes: 41, p50_days: null, p95_days: null, window_days: 30 },
        { source_id: 'new-source', precision: null, sample_size: 0, p50_minutes: null, p95_minutes: null, p50_days: null, p95_days: null, window_days: 30 },
      ]);
    }
    return new Response('not found', { status: 404 });
  });
}
const newsCalls = (calls) => calls.filter((call) => call.url.includes('/api_news_items')).map((call) => ({ params: new URL(call.url).searchParams, init: call.init }));

test('read news: query, headers, camelCase mapping and total', async () => {
  const { fetchImpl, calls } = readRouter();
  const result = await readNewsFromSupabase(readEnv(), { category: 'other', sourceType: 'official', limit: 20, offset: 40 }, { fetchImpl, now: NOW });
  const newsCall = calls.find((call) => call.url.includes('/api_news_items'));
  const url = new URL(newsCall.url);
  assert.equal(url.origin + url.pathname, `${BASE}/rest/v1/api_news_items`);
  assert.equal(url.searchParams.get('category'), 'eq.other');
  assert.equal(url.searchParams.get('source_type'), 'eq.official');
  assert.equal(url.searchParams.get('limit'), '20');
  assert.equal(url.searchParams.get('offset'), '40');
  assert.equal(url.searchParams.get('order'), 'published_at.desc.nullslast,first_seen_at.desc.nullslast,title.asc,id.asc', 'id breaks ties so pages are stable');
  assert.equal(url.searchParams.get('last_seen_at'), 'gte.2026-12-09T09:00:00.000Z');
  assert.equal(newsCall.init.headers.prefer, 'count=exact');
  assert.equal(newsCall.init.headers.apikey, READ_KEY);
  assert.equal(newsCall.init.headers.authorization, undefined);

  assert.equal(result.total, 42);
  assert.deepEqual(result.items[0], {
    id: NEWS_ROW.id, title: 'Admit card', url: 'https://nta.gov.in/notices/abc/', canonicalUrl: 'https://nta.gov.in/notices/abc/',
    category: 'other', source: 'NTA official notices', sourceId: 'nta-notices', sourceType: 'official', officialSite: 'https://nta.gov.in',
    verified: false, publishedAt: '2026-12-10T18:30:00.000Z', publishedPrecision: 'date', firstSeenAt: null, exam: 'UGC-NET', noticeType: null,
    provenance: [
      { sourceId: 'nta-notices', sourceType: 'official', url: 'https://nta.gov.in/notices/abc/', firstSeenAt: null },
      { sourceId: 'other-discovery', sourceType: 'discovery', url: 'https://news.google.com/x', firstSeenAt: '2026-12-12T08:05:00.000Z' },
    ],
  });
  assert.deepEqual(result.sourceStatus[1], {
    id: 'ssc-nr', name: 'SSC Northern Region', category: 'ssc', type: 'official', ok: false, stale: true, error: 'http_503',
    itemCount: 12, lastAttemptAt: '2026-12-12T08:05:00.000Z', lastSuccessAt: '2026-12-11T08:00:00.000Z', durationMs: 2000,
  });
  assert.equal(result.sourceStatus[2].error, 'not_attempted');
  assert.equal(result.ingestedAt, '2026-12-12T08:05:02.000Z');
  assert.equal(result.lastSuccessfulIngestAt, '2026-12-12T08:00:01.000Z');
});

test('Content-Range parsing', () => {
  assert.equal(parseContentRange('0-19/123'), 123);
  assert.equal(parseContentRange('*/0'), 0);
  assert.equal(parseContentRange('0-19/*'), null);
  assert.equal(parseContentRange(null), null);
});

const pgrst103 = (headers = {}) => new Response(JSON.stringify({ code: 'PGRST103', message: 'Requested range not satisfiable', details: 'An offset of 40 was requested, but there are only 25 rows.' }), { status: 416, headers: { 'content-type': 'application/json', ...headers } });
const countOnly = (total) => (params, init) => (params.get('select') === 'id' && init.headers.prefer === 'count=exact'
  ? jsonResponse(total ? [{ id: 'x' }] : [], { headers: { 'content-range': total ? `0-0/${total}` : '*/0' } })
  : null);

test('read news: an offset past the end is an empty page with the database total', async () => {
  // PostgREST may send the total with its 416.
  const withRange = readRouter({ news: (params, init) => countOnly(25)(params, init) ?? pgrst103({ 'content-range': '*/25' }) });
  const first = await readNewsFromSupabase(readEnv(), { category: 'other', limit: 20, offset: 40 }, { fetchImpl: withRange.fetchImpl, now: NOW });
  assert.deepEqual(first.items, []);
  assert.equal(first.total, 25);
  assert.equal(newsCalls(withRange.calls).length, 1);
  assert.equal(first.sourceStatus.length, 3);

  // Without it, one count request with the same filters supplies it.
  const bare = readRouter({ news: (params, init) => countOnly(25)(params, init) ?? pgrst103() });
  const second = await readNewsFromSupabase(readEnv(), { category: 'other', sourceType: 'official', limit: 20, offset: 40 }, { fetchImpl: bare.fetchImpl, now: NOW });
  assert.deepEqual(second.items, []);
  assert.equal(second.total, 25);
  const [page, count] = newsCalls(bare.calls);
  assert.equal(count.params.get('select'), 'id');
  assert.equal(count.params.get('limit'), '1');
  assert.equal(count.params.get('offset'), '0');
  assert.equal(count.init.headers.prefer, 'count=exact');
  for (const name of ['category', 'source_type', 'last_seen_at']) assert.equal(count.params.get(name), page.params.get(name), name);

  // No rows at all: the total is 0.
  const empty = readRouter({ news: (params, init) => countOnly(0)(params, init) ?? pgrst103() });
  assert.equal((await readNewsFromSupabase(readEnv(), { offset: 1 }, { fetchImpl: empty.fetchImpl, now: NOW })).total, 0);
});

test('read news: a page without a total gets it from a count request, or fails', async () => {
  const counted = readRouter({ news: (params, init) => countOnly(7)(params, init) ?? jsonResponse([NEWS_ROW], { headers: { 'content-range': '0-0/*' } }) });
  const result = await readNewsFromSupabase(readEnv(), { offset: 6, limit: 1 }, { fetchImpl: counted.fetchImpl, now: NOW });
  assert.equal(result.total, 7, 'not offset + page length');
  assert.equal(result.items.length, 1);

  const { fetchImpl } = readRouter({ contentRange: '0-0/*' });
  await assert.rejects(readNewsFromSupabase(readEnv(), { offset: 10 }, { fetchImpl, now: NOW }), { code: 'supabase_bad_response' });
});

test('read: STALE_SOURCE_MAX_HOURS bounds listed notices and the stale flag', async () => {
  const statusRows = [...STATUS_ROWS, LONG_FAILED_ROW];
  const router = readRouter({ statusRows });
  const news = await readNewsFromSupabase(readEnv(), {}, { fetchImpl: router.fetchImpl, now: NOW });
  assert.equal(newsCalls(router.calls)[0].params.get('last_seen_at'), 'gte.2026-12-09T09:00:00.000Z', 'default 72 hours');
  const status = Object.fromEntries(news.sourceStatus.map((entry) => [entry.id, entry]));
  assert.equal(status['ssc-nr'].stale, true);
  assert.equal(status['ssc-nr'].itemCount, 12);
  assert.deepEqual(status['ssc-old'], {
    id: 'ssc-old', name: 'SSC Old', category: 'ssc', type: 'official', ok: false, stale: false, error: 'layout_changed',
    itemCount: 0, lastAttemptAt: '2026-12-12T08:00:00.000Z', lastSuccessAt: '2026-12-09T08:59:00.000Z', durationMs: 300,
  }, 'its items are no longer listed');
  assert.equal(status['nta-notices'].itemCount, 50, 'a healthy source keeps its count');

  const shorter = readRouter({ statusRows });
  const day = await readNewsFromSupabase(readEnv(), {}, { fetchImpl: shorter.fetchImpl, now: NOW, staleMaxHours: 24 });
  assert.equal(newsCalls(shorter.calls)[0].params.get('last_seen_at'), 'gte.2026-12-11T09:00:00.000Z');
  assert.equal(day.sourceStatus.find((entry) => entry.id === 'ssc-nr').stale, false, 'last success 25 hours ago');

  const sources = await readSourcesFromSupabase(readEnv(), { fetchImpl: readRouter({ statusRows }).fetchImpl, now: NOW });
  assert.equal(sources.status['ssc-nr'].stale, true);
  assert.equal(sources.status['ssc-old'].stale, false);
  assert.equal(sources.status['ssc-old'].itemCount, 0);
});

test('read errors throw short codes without the key', async () => {
  const { fetchImpl } = readRouter({ newsStatus: 401 });
  await assert.rejects(readNewsFromSupabase(readEnv(), {}, { fetchImpl }), (error) => {
    assert.ok(error instanceof SupabaseError);
    assert.equal(error.code, 'supabase_http_401_pgrst301');
    assert.ok(!String(error.message).includes(READ_KEY));
    return true;
  });
  await assert.rejects(readNewsFromSupabase(readEnv(), { category: 'jobs' }, { fetchImpl }), { code: 'invalid_query' });
  await assert.rejects(readNewsFromSupabase({ ...readEnv(), DATA_BACKEND: 'live' }, {}, { fetchImpl }), { code: 'supabase_not_configured' });
  const hanging = recordingFetch(() => new Promise(() => {}));
  await assert.rejects(readNewsFromSupabase(readEnv(), {}, { fetchImpl: hanging.fetchImpl, timeoutMs: 30 }), { code: 'supabase_timeout' });
});

test('read sources: status and lag keyed by source id', async () => {
  const { fetchImpl } = readRouter();
  const result = await readSourcesFromSupabase(readEnv(), { fetchImpl, now: NOW });
  assert.deepEqual(Object.keys(result.status), ['nta-notices', 'ssc-nr', 'new-source']);
  assert.equal(result.status['nta-notices'].ok, true);
  assert.equal(result.status['nta-notices'].error, null);
  assert.deepEqual(result.lag['nta-notices'], { precision: 'date', sampleSize: 9, p50Days: 0, p95Days: 1, windowDays: 30 });
  assert.deepEqual(result.lag['other-discovery'], { precision: 'datetime', sampleSize: 4, p50Minutes: 12, p95Minutes: 41, windowDays: 30 });
  assert.deepEqual(result.lag['new-source'], { precision: null, sampleSize: 0, windowDays: 30 });
  assert.equal(result.lastSuccessfulIngestAt, '2026-12-12T08:00:01.000Z');
});

// ---------------------------------------------------------------------------------------------
// SQL: the migrations run in PGlite (Postgres compiled to WebAssembly). PGlite is not a project
// dependency, so these tests are skipped unless it can be imported: install @electric-sql/pglite
// somewhere and set PGLITE_MODULE to its dist/index.js. Stand-in anon, authenticated and
// service_role roles mirror Supabase's; this is not a Supabase project.

async function loadPglite() {
  if (process.env.PGLITE_MODULE) return (await import(pathToFileURL(process.env.PGLITE_MODULE).href)).PGlite;
  try {
    return (await import('@electric-sql/pglite')).PGlite;
  } catch {
    return null;
  }
}
const PGlite = await loadPglite();
const sqlTest = (name, fn) => test(name, { skip: PGlite ? false : 'PGlite not available (set PGLITE_MODULE)' }, fn);

const MIGRATIONS = ['001_schema.sql', '002_ingest_function.sql', '003_api_views_rls.sql']
  .map((file) => new URL(`../supabase/migrations/${file}`, import.meta.url));
let template = null;

// Each test gets a clone of a migrated database, closed when the test ends.
async function openDb(t) {
  if (!template) {
    template = new PGlite();
    await template.exec(`
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    `);
    for (const file of MIGRATIONS) await template.exec(readFileSync(file, 'utf8'));
  }
  const db = await template.clone();
  t.after(() => db.close());
  const as = async (role, sql, params = []) => {
    await db.exec(`set role ${role}`);
    try {
      return (await db.query(sql, params)).rows;
    } finally {
      await db.exec('reset role');
    }
  };
  // PostgREST hands the request body to the function as jsonb, like this cast.
  const rpc = async (payload) => (await as('service_role', 'select public.ingest_snapshot($1::jsonb) as s', [JSON.stringify(payload)]))[0].s;
  const ingest = (snapshot, attemptedSourceIds = null) => rpc(buildIngestPayload(snapshot, { sources: sqlRegistry, attemptedSourceIds }));
  const visible = () => as('anon', 'select * from public.api_news_items order by published_at desc nulls last, first_seen_at desc nulls last, title, id');
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  return { db, as, rpc, ingest, visible, rows };
}

test.after(async () => {
  await template?.close();
});

const sqlRegistry = [
  ...registry,
  { id: 'news-discovery', name: 'News (discovery)', category: 'banking', type: 'discovery', format: 'rss', url: 'https://news.example/rss', officialSite: 'https://www.ibps.in', verified: false, pollMinutes: 15, parse: () => [] },
];

function okState(id, attemptedAt, items) {
  return {
    id, ok: true, notModified: false, stale: false, error: null, httpStatus: 200, durationMs: 300, attemptedAt,
    lastSuccessAt: attemptedAt, baselineAt: null, etag: null, lastModified: null, itemCount: items.length, items,
  };
}
const snap = (at, states, items) => ({ version: 2, startedAt: at, ingestedAt: at, lastSuccessfulIngestAt: at, sources: states, items, lag: {} });

const OFFICIAL_URL = 'https://www.ibps.in/crp/interview-call-letter.pdf';
const official = () => newsItem({ sourceId: 'ibps-crp', category: 'banking', url: OFFICIAL_URL, title: 'Interview call letter for CRP-SPL-XVI', publishedAt: '2026-12-11T18:30:00.000Z', publishedPrecision: 'date' });
const article = (url, title, sourceId = 'banking-discovery') => newsItem({ sourceId, sourceType: 'discovery', category: 'banking', url, title, publishedAt: '2026-12-12T06:00:00.000Z', publishedPrecision: 'datetime' });

sqlTest('sql: migrations apply, replays are idempotent, and only service_role may ingest', async (t) => {
  const { ingest, rpc, rows, as } = await openDb(t);
  const counts = () => rows(`select (select count(*) from public.news_items)::int as items, (select count(*) from public.item_sources)::int as observations,
    (select count(*) from public.ingestion_runs)::int as runs, (select count(*) from public.sources)::int as sources`);
  const summary = await ingest(sampleSnapshot());
  assert.equal(summary.items_received, 2);
  assert.equal(summary.items_rejected, 0);
  const first = await counts();
  assert.deepEqual(first, [{ items: 2, observations: 3, runs: 4, sources: 5 }]);
  const replay = await ingest(sampleSnapshot());
  assert.deepEqual(await counts(), first);
  assert.ok(replay.sources.every((source) => source.recorded === false));

  assert.deepEqual(await rows(`select has_function_privilege('anon', 'public.ingest_snapshot(jsonb)', 'execute') as anon,
    has_function_privilege('service_role', 'public.ingest_snapshot(jsonb)', 'execute') as service`), [{ anon: false, service: true }]);
  await assert.rejects(as('anon', `insert into public.news_items (id) values ('x')`), /permission denied/);
  await assert.rejects(rpc({ ...buildIngestPayload(sampleSnapshot(), { sources: sqlRegistry }), version: 1 }), /unsupported payload version/);
});

sqlTest('sql: a discovery result folded into an official notice stays folded (supabase-1)', async (t) => {
  const { ingest, visible, rows, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');

  // Run 1: both sources; the Worker folds the article into the official notice.
  const t1 = '2026-12-12T08:00:00.000Z';
  await ingest(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, [official()]), 'banking-discovery': okState('banking-discovery', t1, [discovery]) }, [fold(official(), discovery)]));
  assert.equal((await visible()).length, 1);

  // Run 2: only the discovery feed was due and the cron had no earlier snapshot, so it arrives alone.
  const t2 = '2026-12-12T08:15:00.000Z';
  await ingest(snap(t2, { 'banking-discovery': okState('banking-discovery', t2, [discovery]) }, [discovery]), ['banking-discovery']);
  let shown = await visible();
  assert.deepEqual(shown.map((row) => [row.source_id, row.provenance.map((entry) => entry.sourceId)]), [['ibps-crp', ['ibps-crp', 'banking-discovery']]]);
  assert.equal(new Date(shown[0].last_seen_at).toISOString(), t2, 'the discovery report keeps the notice listed');
  assert.deepEqual(await rows('select id from public.news_items where id = $1', [discovery.id]), [], 'no row for the article');

  // Run 3: the official page no longer lists the notice while Google News still does.
  const t3 = '2026-12-12T08:30:00.000Z';
  await ingest(snap(t3, { 'ibps-crp': okState('ibps-crp', t3, []), 'banking-discovery': okState('banking-discovery', t3, [discovery]) }, [discovery]));
  shown = await visible();
  assert.deepEqual(shown.map((row) => row.source_id), ['ibps-crp']);

  // An article stored on its own first, merged later, then seen alone again stays merged.
  const late = article('https://news.google.com/rss/articles/late?oc=5', 'IBPS RRB PO Result 2026 - Times of India');
  const result = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'https://www.ibps.in/rrb-po-result.pdf', title: 'IBPS RRB PO Result 2026', publishedAt: '2026-12-12T00:00:00.000Z', publishedPrecision: 'date' });
  const t4 = '2026-12-12T08:45:00.000Z';
  await ingest(snap(t4, { 'banking-discovery': okState('banking-discovery', t4, [late]) }, [late]), ['banking-discovery']);
  const t5 = '2026-12-12T09:00:00.000Z';
  await ingest(snap(t5, { 'ibps-crp': okState('ibps-crp', t5, [result]), 'banking-discovery': okState('banking-discovery', t5, [late]) }, [fold(result, late)]));
  const t6 = '2026-12-12T09:15:00.000Z';
  const summary = await ingest(snap(t6, { 'banking-discovery': okState('banking-discovery', t6, [late]) }, [late]), ['banking-discovery']);
  assert.equal(summary.items_new, 0);
  assert.deepEqual(await rows('select status, duplicate_of from public.news_items where id = $1', [late.id]), [{ status: 'merged', duplicate_of: result.id }]);
  assert.deepEqual((await visible()).map((row) => row.id).sort(), [official().id, result.id].sort());

  // Unfolding is still allowed once the official notice is retracted.
  await db.query(`update public.news_items set status = 'retracted' where id = $1`, [result.id]);
  const t7 = '2026-12-12T09:30:00.000Z';
  await ingest(snap(t7, { 'banking-discovery': okState('banking-discovery', t7, [late]) }, [late]), ['banking-discovery']);
  assert.deepEqual((await visible()).map((row) => row.id).sort(), [official().id, late.id].sort());
});

sqlTest('sql: two articles of one feed folded into one notice are both kept (supabase-2)', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const d1 = article('https://news.google.com/rss/articles/aaa?oc=5', 'IBPS RRB PO Result 2026 - Times of India');
  const d2 = article('https://news.google.com/rss/articles/bbb?oc=5', 'IBPS RRB PO Result 2026 - NDTV');
  const result = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'https://www.ibps.in/rrb-po-result.pdf', title: 'IBPS RRB PO Result 2026', publishedAt: '2026-12-12T00:00:00.000Z', publishedPrecision: 'date' });
  const t1 = '2026-12-12T08:00:00.000Z';
  await ingest(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, []), 'banking-discovery': okState('banking-discovery', t1, [d1, d2]) }, [d1, d2]));
  assert.equal((await visible()).length, 2);

  const t2 = '2026-12-12T08:30:00.000Z';
  const second = snap(t2, { 'ibps-crp': okState('ibps-crp', t2, [result]), 'banking-discovery': okState('banking-discovery', t2, [d1, d2]) }, [fold(result, d1, d2)]);
  const summary = await ingest(second);
  assert.equal(summary.items_merged, 2);
  const shown = await visible();
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].provenance.map((entry) => entry.url).sort(), [result.url, d1.url, d2.url].sort());
  assert.deepEqual(await rows(`select id, duplicate_of from public.news_items where status = 'merged' order by id`), [d1.id, d2.id].sort().map((id) => ({ id, duplicate_of: result.id })));

  const before = await rows('select count(*)::int as n from public.item_sources');
  await ingest(second);
  assert.deepEqual(await rows('select count(*)::int as n from public.item_sources'), before, 'replay adds nothing');
});

sqlTest('sql: other feeds’ reports of a folded article move with it', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const url = 'https://news.google.com/rss/articles/same?oc=5';
  const fromBanking = article(url, 'Interview call letter for CRP-SPL-XVI - IBPS');
  const fromNews = article(url, 'Interview call letter for CRP-SPL-XVI - IBPS', 'news-discovery');
  const t1 = '2026-12-12T08:00:00.000Z';
  await ingest(snap(t1, { 'banking-discovery': okState('banking-discovery', t1, [fromBanking]), 'news-discovery': okState('news-discovery', t1, [fromNews]) },
    [fold(fromBanking, fromNews)]));
  // The fold happens in a run where news-discovery was not due.
  const t2 = '2026-12-12T08:10:00.000Z';
  await ingest(snap(t2, { 'ibps-crp': okState('ibps-crp', t2, [official()]), 'banking-discovery': okState('banking-discovery', t2, [fromBanking]) },
    [fold(official(), fromBanking)]), ['ibps-crp', 'banking-discovery']);
  const shown = await visible();
  assert.equal(shown.length, 1);
  assert.deepEqual(shown[0].provenance.map((entry) => entry.sourceId).sort(), ['banking-discovery', 'ibps-crp', 'news-discovery']);
  assert.deepEqual(await rows('select status from public.news_items where id = $1', [fromBanking.id]), [{ status: 'merged' }]);
});

sqlTest('sql: active = false hides a source’s notices but keeps its status (supabase-5)', async (t) => {
  const { ingest, visible, as, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  const other = article('https://news.google.com/rss/articles/other?oc=5', 'SBI PO mains result');
  const nta = newsItem({ sourceId: 'nta-notices', category: 'other', url: 'https://nta.gov.in/n/1.pdf', title: 'UGC NET admit card', publishedAt: '2026-12-12T05:00:00.000Z', publishedPrecision: 'datetime' });
  const run = (at) => snap(at, {
    'ibps-crp': okState('ibps-crp', at, [official()]), 'banking-discovery': okState('banking-discovery', at, [discovery, other]), 'nta-notices': okState('nta-notices', at, [nta]),
  }, [fold(official(), discovery), other, nta]);
  await ingest(run('2026-12-12T08:00:00.000Z'));
  assert.equal((await visible()).length, 3);

  await db.query(`update public.sources set active = false where id = 'banking-discovery'`);
  await ingest(run('2026-12-12T08:15:00.000Z'));
  const shown = await visible();
  assert.deepEqual(shown.map((row) => row.source_id).sort(), ['ibps-crp', 'nta-notices']);
  assert.deepEqual(shown.find((row) => row.source_id === 'ibps-crp').provenance.map((entry) => entry.sourceId), ['ibps-crp']);
  const status = await as('anon', `select id, ok, active from public.api_source_status where id = 'banking-discovery'`);
  assert.deepEqual(status, [{ id: 'banking-discovery', ok: true, active: false }]);
  assert.equal((await as('anon', `select 1 from public.api_source_lag where source_id = 'banking-discovery'`)).length, 1);

  await db.query(`update public.sources set active = true where id = 'banking-discovery'`);
  assert.equal((await visible()).length, 3, 'turning it back on restores it');
});

sqlTest('sql: notices published before monitoring began are baseline (ingest-5 rule)', async (t) => {
  const { ingest, visible, as, rows } = await openDb(t);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const IST = 330 * 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const istMidnight = (ms) => Math.floor((ms + IST) / DAY) * DAY - IST;
  // Relative to the real clock: api_source_lag keeps 30 days of samples.
  const baseline = Math.floor(Date.now() / HOUR) * HOUR - 2 * DAY;
  const later = baseline + DAY;
  const notice = (name, publishedAt, precision) => newsItem({ sourceId: 'nta-notices', category: 'other', url: `https://nta.gov.in/n/${name}.pdf`, title: `Notice ${name}`, publishedAt, publishedPrecision: precision });
  const a = notice('a', iso(baseline - DAY), 'datetime');
  await ingest(snap(iso(baseline), { 'nta-notices': okState('nta-notices', iso(baseline), [a]) }, [a]));

  const items = [
    a,
    notice('older-time', iso(baseline - 3 * HOUR), 'datetime'),
    notice('older-day', iso(istMidnight(baseline) - DAY), 'date'),
    notice('same-day', iso(istMidnight(baseline)), 'date'),
    notice('new', iso(later - 10 * 60_000), 'datetime'),
  ];
  await ingest(snap(iso(later), { 'nta-notices': okState('nta-notices', iso(later), items) }, items));
  const flags = Object.fromEntries((await rows('select title, is_baseline from public.item_sources')).map((row) => [row.title, row.is_baseline]));
  assert.deepEqual(flags, { 'Notice a': true, 'Notice older-time': true, 'Notice older-day': true, 'Notice same-day': false, 'Notice new': false });
  const firstSeen = Object.fromEntries((await visible()).map((row) => [row.title, row.first_seen_at && new Date(row.first_seen_at).toISOString()]));
  assert.equal(firstSeen['Notice older-time'], null);
  assert.equal(firstSeen['Notice older-day'], null);
  assert.equal(firstSeen['Notice new'], iso(later));
  const lag = await as('anon', `select precision, sample_size::int as sample_size, p50_minutes from public.api_source_lag where source_id = 'nta-notices'`);
  assert.deepEqual(lag, [{ precision: 'datetime', sample_size: 1, p50_minutes: 10 }], 'only the notice published after monitoring began');
});

sqlTest('sql: a report folded in by title never sets the notice’s date or first-seen time', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const undated = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'https://www.ibps.in/po-2026-result.pdf', title: 'IBPS PO 2026 mains result' });
  const discovery = article('https://news.google.com/rss/articles/po?oc=5', 'IBPS PO 2026 mains result - NDTV');
  // Baseline runs before the article's 06:00 publication, so its later sighting is not baseline.
  const t0 = '2026-12-12T05:00:00.000Z';
  await ingest(snap(t0, { 'ibps-crp': okState('ibps-crp', t0, []), 'banking-discovery': okState('banking-discovery', t0, []) }, []));
  const t1 = '2026-12-12T08:00:00.000Z';
  await ingest(snap(t1, { 'banking-discovery': okState('banking-discovery', t1, [discovery]) }, [discovery]), ['banking-discovery']);
  const t2 = '2026-12-12T09:00:00.000Z';
  await ingest(snap(t2, { 'ibps-crp': okState('ibps-crp', t2, [undated]), 'banking-discovery': okState('banking-discovery', t2, [discovery]) }, [fold(undated, discovery)]));
  let [notice] = await visible();
  assert.equal(new Date(notice.first_seen_at).toISOString(), t2, 'the official item’s own first sighting, not the article’s');
  assert.deepEqual(notice.provenance.map((entry) => [entry.sourceId, entry.firstSeenAt && new Date(entry.firstSeenAt).toISOString()]),
    [['ibps-crp', t2], ['banking-discovery', t1]]);

  const t3 = '2026-12-12T09:15:00.000Z';
  await ingest(snap(t3, { 'banking-discovery': okState('banking-discovery', t3, [discovery]) }, [discovery]), ['banking-discovery']);
  [notice] = await visible();
  assert.equal(notice.published_at, null, 'the article’s date is not copied');
  assert.deepEqual(await rows('select count(*)::int as n from public.news_items'), [{ n: 2 }]);
});

sqlTest('sql: a source item without its own date gives no delay sample', async (t) => {
  const { ingest, as } = await openDb(t);
  const HOUR = 3_600_000;
  const iso = (ms) => new Date(ms).toISOString();
  const t0 = Math.floor(Date.now() / HOUR) * HOUR - 5 * HOUR;
  const url = 'https://www.ibps.in/shared-notice.pdf';
  const dated = newsItem({ sourceId: 'ibps-crp', category: 'banking', url, title: 'Shared notice 2026', publishedAt: iso(t0 + HOUR), publishedPrecision: 'datetime' });
  const plain = newsItem({ sourceId: 'ssc-nr', category: 'banking', url, title: 'Shared notice 2026' });
  await ingest(snap(iso(t0), { 'ibps-crp': okState('ibps-crp', iso(t0), []), 'ssc-nr': okState('ssc-nr', iso(t0), []) }, []));
  const t1 = t0 + 2 * HOUR;
  await ingest(snap(iso(t1), { 'ibps-crp': okState('ibps-crp', iso(t1), [dated]), 'ssc-nr': okState('ssc-nr', iso(t1), [plain]) }, [fold(dated, plain)]));
  const lag = Object.fromEntries((await as('anon', 'select source_id, precision, sample_size::int as n from public.api_source_lag'))
    .map((row) => [row.source_id, [row.precision, row.n]]));
  assert.deepEqual(lag['ibps-crp'], ['datetime', 1]);
  assert.deepEqual(lag['ssc-nr'], [null, 0], 'not measured against the other source’s date');
});

sqlTest('sql: one item that fails a check is skipped, the rest is written (security-3)', async (t) => {
  const { rpc, rows } = await openDb(t);
  const payload = buildIngestPayload(sampleSnapshot(), { sources: sqlRegistry });
  const broken = payload.items.find((item) => item.primary_source_id === 'nta-notices');
  broken.id = '0'.repeat(32);
  const summary = await rpc(payload);
  assert.equal(summary.items_received, 2);
  assert.equal(summary.items_new, 1);
  assert.equal(summary.items_rejected, 1);
  assert.deepEqual(summary.rejected, [{ id: '0'.repeat(32), sqlstate: '23514', constraint: 'news_items_id_is_url_hash' }]);
  assert.deepEqual(await rows('select primary_source_id from public.news_items'), [{ primary_source_id: 'ibps-crp' }]);
  const runs = Object.fromEntries((await rows('select source_id, items_new, items_rejected from public.ingestion_runs')).map((row) => [row.source_id, row]));
  assert.equal(Object.keys(runs).length, 4, 'every run is recorded');
  assert.deepEqual(runs['nta-notices'], { source_id: 'nta-notices', items_new: 0, items_rejected: 1 });
  assert.deepEqual(runs['ibps-crp'], { source_id: 'ibps-crp', items_new: 1, items_rejected: 0 });
});

sqlTest('sql: titles with NUL or unpaired surrogates no longer fail the whole payload (supabase-4)', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const t1 = '2026-12-12T08:00:00.000Z';
  const nul = newsItem({ sourceId: 'nta-notices', category: 'other', url: 'https://nta.gov.in/n/nul.pdf', title: 'Result\u0000 declared', publishedAt: '2026-12-12T05:00:00.000Z', publishedPrecision: 'datetime' });
  const lone = newsItem({ sourceId: 'nta-notices', category: 'other', url: 'https://nta.gov.in/n/lone.pdf', title: 'Admit card \uD83D out', publishedAt: '2026-12-12T05:00:00.000Z', publishedPrecision: 'datetime' });
  const good = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: OFFICIAL_URL, title: 'Interview call letter', publishedAt: '2026-12-12T05:00:00.000Z', publishedPrecision: 'datetime' });
  await ingest(snap(t1, { 'nta-notices': okState('nta-notices', t1, [nul, lone]), 'ibps-crp': okState('ibps-crp', t1, [good]) }, [nul, lone, good]));
  assert.deepEqual((await visible()).map((row) => row.title).sort(), ['Admit card � out', 'Interview call letter', 'Result declared']);
  assert.equal((await rows('select count(*)::int as n from public.ingestion_runs'))[0].n, 2);
});

sqlTest('sql: lookups by source_item_id alone have an index that leads with it', async (t) => {
  // Postgres before 18 (Supabase today) cannot seek on the primary key's second column.
  const { rows } = await openDb(t);
  const leading = await rows(`select c.relname from pg_index x
    join pg_class c on c.oid = x.indexrelid
    join pg_attribute a on a.attrelid = x.indrelid and a.attnum = x.indkey[0]
    where x.indrelid = 'public.item_sources'::regclass and a.attname = 'source_item_id'`);
  assert.deepEqual(leading, [{ relname: 'item_sources_source_item_idx' }]);
});

sqlTest('sql: an inactive official source does not hide the reports folded into its notices', async (t) => {
  const { ingest, visible, rows, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  const states = (at, ibps = okState('ibps-crp', at, [official()])) => ({ 'ibps-crp': ibps, 'banking-discovery': okState('banking-discovery', at, [discovery]) });
  const full = (at) => ingest(snap(at, states(at), [fold(official(), discovery)]));
  const alone = (at) => ingest(snap(at, { 'banking-discovery': okState('banking-discovery', at, [discovery]) }, [discovery]), ['banking-discovery']);
  const shown = async () => (await visible()).map((row) => [row.id, row.source_id, row.provenance.map((entry) => entry.sourceId)]);
  const articleOnly = [[discovery.id, 'banking-discovery', ['banking-discovery']]];
  const folded = [[official().id, 'ibps-crp', ['ibps-crp', 'banking-discovery']]];

  // Stored alone first, so the article's own row is merged into the notice (both lookups apply).
  await alone('2026-12-12T07:45:00.000Z');
  await full('2026-12-12T08:00:00.000Z');
  assert.deepEqual(await shown(), folded);
  await db.query(`update public.sources set active = false where id = 'ibps-crp'`);
  assert.deepEqual(await shown(), [], 'hidden with the notice until an ingest carries the article');

  // Not redirected to the hidden notice.
  await alone('2026-12-12T08:15:00.000Z');
  assert.deepEqual(await shown(), articleOnly);

  // The Worker folds it again; the database splits it off.
  let summary = await full('2026-12-12T08:30:00.000Z');
  assert.equal(summary.items_rejected, 0);
  assert.deepEqual(await shown(), articleOnly);

  // The official fetch failed and its carried-forward item holds only the article's report.
  const failed = { ...okState('ibps-crp', '2026-12-12T08:45:00.000Z', [official()]), ok: false, stale: true, error: 'timeout', httpStatus: null };
  summary = await ingest(snap('2026-12-12T08:45:00.000Z', states('2026-12-12T08:45:00.000Z', failed), [fold(official(), discovery)]));
  assert.equal(summary.items_received, 1);
  assert.equal(summary.items_rejected, 0, 'the emptied official item is dropped, not rejected');
  assert.deepEqual(await shown(), articleOnly);

  // Turned back on: the next run that carries both folds the article back, and it stays folded.
  await db.query(`update public.sources set active = true where id = 'ibps-crp'`);
  await full('2026-12-12T09:00:00.000Z');
  assert.deepEqual(await shown(), folded);
  assert.deepEqual(await rows('select status, duplicate_of from public.news_items where id = $1', [discovery.id]), [{ status: 'merged', duplicate_of: official().id }]);
  await alone('2026-12-12T09:15:00.000Z');
  assert.deepEqual(await shown(), folded);
});

sqlTest('sql: a folded report without a matching canonical URL stays with the inactive notice', async (t) => {
  const { ingest, rpc, rows, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  // An empty run registers the sources, so the deactivation below has a row to change.
  const t0 = '2026-12-12T07:00:00.000Z';
  await ingest(snap(t0, { 'ibps-crp': okState('ibps-crp', t0, []) }, []));
  await db.query(`update public.sources set active = false where id = 'ibps-crp'`);
  const t1 = '2026-12-12T08:00:00.000Z';
  // Its only sighting is from the inactive source.
  const lone = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'https://www.ibps.in/crp/other.pdf', title: 'IBPS CRP notice 2026' });
  const payload = buildIngestPayload(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, [official(), lone]), 'banking-discovery': okState('banking-discovery', t1, [discovery]) },
    [fold(official(), discovery), lone]), { sources: sqlRegistry });
  payload.items[0].observations[1].raw.canonicalUrl = null;
  const summary = await rpc(payload);
  assert.equal(summary.items_rejected, 0);
  assert.deepEqual(await rows('select item_id from public.item_sources where item_id <> $1 order by source_id', [lone.id]), [{ item_id: official().id }, { item_id: official().id }]);
  const [row] = await rows('select first_seen_at, last_seen_at from public.news_items where id = $1', [lone.id]);
  assert.equal(row.last_seen_at.toISOString(), t1, 'stored, with last_seen_at no later than its first sighting');
  assert.equal(row.first_seen_at.toISOString(), t1);
});

sqlTest('sql: an inactive source’s sightings keep no notice listed', async (t) => {
  const { ingest, as, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  const t1 = '2026-12-01T08:00:00.000Z';
  await ingest(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, [official()]), 'banking-discovery': okState('banking-discovery', t1, [discovery]) }, [fold(official(), discovery)]));
  await db.query(`update public.sources set active = false where id = 'banking-discovery'`);
  // Ten days later the official page no longer lists the notice; the inactive feed still does.
  const t2 = '2026-12-11T08:00:00.000Z';
  await ingest(snap(t2, { 'ibps-crp': okState('ibps-crp', t2, []), 'banking-discovery': okState('banking-discovery', t2, [discovery]) }, [discovery]));
  const listed = await as('anon', 'select id, last_seen_at from public.api_news_items');
  assert.deepEqual(listed.map((row) => [row.id, new Date(row.last_seen_at).toISOString()]), [[official().id, t1]]);
  // The Worker's STALE_SOURCE_MAX_HOURS filter (72 h).
  const cutoff = new Date(Date.parse(t2) - 72 * 3_600_000).toISOString();
  assert.deepEqual(await as('anon', 'select id from public.api_news_items where last_seen_at >= $1', [cutoff]), []);
});

sqlTest('sql: an item whose second observation fails leaves no counts behind (security-3)', async (t) => {
  const { rpc, rows } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  const t1 = '2026-12-12T08:00:00.000Z';
  const payload = buildIngestPayload(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, [official()]), 'banking-discovery': okState('banking-discovery', t1, [discovery]) },
    [fold(official(), discovery)]), { sources: sqlRegistry });
  assert.deepEqual(payload.items[0].observations.map((o) => o.source_id), ['ibps-crp', 'banking-discovery']);
  payload.items[0].observations[1].url = 'ftp://bad';
  const summary = await rpc(payload);
  assert.equal(summary.items_new, 0);
  assert.equal(summary.items_rejected, 1);
  assert.deepEqual(summary.rejected, [{ id: official().id, sqlstate: '23514', constraint: 'item_sources_url_check' }]);
  assert.deepEqual(await rows('select source_id, items_new, items_updated, items_rejected from public.ingestion_runs order by source_id'), [
    { source_id: 'banking-discovery', items_new: 0, items_updated: 0, items_rejected: 1 },
    { source_id: 'ibps-crp', items_new: 0, items_updated: 0, items_rejected: 1 },
  ]);
  assert.deepEqual(await rows('select (select count(*) from public.news_items)::int as items, (select count(*) from public.item_sources)::int as observations'), [{ items: 0, observations: 0 }]);
});

sqlTest('sql: a merged article whose report sits on a retracted notice returns to its duplicate_of notice', async (t) => {
  const { ingest, visible, rows, db } = await openDb(t);
  const discovery = article('https://news.google.com/rss/articles/abc?oc=5', 'Interview call letter for CRP-SPL-XVI - IBPS');
  const revised = newsItem({ sourceId: 'ibps-crp', category: 'banking', url: 'https://www.ibps.in/crp/interview-call-letter-revised.pdf', title: 'Interview call letter for CRP-SPL-XVI (revised)', publishedAt: '2026-12-12T00:00:00.000Z', publishedPrecision: 'date' });
  const both = (at, notice) => snap(at, { 'ibps-crp': okState('ibps-crp', at, [notice]), 'banking-discovery': okState('banking-discovery', at, [discovery]) }, [fold(notice, discovery)]);
  const alone = (at) => ingest(snap(at, { 'banking-discovery': okState('banking-discovery', at, [discovery]) }, [discovery]), ['banking-discovery']);

  await alone('2026-12-12T08:00:00.000Z');
  await ingest(both('2026-12-12T08:15:00.000Z', official()));
  // Another official notice claims the report; the article's own row still points at the first.
  await ingest(both('2026-12-12T08:30:00.000Z', revised));
  assert.deepEqual(await rows('select status, duplicate_of from public.news_items where id = $1', [discovery.id]), [{ status: 'merged', duplicate_of: official().id }]);
  await db.query(`update public.news_items set status = 'retracted' where id = $1`, [revised.id]);

  const summary = await alone('2026-12-12T08:45:00.000Z');
  assert.equal(summary.items_new, 0);
  assert.deepEqual((await visible()).map((row) => [row.id, row.provenance.map((entry) => entry.sourceId)]), [[official().id, ['ibps-crp', 'banking-discovery']]]);
  assert.deepEqual(await rows('select status, duplicate_of from public.news_items where id = $1', [discovery.id]), [{ status: 'merged', duplicate_of: official().id }]);
});

sqlTest('sql: a redirected article’s own row hands its other reports to the notice', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const url = 'https://news.google.com/rss/articles/same?oc=5';
  const fromBanking = article(url, 'Interview call letter for CRP-SPL-XVI - IBPS');
  const fromNews = article(url, 'Interview call letter for CRP-SPL-XVI - IBPS', 'news-discovery');
  const t1 = '2026-12-12T08:00:00.000Z';
  await ingest(snap(t1, { 'news-discovery': okState('news-discovery', t1, [fromNews]) }, [fromNews]), ['news-discovery']);
  // banking-discovery reports the article for the first time, folded; news-discovery is not due.
  const t2 = '2026-12-12T08:10:00.000Z';
  await ingest(snap(t2, { 'ibps-crp': okState('ibps-crp', t2, [official()]), 'banking-discovery': okState('banking-discovery', t2, [fromBanking]) },
    [fold(official(), fromBanking)]), ['ibps-crp', 'banking-discovery']);
  assert.equal((await visible()).length, 2, 'the article’s own row still holds the news-discovery report');

  const t3 = '2026-12-12T08:20:00.000Z';
  const summary = await ingest(snap(t3, { 'banking-discovery': okState('banking-discovery', t3, [fromBanking]) }, [fromBanking]), ['banking-discovery']);
  assert.equal(summary.items_merged, 1);
  const shown = await visible();
  assert.deepEqual(shown.map((row) => row.id), [official().id]);
  assert.deepEqual(shown[0].provenance.map((entry) => entry.sourceId).sort(), ['banking-discovery', 'ibps-crp', 'news-discovery']);
  assert.deepEqual(await rows('select status, duplicate_of from public.news_items where id = $1', [fromBanking.id]), [{ status: 'merged', duplicate_of: official().id }]);
});

sqlTest('sql: an undated observation is judged by its own run, never by the notice’s date', async (t) => {
  const { ingest, visible, rows } = await openDb(t);
  const t0 = '2026-12-12T05:00:00.000Z';
  const t1 = '2026-12-12T07:00:00.000Z';
  const url = 'https://www.ibps.in/shared-notice.pdf';
  // The notice's date is a day before both sources' first successful run.
  const dated = newsItem({ sourceId: 'ibps-crp', category: 'banking', url, title: 'Shared notice 2026', publishedAt: '2026-12-11T05:00:00.000Z', publishedPrecision: 'datetime' });
  const plain = newsItem({ sourceId: 'ssc-nr', category: 'banking', url, title: 'Shared notice 2026' });
  await ingest(snap(t0, { 'ibps-crp': okState('ibps-crp', t0, []), 'ssc-nr': okState('ssc-nr', t0, []) }, []));
  await ingest(snap(t1, { 'ibps-crp': okState('ibps-crp', t1, [dated]), 'ssc-nr': okState('ssc-nr', t1, [plain]) }, [fold(dated, plain)]));
  assert.deepEqual(await rows('select source_id, is_baseline from public.item_sources order by source_id'), [
    { source_id: 'ibps-crp', is_baseline: true }, { source_id: 'ssc-nr', is_baseline: false },
  ]);
  assert.equal(publishedBeforeBaseline(plain, t0), false, 'the live pipeline leaves it un-baselined too');
  const [notice] = await visible();
  assert.equal(notice.first_seen_at, null);
  assert.deepEqual(notice.provenance.map((entry) => [entry.sourceId, entry.firstSeenAt && new Date(entry.firstSeenAt).toISOString()]), [['ibps-crp', null], ['ssc-nr', t1]]);
});
