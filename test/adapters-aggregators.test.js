import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { sources, parseAggregatorFeed, categorize } from '../src/adapters/aggregators.js';
import { validateRegistry } from '../src/sources.js';

const fixture = (id) => fs.readFileSync(new URL(`./fixtures/${id}.xml`, import.meta.url), 'utf8');

test('aggregator sources are discovery feeds with valid registry entries', () => {
  assert.deepEqual(validateRegistry(sources.map((source) => ({ ...source, version: '1' }))), []);
  for (const source of sources) {
    assert.equal(source.type, 'discovery', `${source.id} must stay unverified discovery`);
    assert.equal(source.format, 'rss');
    assert.match(source.name, /unverified/);
  }
});

test('categorize sorts titles into the four categories, banking RRB exams included', () => {
  const cases = [
    ['IBPS RRB PO Admit Card 2026', 'banking'],
    ['Bihar Gramin Bank Office Assistant Result', 'banking'],
    ['SBI Clerk Mains Result 2026', 'banking'],
    ['RBI Grade B Notification 2026', 'banking'],
    ['SSC CGL Tier 1 Answer Key 2026', 'ssc'],
    ['Staff Selection Commission MTS Result', 'ssc'],
    ['Railway RRB NTPC Graduate Level Exam City Details', 'rrb'],
    ['RRC Group D Recruitment', 'rrb'],
    ['UPSC Civil Services Prelims Result 2026', 'other'],
    ['UPPSC Pre Answer Key 2026', 'other'],
  ];
  for (const [title, expected] of cases) assert.equal(categorize(title), expected, title);
});

test('every aggregator fixture parses to dated, categorised, absolute links, newest first', () => {
  for (const source of sources) {
    const items = parseAggregatorFeed(fixture(source.id), { source, url: source.url });
    assert.ok(items.length > 0, `${source.id}: no items`);
    assert.ok(items.length <= source.maxItems);
    for (const item of items) {
      assert.match(item.url, /^https:\/\//, `${source.id}: ${item.url}`);
      assert.ok(['ssc', 'rrb', 'banking', 'other'].includes(item.category));
      assert.ok(!/&#0?38;|&amp;|<[a-z]/i.test(item.title), `${source.id}: undecoded title ${item.title}`);
    }
    const times = items.map((item) => Date.parse(item.publishedAt));
    assert.deepEqual([...times].sort((a, b) => b - a), times, `${source.id}: not newest first`);
  }
});

test('Sarkari Result fixture: exact first item and per-item categories', () => {
  const source = sources.find((s) => s.id === 'sarkari-result-feed');
  const items = parseAggregatorFeed(fixture(source.id), { source, url: source.url });
  assert.deepEqual(items[0], {
    title: 'HURL Various Post Online Form 2026 for 80 Post',
    url: 'https://www.sarkariresult.com/2026/hurl-various-post-dec26/',
    publishedAt: '2026-12-12T16:54:34.000Z',
    publishedPrecision: 'datetime',
    exam: null,
    noticeType: null,
    category: 'other',
  });
  assert.equal(items.find((item) => /RRB NTPC/.test(item.title))?.category, 'rrb');
  assert.equal(items.find((item) => /^IBPS/.test(item.title))?.category, 'banking');
});

test('a non-feed page is a layout change, not an empty feed', () => {
  assert.throws(() => parseAggregatorFeed('<html><body>Maintenance</body></html>', { source: sources[0] }), { message: /^layout_changed: / });
});
