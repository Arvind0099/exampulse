import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalizeUrl, itemId, normalizeItem, normalizeTitle, validateRawItem } from '../src/ingest/normalize.js';
import { mergeSourceItems } from '../src/ingest/merge.js';
import { computeSourceLag, percentile } from '../src/ingest/lag.js';
import { runIngestion, publicSourceStatus, publicLag, hasUsableData } from '../src/ingest/pipeline.js';
import { snapshotKey, loadSnapshot, saveSnapshot, clearMemorySnapshots } from '../src/ingest/store.js';
import { stripTags } from '../src/adapters/util.js';

const quiet = () => {};
const noSleep = async () => {};

const makeSource = (id, extra = {}) => ({
  id,
  name: `Source ${id}`,
  category: 'ssc',
  type: 'official',
  format: 'json',
  url: `https://${id}.example/list`,
  officialSite: `https://${id}.example`,
  verified: false,
  pollMinutes: 5,
  parse: (body) => JSON.parse(body),
  ...extra,
});

const item = (title, url, publishedAt = null, publishedPrecision = publishedAt ? 'datetime' : null, extra = {}) => ({ title, url, publishedAt, publishedPrecision, ...extra });

// Routes requests by URL. Each handler receives (init, callNumber) and returns a Response.
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {} });
    const handler = routes[url];
    if (!handler) throw new TypeError('fetch failed');
    const count = calls.filter((c) => c.url === url).length;
    return handler(init, count);
  };
  fn.calls = calls;
  return fn;
}

const json = (value, headers = {}) => new Response(JSON.stringify(value), { status: 200, headers });

function clockAt(iso) {
  let ms = Date.parse(iso);
  const now = () => new Date(ms);
  now.set = (value) => { ms = Date.parse(value); };
  now.advanceHours = (hours) => { ms += hours * 3_600_000; };
  return now;
}

const run = (options) => runIngestion({ log: quiet, sleep: noSleep, ...options });

// ── normalize ───────────────────────────────────────────────────────────────

test('canonicalizeUrl lower-cases scheme/host and drops default port, fragment and tracking params', () => {
  assert.equal(
    canonicalizeUrl('HTTPS://Example.COM:443/A/b?utm_source=x&id=5&fbclid=1&gclid=2&mc_cid=3#frag'),
    'https://example.com/A/b?id=5',
  );
  assert.equal(canonicalizeUrl('http://x.org:80/'), 'http://x.org/');
  assert.equal(canonicalizeUrl('http://x.org:8080/p?'), 'http://x.org:8080/p');
  assert.equal(canonicalizeUrl('https://x.org/p?a=%20b&UTM_Medium=y'), 'https://x.org/p?a=%20b');
  assert.equal(canonicalizeUrl('javascript:alert(1)'), null);
  assert.equal(canonicalizeUrl('not a url'), null);
});

test('itemId is the first 32 hex chars of SHA-256 of the canonical URL', async () => {
  const url = 'https://nta.gov.in/notices/abc/';
  const expected = createHash('sha256').update(url).digest('hex').slice(0, 32);
  assert.equal(await itemId(url), expected);
  assert.equal(await itemId(url), expected);
  assert.notEqual(await itemId('https://nta.gov.in/notices/abd/'), expected);
});

test('RawItem.key: one notice per key across boards, a new date under an old link is a new item', async () => {
  const boardA = makeSource('rrb-a', { category: 'rrb' });
  const boardB = makeSource('rrb-b', { category: 'rrb' });
  const keyed = (loc, day) => item('CEN 06/2026: Notification', `https://rrb.example/getdata?loc=${loc}&cenum=06/2026#${day}`,
    `${day}T00:00:00+05:30`, 'date', { key: `06/2026|Notification|${day}` });
  let days = ['2026-12-10'];
  const listing = (loc) => () => json(days.map((day) => keyed(loc, day)));
  const fetchImpl = fakeFetch({ [boardA.url]: listing('a'), [boardB.url]: listing('b') });
  const now = clockAt('2026-12-12T08:00:00.000Z');

  const first = await run({ sources: [boardA, boardB], fetchImpl, now });
  assert.equal(first.items.length, 1, 'the national entry listed by both boards is one notice');
  const [notice] = first.items;
  assert.equal(notice.canonicalUrl, 'https://rrb.example/#notice=06%2F2026%7CNotification%7C2026-12-10');
  assert.equal(notice.id, createHash('sha256').update(notice.canonicalUrl).digest('hex').slice(0, 32), 'id still hashes canonicalUrl');
  assert.equal(notice.url, 'https://rrb.example/getdata?loc=a&cenum=06/2026#2026-12-10', 'link from the first board in registry order');
  assert.deepEqual(notice.provenance.map((entry) => entry.sourceId), ['rrb-a', 'rrb-b']);

  days = ['2026-12-12', '2026-12-10'];
  now.set('2026-12-12T09:00:00.000Z');
  const second = await run({ sources: [boardA, boardB], fetchImpl, now, previous: first });
  assert.equal(second.items.length, 2, 'a later entry under the same link is a separate notice');
  const fresh = second.items.find((entry) => entry.publishedAt === '2026-12-11T18:30:00.000Z');
  assert.equal(fresh.firstSeenAt, '2026-12-12T09:00:00.000Z', 'the new entry gets its own first-seen time');
  assert.equal(second.items.find((entry) => entry.id === notice.id).firstSeenAt, null, 'the baseline entry stays baseline');
});

test('normalizeTitle strips punctuation and an aggregator publisher suffix', () => {
  assert.equal(normalizeTitle('SSC CGL 2026: Notice!'), 'ssc cgl 2026 notice');
  assert.equal(normalizeTitle('SSC CGL 2026 Notice - Times of India', { stripPublisher: true }), 'ssc cgl 2026 notice');
  assert.equal(normalizeTitle('Result - Tier 1 - Example News', { stripPublisher: true }), 'result tier 1');
});

test('validateRawItem rejects contract violations and coerces precision', () => {
  assert.equal(validateRawItem(item('', 'https://a.example/x')), null);
  assert.equal(validateRawItem(item('T', 'javascript:alert(1)')), null);
  assert.equal(validateRawItem(item('T', 'https://a.example/x', 'Dec 11 2026')), null);
  assert.equal(validateRawItem({ ...item('T', 'https://a.example/x', '2026-12-11T10:00:00Z'), publishedPrecision: 'hour' }), null);
  assert.equal(validateRawItem({ title: 'T', url: 'https://a.example/x', publishedAt: '2026-12-11T10:00:00Z' }).publishedPrecision, 'datetime');
  assert.equal(validateRawItem({ title: 'T', url: 'https://a.example/x', publishedAt: null, publishedPrecision: 'date' }).publishedPrecision, null);
  assert.equal(validateRawItem(item('  A \n title ', 'https://a.example/x')).title, 'A title');
});

test('validateRawItem removes control characters and never leaves a lone surrogate', async () => {
  const url = 'https://a.example/x';
  const valid = validateRawItem({ title: 'SSC CGL\u0000 notice\u0007 2026', url, exam: 'CGL\u0000', noticeType: 'Result \uD83D', key: 'k\uDC00' });
  assert.equal(valid.title, 'SSC CGL notice 2026');
  assert.equal(valid.exam, 'CGL');
  assert.equal(valid.noticeType, 'Result �');
  assert.equal(valid.key, 'k�');
  assert.equal(validateRawItem({ title: '\u0000\u0001', url }), null, 'a title of only control characters is empty');

  // An emoji straddling the 500-unit limit is dropped whole instead of being split.
  const cut = validateRawItem({ title: `${'a'.repeat(499)}\u{1F600}b`, url }).title;
  assert.equal(cut, 'a'.repeat(499));
  const label = validateRawItem({ title: 'T', url, exam: `${'e'.repeat(199)}\u{1F600}` }).exam;
  assert.ok(label.isWellFormed());

  const serialized = JSON.stringify(valid);
  assert.ok(!/\\u0000|\\ud[89a-f][0-9a-f]{2}/i.test(serialized), 'JSON has no NUL or lone-surrogate escapes');
  // encodeURIComponent throws URIError on a lone surrogate, which would fail the whole source.
  const keyed = await normalizeItem(validateRawItem({ title: 'T', url, key: 'CEN \uD83D' }), makeSource('rrb'));
  assert.equal(keyed.canonicalUrl, 'https://a.example/#notice=CEN%20%EF%BF%BD');
});

test('validateRawItem rejects impossible calendar dates and drops implausible ones', () => {
  const url = 'https://a.example/x';
  assert.equal(validateRawItem(item('T', url, '2026-02-31T00:00:00Z')), null, 'no rollover to 3 March');
  assert.equal(validateRawItem(item('T', url, '2026-12-11T24:00:00Z')), null, 'no rollover to the next day');
  assert.equal(validateRawItem(item('T', url, '2026-13-01T00:00:00Z')), null);
  assert.equal(validateRawItem(item('T', url, '2028-02-29T00:00:00+05:30', 'date')).publishedAt, '2028-02-28T18:30:00.000Z', 'leap day');
  assert.equal(validateRawItem(item('T', url, '2027-02-29T00:00:00Z')), null);

  const ancient = validateRawItem(item('T', url, '0001-01-01T00:00:00Z'));
  assert.deepEqual([ancient.title, ancient.publishedAt, ancient.publishedPrecision], ['T', null, null], 'kept, undated');

  const fetchedAt = '2026-12-12T10:00:00.000Z';
  const typo = validateRawItem(item('T', url, '2062-12-11T18:30:00.000Z', 'date'), { fetchedAt });
  assert.deepEqual([typo.title, typo.publishedAt, typo.publishedPrecision], ['T', null, null]);
  const tomorrow = validateRawItem(item('T', url, '2026-12-12T18:30:00.000Z', 'date'), { fetchedAt });
  assert.equal(tomorrow.publishedAt, '2026-12-12T18:30:00.000Z', 'a notice dated tomorrow in IST is plausible');
});

test('a far-future publication date is dropped during ingestion so it cannot pin the item to the top', async () => {
  const source = makeSource('a');
  const fetchImpl = fakeFetch({
    [source.url]: () => json([
      item('Typo year', 'https://a.example/typo', '2062-12-11T18:30:00.000Z', 'date'),
      item('Today', 'https://a.example/today', '2026-12-12T09:00:00.000Z'),
    ]),
  });
  const snap = await run({ sources: [source], fetchImpl, now: clockAt('2026-12-12T10:00:00.000Z') });
  assert.deepEqual(snap.items.map((i) => [i.title, i.publishedAt]), [['Today', '2026-12-12T09:00:00.000Z'], ['Typo year', null]]);
});

// ── merge ───────────────────────────────────────────────────────────────────

async function sourceItems(source, raws, firstSeenAt = null) {
  const { normalizeItem } = await import('../src/ingest/normalize.js');
  const out = [];
  for (const raw of raws) {
    const normalized = await normalizeItem(validateRawItem(raw), source);
    out.push({ ...normalized, firstSeenAt, provenance: [{ ...normalized.provenance[0], firstSeenAt }] });
  }
  return out;
}

test('dedupes by canonical URL across sources and keeps provenance', async () => {
  const a = makeSource('a');
  const b = makeSource('b');
  const merged = mergeSourceItems([
    { order: 0, items: await sourceItems(a, [item('Notice A', 'https://ssc.example/n1')]) },
    { order: 1, items: await sourceItems(b, [item('Notice A (copy)', 'https://SSC.example/n1?utm_source=feed')]) },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sourceId, 'a');
  assert.equal(merged[0].title, 'Notice A');
  assert.deepEqual(merged[0].provenance.map((p) => p.sourceId), ['a', 'b']);
});

test('folds a discovery item into the official item with the same normalized title', async () => {
  const discovery = makeSource('disc', { type: 'discovery' });
  const official = makeSource('off');
  const otherCategory = makeSource('bank', { category: 'banking' });
  const merged = mergeSourceItems([
    // Discovery listed first in registry order: the official item must still be primary.
    { order: 0, items: await sourceItems(discovery, [item('SSC CGL 2026 Notice - Times of India', 'https://news.example/r/1', '2026-12-11T09:00:00.000Z')]) },
    { order: 1, items: await sourceItems(official, [item('SSC CGL 2026 notice', 'https://ssc.example/cgl.pdf', '2026-12-10T18:30:00.000Z', 'date')]) },
    { order: 2, items: await sourceItems(otherCategory, [item('SSC CGL 2026 notice', 'https://bank.example/x')]) },
  ]);
  assert.equal(merged.length, 2, 'different category is not folded');
  const cgl = merged.find((m) => m.category === 'ssc');
  assert.equal(cgl.sourceId, 'off');
  assert.equal(cgl.sourceType, 'official');
  assert.equal(cgl.url, 'https://ssc.example/cgl.pdf');
  assert.equal(cgl.publishedPrecision, 'date', 'primary date wins even when another member has a time');
  assert.deepEqual(cgl.provenance.map((p) => [p.sourceId, p.sourceType]), [['disc', 'discovery'], ['off', 'official']]);
});

test('uses a member date when the primary has none, preferring datetime', async () => {
  const official = makeSource('off');
  const other = makeSource('other');
  const merged = mergeSourceItems([
    { order: 0, items: await sourceItems(official, [item('X', 'https://s.example/x')]) },
    { order: 1, items: await sourceItems(other, [item('X', 'https://s.example/x', '2026-12-11T04:00:00.000Z')]) },
  ]);
  assert.equal(merged[0].publishedAt, '2026-12-11T04:00:00.000Z');
  assert.equal(merged[0].publishedPrecision, 'datetime');
});

test('generic titles, titles shared by two official notices, and distant dates are not folded', async () => {
  const discovery = makeSource('disc', { type: 'discovery' });
  const official = makeSource('off');
  const merged = mergeSourceItems([
    {
      order: 0,
      items: [
        ...(await sourceItems(official, [item('Notice', 'https://ssc.example/notice')], '2026-12-12T08:00:00.000Z')),
        ...(await sourceItems(official, [
          item('CEN 06/2026: Notification', 'https://ssc.example/cen-a', '2026-12-11T18:30:00.000Z', 'date'),
          item('CEN 06/2026: Notification', 'https://ssc.example/cen-b', '2026-10-14T18:30:00.000Z', 'date'),
          item('SSC CGL 2026 notice', 'https://ssc.example/cgl', '2026-12-10T18:30:00.000Z', 'date'),
        ])),
      ],
    },
    {
      order: 1,
      items: await sourceItems(discovery, [
        item('NOTICE - SSC', 'https://news.example/generic', '2025-03-04T00:00:00.000Z'),
        item('CEN 06/2026 Notification - Example News', 'https://news.example/cen', '2026-12-12T03:00:00.000Z'),
        item('SSC CGL 2026 Notice - Example News', 'https://news.example/cgl-old', '2026-11-01T00:00:00.000Z'),
      ], '2026-11-01T00:00:00.000Z'),
    },
  ]);
  assert.equal(merged.length, 7, 'nothing folded');
  const notice = merged.find((m) => m.title === 'Notice');
  assert.equal(notice.publishedAt, null, 'the generic official item keeps its own (missing) date');
  assert.equal(notice.firstSeenAt, '2026-12-12T08:00:00.000Z');
  assert.deepEqual(notice.provenance.map((p) => p.sourceId), ['off']);
});

test('a title fold adds provenance only: date, labels and first-seen time stay the official item\'s', async () => {
  const discovery = makeSource('disc', { type: 'discovery' });
  const official = makeSource('off');
  const merged = mergeSourceItems([
    { order: 0, items: await sourceItems(official, [item('SSC CGL 2026 notice', 'https://ssc.example/cgl.pdf')], '2026-12-12T08:00:00.000Z') },
    {
      order: 1,
      items: await sourceItems(discovery, [
        item('SSC CGL 2026 Notice - Times of India', 'https://news.example/r/1', '2026-12-11T09:00:00.000Z', 'datetime', { exam: 'CGL', noticeType: 'News' }),
      ]),
    },
  ]);
  assert.equal(merged.length, 1);
  const [cgl] = merged;
  assert.equal(cgl.sourceId, 'off');
  assert.equal(cgl.publishedAt, null, 'no date borrowed from a title match');
  assert.equal(cgl.publishedPrecision, null);
  assert.equal(cgl.firstSeenAt, '2026-12-12T08:00:00.000Z', 'a baseline discovery copy does not null the official first-seen time');
  assert.equal(cgl.exam, null);
  assert.equal(cgl.noticeType, null);
  assert.deepEqual(cgl.provenance.map((p) => [p.sourceId, p.firstSeenAt]), [['off', '2026-12-12T08:00:00.000Z'], ['disc', null]]);
});

test('sorts by publishedAt desc (nulls last), then firstSeenAt desc, then title', async () => {
  const s = makeSource('s');
  const items = [
    ...(await sourceItems(s, [item('No date B', 'https://s.example/b')], '2026-12-12T01:00:00.000Z')),
    ...(await sourceItems(s, [item('No date A', 'https://s.example/a')], '2026-12-12T02:00:00.000Z')),
    ...(await sourceItems(s, [item('Date only', 'https://s.example/d', '2026-12-10T18:30:00.000Z', 'date')])),
    ...(await sourceItems(s, [item('Timed', 'https://s.example/t', '2026-12-11T10:00:00.000Z')])),
    ...(await sourceItems(s, [item('Same date Z', 'https://s.example/z', '2026-12-10T18:30:00.000Z', 'date')])),
  ];
  const merged = mergeSourceItems([{ order: 0, items }]);
  assert.deepEqual(merged.map((m) => m.title), ['Timed', 'Date only', 'Same date Z', 'No date A', 'No date B']);
});

// ── runIngestion ────────────────────────────────────────────────────────────

test('baseline run leaves firstSeenAt null; later runs stamp only new items', async () => {
  const source = makeSource('a');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  let list = [item('Old', 'https://a.example/old', '2026-12-01T00:00:00.000Z')];
  const fetchImpl = fakeFetch({ [source.url]: () => json(list) });

  const first = await run({ sources: [source], now, fetchImpl });
  assert.equal(first.items[0].firstSeenAt, null);
  assert.equal(first.sources.a.baselineAt, '2026-12-12T10:00:00.000Z');
  assert.equal(first.lastSuccessfulIngestAt, first.ingestedAt);

  now.set('2026-12-12T10:10:00.000Z');
  list = [item('New', 'https://a.example/new', '2026-12-12T10:02:00.000Z'), ...list];
  const second = await run({ sources: [source], now, fetchImpl, previous: first });
  const byTitle = Object.fromEntries(second.items.map((i) => [i.title, i]));
  assert.equal(byTitle.Old.firstSeenAt, null);
  assert.equal(byTitle.New.firstSeenAt, '2026-12-12T10:10:00.000Z');
  assert.equal(byTitle.New.provenance[0].firstSeenAt, '2026-12-12T10:10:00.000Z');
  assert.equal(second.sources.a.baselineAt, '2026-12-12T10:00:00.000Z');

  now.set('2026-12-12T10:20:00.000Z');
  const third = await run({ sources: [source], now, fetchImpl, previous: second });
  assert.equal(third.items.find((i) => i.title === 'New').firstSeenAt, '2026-12-12T10:10:00.000Z');
  assert.deepEqual(third.lag.a, { precision: 'datetime', sampleSize: 1, p50Minutes: 8, p95Minutes: 8, windowDays: 30 });
});

test('an item that drops off the listing and returns keeps its first-seen time', async () => {
  const source = makeSource('a');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  let list = [item('Base', 'https://a.example/base')];
  const fetchImpl = fakeFetch({ [source.url]: () => json(list) });
  let snap = await run({ sources: [source], now, fetchImpl });
  now.set('2026-12-12T11:00:00.000Z');
  list = [item('Base', 'https://a.example/base'), item('Later', 'https://a.example/later')];
  snap = await run({ sources: [source], now, fetchImpl, previous: snap });
  now.set('2026-12-12T12:00:00.000Z');
  list = [item('Base', 'https://a.example/base')];
  snap = await run({ sources: [source], now, fetchImpl, previous: snap });
  now.set('2026-12-12T13:00:00.000Z');
  list = [item('Base', 'https://a.example/base'), item('Later', 'https://a.example/later')];
  snap = await run({ sources: [source], now, fetchImpl, previous: snap });
  assert.equal(snap.items.find((i) => i.title === 'Later').firstSeenAt, '2026-12-12T11:00:00.000Z');
  assert.equal(snap.items.find((i) => i.title === 'Base').firstSeenAt, null);
});

test('a newly seen item published before the baseline counts as baseline, not as delay', async () => {
  // Adapters cap their output, so a notice listed at baseline can enter the window later.
  const source = makeSource('a');
  const now = clockAt('2026-12-12T10:00:00.000Z'); // 15:30 IST on 12 Dec
  let list = [item('Base', 'https://a.example/base', '2026-12-01T00:00:00.000Z')];
  const fetchImpl = fakeFetch({ [source.url]: () => json(list) });
  const first = await run({ sources: [source], now, fetchImpl });

  now.set('2026-12-12T11:00:00.000Z');
  list = [
    ...list,
    item('Old opening', 'https://a.example/old', '2026-08-01T00:00:00.000Z'),
    item('Just before', 'https://a.example/before', '2026-12-12T09:59:00.000Z'),
    item('Yesterday IST', 'https://a.example/yesterday', '2026-12-10T18:30:00.000Z', 'date'),
    item('Today IST', 'https://a.example/today', '2026-12-11T18:30:00.000Z', 'date'),
    item('Fresh', 'https://a.example/fresh', '2026-12-12T10:30:00.000Z'),
    item('Undated', 'https://a.example/undated'),
  ];
  const second = await run({ sources: [source], now, fetchImpl, previous: first });
  const seen = Object.fromEntries(second.items.map((i) => [i.title, i.firstSeenAt]));
  assert.deepEqual(seen, {
    Base: null,
    'Old opening': null,
    'Just before': null,
    'Yesterday IST': null,
    'Today IST': '2026-12-12T11:00:00.000Z',
    Fresh: '2026-12-12T11:00:00.000Z',
    Undated: '2026-12-12T11:00:00.000Z',
  });
  assert.deepEqual(second.lag.a, { precision: 'datetime', sampleSize: 1, p50Minutes: 30, p95Minutes: 30, windowDays: 30 });
});

test('sends validators and reuses items on 304', async () => {
  const source = makeSource('a');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  const fetchImpl = fakeFetch({
    [source.url]: (init, count) => (count === 1
      ? json([item('One', 'https://a.example/1')], { etag: '"v1"', 'last-modified': 'Sat, 12 Dec 2026 09:00:00 GMT' })
      : new Response(null, { status: 304 })),
  });
  const first = await run({ sources: [source], now, fetchImpl });
  now.set('2026-12-12T10:05:00.000Z');
  const second = await run({ sources: [source], now, fetchImpl, previous: first });
  const headers = fetchImpl.calls[1].headers;
  assert.equal(headers['if-none-match'], '"v1"');
  assert.equal(headers['if-modified-since'], 'Sat, 12 Dec 2026 09:00:00 GMT');
  assert.equal(headers['user-agent'], 'ExamNewsWorker/0.2 (+exam notice aggregator)');
  const state = second.sources.a;
  assert.equal(state.ok, true);
  assert.equal(state.notModified, true);
  assert.equal(state.etag, '"v1"');
  assert.equal(state.lastSuccessAt, '2026-12-12T10:05:00.000Z');
  assert.deepEqual(second.items.map((i) => i.title), ['One']);
  assert.equal(second.lastSuccessfulIngestAt, second.ingestedAt);
});

test('validators are only sent while the URL, source metadata and adapter version are unchanged', async () => {
  const v1 = makeSource('a', { version: '1', parse: (body) => JSON.parse(body).map((raw) => ({ ...raw, title: 'garbled' })) });
  const moved = 'https://a.example/new-list';
  const listing = (init) => (init.headers['if-none-match']
    ? new Response(null, { status: 304 })
    : json([item('One', 'https://a.example/1')], { etag: '"v1"', 'last-modified': 'Sat, 12 Dec 2026 09:00:00 GMT' }));
  const fetchImpl = fakeFetch({ [v1.url]: listing, [moved]: listing });
  const now = clockAt('2026-12-12T10:00:00.000Z');
  const headersOf = (call) => [call.headers['if-none-match'] ?? null, call.headers['if-modified-since'] ?? null];

  const first = await run({ sources: [v1], now, fetchImpl });
  assert.equal(first.items[0].title, 'garbled');

  // A fixed parser under a new version and name: full GET and re-parse, not a 304 of the old items.
  const v2 = { ...v1, version: '2', name: 'Renamed', parse: (body) => JSON.parse(body) };
  const second = await run({ sources: [v2], now, fetchImpl, previous: first });
  assert.deepEqual(headersOf(fetchImpl.calls[1]), [null, null]);
  assert.equal(second.sources.a.notModified, false);
  assert.deepEqual(second.items.map((i) => [i.title, i.source]), [['One', 'Renamed']]);
  assert.equal(second.items[0].id, first.items[0].id, 'ids, and so first-seen history, are unchanged');

  const third = await run({ sources: [v2], now, fetchImpl, previous: second });
  assert.deepEqual(headersOf(fetchImpl.calls[2]), ['"v1"', 'Sat, 12 Dec 2026 09:00:00 GMT'], 'unchanged source: validators sent');
  assert.equal(third.sources.a.notModified, true);

  await run({ sources: [{ ...v2, url: moved }], now, fetchImpl, previous: third });
  assert.deepEqual(headersOf(fetchImpl.calls[3]), [null, null], 'a new URL never gets the old URL\'s validators');

  const { validatorKey, ...legacyState } = third.sources.a;
  await run({ sources: [v2], now, fetchImpl, previous: { ...third, sources: { a: legacyState } } });
  assert.deepEqual(headersOf(fetchImpl.calls[4]), [null, null], 'a state saved before fingerprints existed');
});

// Holds every fetch until the test releases it; tracks concurrency overall and per host.
function gatedFetch() {
  const pending = [];
  const running = new Map();
  const stats = { max: 0, maxPerHost: 0, now: 0 };
  const fn = (url) => new Promise((resolve) => {
    const host = new URL(url).hostname;
    running.set(host, (running.get(host) ?? 0) + 1);
    stats.now += 1;
    stats.max = Math.max(stats.max, stats.now);
    stats.maxPerHost = Math.max(stats.maxPerHost, running.get(host));
    pending.push(() => {
      running.set(host, running.get(host) - 1);
      stats.now -= 1;
      resolve(json([]));
    });
  });
  return { fn, pending, stats };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('fetches run through a pool: at most 5 at once, 2 per host, longest host queue first, registry order kept', async () => {
  // Same shape as the registry: 5 boards on one host, 2 on another, 3 discovery feeds on a third.
  const hosts = ['ssc1', 'ssc2', 'rrb', 'rrb', 'rrb', 'rrb', 'rrb', 'ibps', 'ibps', 'sbi', 'upsc', 'nta', 'news', 'news', 'news'];
  const sources = hosts.map((host, index) => makeSource(`s${index}`, { url: `https://${host}.example/list/${index}` }));
  const gate = gatedFetch();
  let completed = 0;
  let finished = false;
  const running = runIngestion({
    sources, fetchImpl: gate.fn, sleep: noSleep, log: (entry) => { if (entry.event === 'ingest_source') completed += 1; },
  }).then((snapshot) => { finished = true; return snapshot; });

  // Releases everything in flight at once, as if every fetch took the same time (e.g. all hang until the deadline).
  let waves = 0;
  await tick();
  for (let guard = 0; !finished; guard += 1) {
    assert.ok(guard < 100, 'pool stalled');
    const batch = gate.pending.splice(0);
    if (batch.length === 0) { await tick(); continue; }
    waves += 1;
    const target = completed + batch.length;
    batch.forEach((release) => release());
    while (completed < target) await tick();
    await tick();
  }
  const snapshot = await running;
  assert.ok(gate.stats.max <= 5, `max concurrency ${gate.stats.max}`);
  assert.equal(gate.stats.max, 5);
  assert.ok(gate.stats.maxPerHost <= 2, `max per host ${gate.stats.maxPerHost}`);
  assert.equal(waves, 3, '15 sources in 3 rounds: the 5-source host is never left to run alone at the end');
  assert.deepEqual(Object.keys(snapshot.sources), sources.map((s) => s.id));
  assert.ok(Object.values(snapshot.sources).every((state) => state.ok));
});

test('a queued source gets its full deadline from dispatch, not from the start of the run', async () => {
  const sources = Array.from({ length: 7 }, (_, index) => makeSource(`q${index}`));
  const lines = [];
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(json([])), 150);
    init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); });
  });
  // The last 2 sources wait ~150 ms for a slot and then need 150 ms more: past a 250 ms budget
  // counted from the start of the run, within one counted from dispatch.
  const snap = await runIngestion({ sources, fetchImpl, timeoutMs: 250, sleep: noSleep, log: (entry) => lines.push(entry) });
  assert.ok(Object.values(snap.sources).every((state) => state.ok), JSON.stringify(Object.values(snap.sources).map((s) => s.error)));
  const queued = lines.filter((l) => l.event === 'ingest_source' && l.queuedMs >= 100);
  assert.equal(queued.length, 2, 'two sources waited for a slot');
  assert.ok(queued.every((l) => l.durationMs < 250), 'durationMs excludes time spent queued');
});

test('a 304 without conditional headers is an error', async () => {
  const source = makeSource('a');
  const fetchImpl = fakeFetch({ [source.url]: () => new Response(null, { status: 304 }) });
  const snap = await run({ sources: [source], fetchImpl });
  assert.equal(snap.sources.a.error, 'http_304');
});

test('retries once on 5xx, not on 404', async () => {
  const flaky = makeSource('flaky');
  const missing = makeSource('missing');
  const fetchImpl = fakeFetch({
    [flaky.url]: (init, count) => (count === 1 ? new Response('busy', { status: 503 }) : json([item('Ok', 'https://flaky.example/ok')])),
    [missing.url]: () => new Response('nope', { status: 404 }),
  });
  const snap = await run({ sources: [flaky, missing], fetchImpl });
  assert.equal(fetchImpl.calls.filter((c) => c.url === flaky.url).length, 2);
  assert.equal(snap.sources.flaky.ok, true);
  assert.equal(snap.sources.flaky.httpStatus, 200);
  assert.equal(fetchImpl.calls.filter((c) => c.url === missing.url).length, 1);
  assert.equal(snap.sources.missing.error, 'http_404');
  assert.equal(snap.sources.missing.httpStatus, 404);
});

test('network errors and 429 are retried once, then reported', async () => {
  const down = makeSource('down');
  const limited = makeSource('limited');
  const fetchImpl = fakeFetch({
    [down.url]: () => { throw new TypeError('connection reset'); },
    [limited.url]: () => new Response('slow down', { status: 429 }),
  });
  const snap = await run({ sources: [down, limited], fetchImpl });
  assert.equal(fetchImpl.calls.filter((c) => c.url === down.url).length, 2);
  assert.equal(snap.sources.down.error, 'network');
  assert.equal(fetchImpl.calls.filter((c) => c.url === limited.url).length, 2);
  assert.equal(snap.sources.limited.error, 'http_429');
});

test('times out via the abort signal and does not retry', async () => {
  const slow = makeSource('slow');
  let calls = 0;
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    calls += 1;
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  const snap = await run({ sources: [slow], fetchImpl, timeoutMs: 30 });
  assert.equal(calls, 1);
  assert.equal(snap.sources.slow.error, 'timeout');
  assert.equal(snap.sources.slow.ok, false);
});

test('rejects oversized responses by header and by streamed length', async () => {
  const declared = makeSource('declared');
  const streamed = makeSource('streamed');
  const fetchImpl = fakeFetch({
    [declared.url]: () => new Response('[]', { headers: { 'content-length': String(4 * 1024 * 1024) } }),
    [streamed.url]: () => new Response('x'.repeat(500)),
  });
  const big = await run({ sources: [declared], fetchImpl });
  assert.equal(big.sources.declared.error, 'too_large');
  const capped = await run({ sources: [streamed], fetchImpl, maxBytes: 100 });
  assert.equal(capped.sources.streamed.error, 'too_large');
});

test('maps parser failures to layout_changed or parse_error', async () => {
  const layout = makeSource('layout', { parse: () => { throw new Error('layout_changed: list container missing'); } });
  const broken = makeSource('broken', { parse: () => { throw new SyntaxError('Unexpected token'); } });
  const fetchImpl = fakeFetch({ [layout.url]: () => json([]), [broken.url]: () => json([]) });
  const snap = await run({ sources: [layout, broken], fetchImpl });
  assert.equal(snap.sources.layout.error, 'layout_changed');
  assert.equal(snap.sources.broken.error, 'parse_error');
  assert.equal(snap.lastSuccessfulIngestAt, null);
  assert.equal(hasUsableData(snap), false);
});

test('drops invalid raw items and caps at maxItems', async () => {
  const source = makeSource('a', { maxItems: 2 });
  const fetchImpl = fakeFetch({
    [source.url]: () => json([
      item('', 'https://a.example/empty'),
      item('Bad URL', 'ftp://a.example/x'),
      item('One', 'https://a.example/1'),
      item('One again', 'https://a.example/1#frag'),
      item('Two', 'https://a.example/2'),
      item('Three', 'https://a.example/3'),
    ]),
  });
  const snap = await run({ sources: [source], fetchImpl });
  assert.deepEqual(snap.sources.a.items.map((i) => i.title), ['One', 'Two']);
  assert.equal(snap.sources.a.itemCount, 2);
});

test('the maxItems cap keeps the newest dates, not the first items a parser lists', async () => {
  const source = makeSource('a', { maxItems: 2 });
  const fetchImpl = fakeFetch({
    [source.url]: () => json([
      item('Undated', 'https://a.example/u'),
      item('Old', 'https://a.example/old', '2026-11-01T00:00:00.000Z'),
      item('Older', 'https://a.example/older', '2026-10-01T00:00:00.000Z'),
      item('Far future, date dropped', 'https://a.example/future', '2027-06-01T00:00:00.000Z'),
      item('New, listed last', 'https://a.example/new', '2026-12-11T00:00:00.000Z'),
    ]),
  });
  const snap = await run({ sources: [source], fetchImpl, now: clockAt('2026-12-12T10:00:00.000Z') });
  assert.deepEqual(snap.sources.a.items.map((i) => i.title), ['New, listed last', 'Old']);
});

test('carries a failed source forward as stale, then drops it after staleMaxHours', async () => {
  const healthy = makeSource('healthy');
  const flaky = makeSource('flaky');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  let flakyUp = true;
  const fetchImpl = fakeFetch({
    [healthy.url]: () => json([item('H', 'https://healthy.example/h')]),
    [flaky.url]: () => (flakyUp
      ? json([item('F', 'https://flaky.example/f')], { etag: '"f1"' })
      : new Response('down', { status: 500 })),
  });
  const first = await run({ sources: [healthy, flaky], now, fetchImpl });

  flakyUp = false;
  now.advanceHours(2);
  const second = await run({ sources: [healthy, flaky], now, fetchImpl, previous: first });
  const status = publicSourceStatus(second, [healthy, flaky]);
  assert.deepEqual(status[1], {
    id: 'flaky', name: 'Source flaky', category: 'ssc', type: 'official', ok: false, stale: true, error: 'http_500',
    itemCount: 1, lastAttemptAt: '2026-12-12T12:00:00.000Z', lastSuccessAt: '2026-12-12T10:00:00.000Z', durationMs: status[1].durationMs,
  });
  assert.equal(status[0].ok, true);
  assert.deepEqual(second.items.map((i) => i.title).sort(), ['F', 'H']);
  assert.equal(second.sources.flaky.etag, '"f1"');

  now.advanceHours(71);
  const third = await run({ sources: [healthy, flaky], now, fetchImpl, previous: second });
  assert.equal(third.sources.flaky.stale, false);
  assert.deepEqual(third.sources.flaky.items, []);
  assert.equal(third.sources.flaky.etag, null, 'validators dropped with the items');
  assert.deepEqual(third.items.map((i) => i.title), ['H']);
});

test('keeps the previous lastSuccessfulIngestAt when every attempted source fails', async () => {
  const source = makeSource('a');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  let up = true;
  const fetchImpl = fakeFetch({ [source.url]: () => (up ? json([item('A', 'https://a.example/a')]) : new Response('x', { status: 502 })) });
  const first = await run({ sources: [source], now, fetchImpl });
  up = false;
  now.advanceHours(1);
  const second = await run({ sources: [source], now, fetchImpl, previous: first });
  assert.equal(second.ingestedAt, '2026-12-12T11:00:00.000Z');
  assert.equal(second.lastSuccessfulIngestAt, '2026-12-12T10:00:00.000Z');
  assert.equal(hasUsableData(second), true);
});

test('onlySourceIds fetches due sources and carries the rest', async () => {
  const a = makeSource('a');
  const b = makeSource('b');
  const c = makeSource('c');
  const now = clockAt('2026-12-12T10:00:00.000Z');
  const fetchImpl = fakeFetch({
    [a.url]: () => json([item('A', 'https://a.example/a')]),
    [b.url]: () => json([item('B', 'https://b.example/b')]),
    [c.url]: () => json([item('C', 'https://c.example/c')]),
  });
  const first = await run({ sources: [a, b], now, fetchImpl });
  now.advanceHours(1);
  const second = await run({ sources: [a, b, c], now, fetchImpl, previous: first, onlySourceIds: ['a'] });
  assert.equal(fetchImpl.calls.filter((call) => call.url === b.url).length, 1);
  assert.equal(fetchImpl.calls.filter((call) => call.url === c.url).length, 0);
  assert.equal(second.sources.b, first.sources.b);
  assert.equal(second.sources.c.error, 'not_attempted');
  assert.equal(second.sources.a.lastSuccessAt, '2026-12-12T11:00:00.000Z');
  assert.deepEqual(second.items.map((i) => i.title).sort(), ['A', 'B']);
});

test('drops state for sources removed from the registry', async () => {
  const a = makeSource('a');
  const b = makeSource('b');
  const fetchImpl = fakeFetch({ [a.url]: () => json([]), [b.url]: () => json([item('B', 'https://b.example/b')]) });
  const first = await run({ sources: [a, b], fetchImpl });
  const second = await run({ sources: [a], fetchImpl, previous: first });
  assert.deepEqual(Object.keys(second.sources), ['a']);
  assert.equal(second.items.length, 0);
});

test('logs one line per attempted source and one run line without bodies', async () => {
  const source = makeSource('a');
  const lines = [];
  const fetchImpl = fakeFetch({ [source.url]: () => json([item('Secret body title', 'https://a.example/a')]) });
  await runIngestion({ sources: [source], fetchImpl, log: (entry) => lines.push(entry), sleep: noSleep });
  assert.deepEqual(lines.map((l) => l.event), ['ingest_source', 'ingest_run']);
  assert.ok(!JSON.stringify(lines).includes('Secret body title'));
});

// ── lag ─────────────────────────────────────────────────────────────────────

test('nearest-rank percentiles', () => {
  assert.equal(percentile([1, 2, 3, 4, 100], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 50), null);
});

test('lag prefers datetime samples, excludes baseline and old samples, clamps negatives', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');
  const entry = (publishedAt, publishedPrecision, firstSeenAt) => ({
    publishedAt, publishedPrecision, firstSeenAt, provenance: [{ sourceId: 's', firstSeenAt }],
  });
  const items = [
    entry('2026-12-12T10:00:00.000Z', 'datetime', '2026-12-12T10:05:00.000Z'),
    entry('2026-12-12T10:00:00.000Z', 'datetime', '2026-12-12T10:30:00.000Z'),
    entry('2026-12-12T11:00:00.000Z', 'datetime', '2026-12-12T10:59:00.000Z'),
    entry('2026-12-12T09:00:00.000Z', 'datetime', null),
    entry('2026-10-01T00:00:00.000Z', 'datetime', '2026-10-01T01:00:00.000Z'),
    entry('2026-12-10T18:30:00.000Z', 'date', '2026-12-11T05:00:00.000Z'),
  ];
  assert.deepEqual(computeSourceLag(items, 's', nowMs), { precision: 'datetime', sampleSize: 3, p50Minutes: 5, p95Minutes: 30, windowDays: 30 });
});

test('date-only lag counts IST calendar days', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');
  const entry = (publishedAt, firstSeenAt) => ({ publishedAt, publishedPrecision: 'date', provenance: [{ sourceId: 's', firstSeenAt }] });
  const items = [
    // Published 11 Dec IST; seen 11 Dec 23:00 IST (17:30Z) → same day.
    entry('2026-12-10T18:30:00.000Z', '2026-12-11T17:30:00.000Z'),
    // Seen 12 Dec 00:30 IST (11 Dec 19:00Z) → next day.
    entry('2026-12-10T18:30:00.000Z', '2026-12-11T19:00:00.000Z'),
    entry('2026-12-09T18:30:00.000Z', '2026-12-11T19:00:00.000Z'),
  ];
  assert.deepEqual(computeSourceLag(items, 's', nowMs), { precision: 'date', sampleSize: 3, p50Days: 1, p95Days: 2, windowDays: 30 });
  assert.deepEqual(computeSourceLag([], 's', nowMs), { precision: null, sampleSize: 0, windowDays: 30 });
});

test('lag skips samples published before the source baseline, including ones stamped earlier', () => {
  const nowMs = Date.parse('2026-12-12T12:00:00.000Z');
  const baselineAt = '2026-12-12T10:00:00.000Z';
  const entry = (publishedAt, publishedPrecision, firstSeenAt) => ({
    publishedAt, publishedPrecision, firstSeenAt, provenance: [{ sourceId: 's', firstSeenAt }],
  });
  const items = [
    entry('2026-08-01T00:00:00.000Z', 'datetime', '2026-12-12T11:00:00.000Z'),
    entry('2026-12-12T10:30:00.000Z', 'datetime', '2026-12-12T11:00:00.000Z'),
  ];
  assert.equal(computeSourceLag(items, 's', nowMs).sampleSize, 2, 'without a baseline both count');
  assert.deepEqual(computeSourceLag(items, 's', nowMs, baselineAt), { precision: 'datetime', sampleSize: 1, p50Minutes: 30, p95Minutes: 30, windowDays: 30 });

  const dated = [
    entry('2026-12-10T18:30:00.000Z', 'date', '2026-12-12T11:00:00.000Z'), // 11 Dec IST: before baseline day
    entry('2026-12-11T18:30:00.000Z', 'date', '2026-12-12T11:00:00.000Z'), // 12 Dec IST: same day as baseline
  ];
  assert.deepEqual(computeSourceLag(dated, 's', nowMs, baselineAt), { precision: 'date', sampleSize: 1, p50Days: 0, p95Days: 0, windowDays: 30 });
});

// ── public helpers ──────────────────────────────────────────────────────────

test('publicSourceStatus and publicLag default missing sources', () => {
  const a = makeSource('a', { type: 'discovery', category: 'rrb' });
  assert.deepEqual(publicSourceStatus(null, [a]), [{
    id: 'a', name: 'Source a', category: 'rrb', type: 'discovery', ok: false, stale: false, error: 'not_attempted',
    itemCount: 0, lastAttemptAt: null, lastSuccessAt: null, durationMs: null,
  }]);
  assert.deepEqual(publicLag({ lag: {} }, [a]), { a: { precision: null, sampleSize: 0, windowDays: 30 } });
  assert.equal(hasUsableData(null), false);
});

// ── store ───────────────────────────────────────────────────────────────────

// Entries are {body, headers}, or a bare body string for a copy without headers.
function fakeCache() {
  const entries = new Map();
  return {
    entries,
    matches: 0,
    parses: 0,
    async match(key) {
      this.matches += 1;
      const entry = entries.get(key);
      if (!entry) return undefined;
      const response = typeof entry === 'string' ? new Response(entry) : new Response(entry.body, { headers: entry.headers });
      const json = response.json.bind(response);
      response.json = () => { this.parses += 1; return json(); };
      return response;
    },
    async put(key, response) { entries.set(key, { body: await response.text(), headers: Object.fromEntries(response.headers) }); },
  };
}

test('snapshotKey derives from the origin', () => {
  assert.equal(snapshotKey('https://exams.example/'), 'https://exams.example/__cache/snapshot-v2');
});

test('memory layer serves recent snapshots without touching the cache', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  const snap = { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z', items: [] };
  await saveSnapshot({ cache, key, log: quiet }, snap);
  const nowMs = Date.parse('2026-12-12T10:00:30.000Z');
  assert.equal(await loadSnapshot({ cache, key, now: () => nowMs, log: quiet }), snap);
  assert.equal(cache.matches, 0);

  clearMemorySnapshots();
  const fromCache = await loadSnapshot({ cache, key, now: () => nowMs, log: quiet });
  assert.deepEqual(fromCache, snap);
  assert.equal(cache.matches, 1);
});

test('an old memory copy is replaced by a newer cached snapshot', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  await saveSnapshot({ cache: null, key }, { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z', items: [] });
  cache.entries.set(key, JSON.stringify({ version: 2, ingestedAt: '2026-12-12T10:04:00.000Z', items: [] }));
  const loaded = await loadSnapshot({ cache, key, now: () => Date.parse('2026-12-12T10:05:00.000Z'), log: quiet });
  assert.equal(loaded.ingestedAt, '2026-12-12T10:04:00.000Z');
});

test('an old memory copy is checked against the cache at most once per memoryTtlMs and not re-parsed when unchanged', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  const snap = { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z', items: [] };
  await saveSnapshot({ cache, key, log: quiet }, snap);
  assert.equal(cache.entries.get(key).headers['x-snapshot-ingested-at'], '2026-12-12T10:00:00.000Z');
  let nowMs = Date.parse('2026-12-12T10:05:00.000Z');
  const load = () => loadSnapshot({ cache, key, now: () => nowMs, log: quiet });

  assert.equal(await load(), snap);
  assert.deepEqual([cache.matches, cache.parses], [1, 0], 'the cached copy is the same snapshot: its body is not parsed');
  nowMs += 30_000;
  assert.equal(await load(), snap);
  assert.equal(cache.matches, 1, 'checked 30 s ago, although the snapshot is 5 minutes old');
  nowMs += 31_000;
  assert.equal(await load(), snap);
  assert.equal(cache.matches, 2);

  // Another isolate saved a newer snapshot.
  const newer = { version: 2, ingestedAt: '2026-12-12T10:06:00.000Z', items: [] };
  cache.entries.set(key, { body: JSON.stringify(newer), headers: { 'x-snapshot-ingested-at': newer.ingestedAt } });
  nowMs += 61_000;
  assert.equal((await load()).ingestedAt, newer.ingestedAt);
  assert.deepEqual([cache.matches, cache.parses], [3, 1]);
  nowMs += 1_000;
  assert.equal((await load()).ingestedAt, newer.ingestedAt);
  assert.equal(cache.matches, 3);
});

test('a memory copy that becomes due for refresh is checked once more, so another isolate\'s refresh is found', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  await saveSnapshot({ cache, key, log: quiet }, { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z', items: [] });
  let nowMs = Date.parse('2026-12-12T10:09:30.000Z');
  const load = () => loadSnapshot({ cache, key, now: () => nowMs, refreshAfterMs: 600_000, log: quiet });
  await load();
  assert.equal(cache.matches, 1);

  const refreshed = { version: 2, ingestedAt: '2026-12-12T10:10:01.000Z', items: [] };
  cache.entries.set(key, { body: JSON.stringify(refreshed), headers: { 'x-snapshot-ingested-at': refreshed.ingestedAt } });
  nowMs = Date.parse('2026-12-12T10:10:05.000Z'); // checked 35 s ago, but the copy is now 10 minutes old
  assert.equal((await load()).ingestedAt, refreshed.ingestedAt);
  assert.equal(cache.matches, 2);
  nowMs += 5_000;
  await load();
  assert.equal(cache.matches, 2, 'the new copy is fresh');
});

test('a load still waiting on the cache when a newer snapshot is saved does not put the older copy back', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  const older = { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z', items: [] };
  const newer = { version: 2, ingestedAt: '2026-12-12T10:10:01.000Z', items: [] };
  await saveSnapshot({ cache, key, log: quiet }, older);
  // Hold the next cache.match until after the newer snapshot is saved; it answers with what it read first.
  const match = cache.match.bind(cache);
  let release;
  cache.match = async (k) => {
    const response = await match(k);
    await new Promise((resolve) => { release = resolve; });
    return response;
  };
  let nowMs = Date.parse('2026-12-12T10:10:00.000Z');
  const racing = loadSnapshot({ cache, key, now: () => nowMs, refreshAfterMs: 600_000, log: quiet });
  await new Promise((resolve) => setTimeout(resolve, 0));
  nowMs = Date.parse('2026-12-12T10:10:01.000Z');
  await saveSnapshot({ cache, key, log: quiet }, newer);
  release();
  assert.equal(await racing, newer, 'the racing load returns the snapshot saved while it waited');
  cache.match = match;
  nowMs += 30_000;
  assert.equal(await loadSnapshot({ cache, key, now: () => nowMs, refreshAfterMs: 600_000, log: quiet }), newer);
  assert.equal(cache.matches, 1, 'memory still holds the saved copy, so no extra cache read');

  // Same race with nothing in memory beforehand (a cold isolate).
  clearMemorySnapshots();
  cache.entries.delete(key);
  cache.match = async (k) => {
    const response = await match(k);
    await new Promise((resolve) => { release = resolve; });
    return response;
  };
  const cold = loadSnapshot({ cache, key, now: () => nowMs, log: quiet });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await saveSnapshot({ cache, key, log: quiet }, newer);
  release();
  assert.equal(await cold, newer);
  clearMemorySnapshots();
});

test('store ignores other versions, works without a cache, and swallows cache errors', async () => {
  clearMemorySnapshots();
  const cache = fakeCache();
  const key = snapshotKey('https://exams.example');
  cache.entries.set(key, JSON.stringify({ version: 1, items: [] }));
  assert.equal(await loadSnapshot({ cache, key, log: quiet }), null);
  assert.equal(await loadSnapshot({ cache: null, key, log: quiet }), null);

  const errors = [];
  const broken = { match: async () => { throw new Error('boom'); }, put: async () => { throw new Error('boom'); } };
  await saveSnapshot({ cache: broken, key, log: (e) => errors.push(e) }, { version: 2, ingestedAt: '2026-12-12T10:00:00.000Z' });
  clearMemorySnapshots();
  assert.equal(await loadSnapshot({ cache: broken, key, log: (e) => errors.push(e) }), null);
  assert.deepEqual(errors.map((e) => [e.event, e.op]), [['snapshot_cache_error', 'put'], ['snapshot_cache_error', 'match']]);
  clearMemorySnapshots();
});

// ── adapter helpers ─────────────────────────────────────────────────────────

test('stripTags keeps the output of the old regexes and stays linear on unmatched openers', () => {
  const regexStripTags = (html) => String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  const cases = [
    '<p>a</p>', '<!-- c -->x<!-- d', '<!---->y', '<!-->z', '<script>x</script>y<script>z', '<STYLE>a</style>b<style>c',
    '<a title="x<y">t', 'a < b > c', '<scripts>x</scripts>', '<script src=1></SCRIPT>t', '<style><!-- x</style>-->y', 'x<',
  ];
  for (const input of cases) assert.equal(stripTags(input), regexStripTags(input), input);
  const tokens = ['<', '>', '<!--', '-->', '<script', '</script>', '<Style', '</STYLE>', 'a', ' ', '/', '-'];
  let seed = 7;
  for (let i = 0; i < 3000; i += 1) {
    let input = '';
    for (let j = 0; j < 12; j += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      input += tokens[seed % tokens.length];
    }
    assert.equal(stripTags(input), regexStripTags(input), input);
  }
  for (const input of ['<'.repeat(200_000), '<!--'.repeat(50_000), '<script'.repeat(30_000), `${'<style '.repeat(30_000)}>`]) {
    const started = performance.now();
    stripTags(input);
    const ms = performance.now() - started;
    assert.ok(ms < 1000, `${input.slice(0, 7)}… took ${Math.round(ms)} ms`);
  }
});
