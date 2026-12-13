// Fixture-based tests for the official and discovery adapters owned by S1.
// Fixtures in test/fixtures are real pages captured on 2026-12-12 and trimmed to a few items.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseNtaLatest, sources as ntaSources } from '../src/adapters/nta.js';
import { parseIbpsCrpUpdates, parseIbpsOngoing, parseIbpsDate, sources as ibpsSources } from '../src/adapters/ibps.js';
import { parseSbiOpenings, sources as sbiSources } from '../src/adapters/sbi.js';
import { parseUpscRss, sources as upscSources } from '../src/adapters/upsc.js';
import { parseRss, parseFeedDate } from '../src/adapters/rss.js';
import { sources as discoverySources } from '../src/adapters/discovery.js';
import { newestFirst } from '../src/adapters/util.js';

const FETCHED_AT = '2026-12-12T13:30:00.000Z';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const ctxFor = (source, extra = {}) => ({ source, url: source.url, fetchedAt: FETCHED_AT, ...extra });
const LAYOUT = { message: /^layout_changed: / };
const NOT_A_LIST = '<!DOCTYPE html><html><head><title>Maintenance</title></head><body><p>Site under maintenance</p></body></html>';

const allSources = [...ntaSources, ...ibpsSources, ...sbiSources, ...upscSources, ...discoverySources];
const FIXTURE_FOR = {
  'nta-notices': 'nta-ac-home.html',
  'ibps-crp-updates': 'ibps-crp-updates.html',
  'ibps-ongoing-recruitments': 'ibps-home-ongoing.html',
  'sbi-careers': 'sbi-current-openings.html',
  'upsc-advertisements': 'upsc-rss.xml',
  'ssc-google-news': 'google-news-ssc.xml',
  'rrb-google-news': 'google-news-ssc.xml',
  'banking-google-news': 'google-news-ssc.xml',
};

function assertRawItemShape(item) {
  assert.deepEqual(Object.keys(item).sort(), ['exam', 'noticeType', 'publishedAt', 'publishedPrecision', 'title', 'url']);
  assert.equal(typeof item.title, 'string');
  assert.ok(item.title.length > 0 && item.title === item.title.trim());
  assert.match(item.url, /^https?:\/\//);
  if (item.publishedAt === null) assert.equal(item.publishedPrecision, null);
  else {
    assert.equal(new Date(item.publishedAt).toISOString(), item.publishedAt);
    assert.ok(['date', 'datetime'].includes(item.publishedPrecision));
  }
}

// ---------------------------------------------------------------- NTA

test('NTA: parses the Latest @ NTA list with IST datetimes from the PDF names', () => {
  const [source] = ntaSources;
  const items = parseNtaLatest(fixture('nta-ac-home.html'), ctxFor(source));
  assert.equal(items.length, 5);
  assert.deepEqual(items[0], {
    title: 'Release of Admit Card for Joint CSIR-UGC NET December 2026 Examination',
    url: 'https://nta.ac.in/Download/Notice/Notice_20261211184016.pdf',
    publishedAt: '2026-12-11T13:10:16.000Z', // 18:40:16 IST
    publishedPrecision: 'datetime',
    exam: null,
    noticeType: null,
  });
  assert.deepEqual(items.map((item) => item.url.split('/').pop()), [
    'Notice_20261211184016.pdf',
    'Notice_20261210140310.pdf',
    'Notice_20261209155656.pdf',
    'Notice_20261209113544.pdf',
    'Notice_20261128230042.PDF',
  ]);
  // Upper-case .PDF and a 23:00 IST upload, which is still 28 Nov in IST.
  assert.equal(items[4].publishedAt, '2026-11-28T17:30:42.000Z');
  for (const item of items) assertRawItemShape(item);
  assert.ok(items.every((item) => !item.title.includes('&nbsp;') && !item.title.includes(' ')), 'entities decoded');
});

test('NTA: decodes entities, keeps undated links, dedupes, caps, and detects layout changes', () => {
  const page = '<marquee class="latestPart">'
    + '<p><content style="color:#012B55">Corrigendum &amp; notice &#8211; UGC&nbsp;NET&nbsp;</content><a href="/Download/Notice/NTA_Corrigendum.pdf">Read</a></p>'
    + '<p><content>Duplicate link</content><a href="/Download/Notice/NTA_Corrigendum.pdf">Read</a></p>'
    + '<p><content>Second</content><a href="/Download/Notice/Notice_20261201132332.pdf">Read</a></p>'
    + '<p><content>Third</content><a href="javascript:alert(1)">Read</a></p>'
    + '</marquee><p><content>Outside the list</content><a href="/x.pdf">x</a></p>';
  const items = parseNtaLatest(page, { url: 'https://nta.ac.in/' });
  assert.deepEqual(items.map((item) => item.title), ['Second', 'Corrigendum & notice – UGC NET'], 'undated after dated');
  assert.equal(items[1].url, 'https://nta.ac.in/Download/Notice/NTA_Corrigendum.pdf');
  assert.equal(items[1].publishedAt, null);
  assert.equal(items[1].publishedPrecision, null);
  assert.equal(items[0].publishedAt, '2026-12-01T07:53:32.000Z');
  assert.deepEqual(parseNtaLatest(page, { url: 'https://nta.ac.in/', source: { maxItems: 1 } }).map((item) => item.title), ['Second']);
  assert.deepEqual(parseNtaLatest('<marquee class="latestPart"></marquee>', {}), []);
  assert.throws(() => parseNtaLatest(NOT_A_LIST, {}), LAYOUT);
});

test('NTA: keeps the newest stamps when the list is not in date order, even past the first entries', () => {
  // On 2026-12-12 the 36th entry carried a stamp six days newer than the 35th, and the list held 873.
  const entry = (title, stamp) => `<p><content>${title}</content><a href="/Download/Notice/Notice_${stamp}.pdf">Read</a></p>`;
  const older = Array.from({ length: 120 }, (_, i) => entry(`Old ${i}`, `2026${String(10 - Math.floor(i / 28)).padStart(2, '0')}${String(28 - (i % 28)).padStart(2, '0')}100000`));
  const page = `<marquee class="latestPart">${entry('Top', '20261211184016')}${older.join('')}${entry('Replaced file', '20261210090000')}</marquee>`;
  const items = parseNtaLatest(page, { url: 'https://nta.ac.in/', source: { maxItems: 3 } });
  assert.deepEqual(items.map((item) => item.title), ['Top', 'Replaced file', 'Old 0']);
  assert.equal(items[1].publishedAt, '2026-12-10T03:30:00.000Z');
  const all = parseNtaLatest(page, { url: 'https://nta.ac.in/', source: { maxItems: 50 } });
  assert.equal(all.length, 50);
  assert.ok(all.every((item, i) => i === 0 || item.publishedAt <= all[i - 1].publishedAt), 'newest first');
});

// ---------------------------------------------------------------- IBPS

test('IBPS: parses CRP updates with two-digit-year dates at 00:00 IST and skips the header row', () => {
  const [source] = ibpsSources;
  const items = parseIbpsCrpUpdates(fixture('ibps-crp-updates.html'), ctxFor(source));
  assert.equal(items.length, 6);
  assert.deepEqual(items[0], {
    title: 'Interview Call Letter for CRP-SPL-XVI',
    url: 'http://ibpsreg.ibps.in/crpspxvimy26/intgcla_nove26/login.php?appid=48a41c41efd3752f87b2b53ff54c3f50',
    publishedAt: '2026-12-11T18:30:00.000Z', // 12 Dec 2026, 00:00 IST
    publishedPrecision: 'date',
    exam: 'CRP-SPL-XVI',
    noticeType: null,
  });
  assert.deepEqual(items.map((item) => item.publishedAt.slice(0, 10)), [
    '2026-12-11', '2026-12-10', '2026-12-07', '2026-12-02', '2026-12-01', '2026-06-30',
  ]);
  assert.deepEqual(items.map((item) => item.exam), [
    'CRP-SPL-XVI', 'CRP-RRBs-XV', 'CRP-SPL-XVI', 'CRP-PO/MTs-XVI', 'CRP-PO/MTs-XVI', 'CRP-PO/MTs-XVI',
  ]);
  assert.equal(items[5].url, 'https://www.ibps.in/wp-content/uploads/Detailed-Notification_CRP-PO-XVI_Final_V1_30.06.2026.pdf');
  assert.ok(!items.some((item) => item.title === 'Details'));
  for (const item of items) assertRawItemShape(item);
});

test('IBPS: date helper, entity decoding, empty list and layout change', () => {
  assert.deepEqual(parseIbpsDate('04 Nov 24'), { publishedAt: '2024-11-03T18:30:00.000Z', publishedPrecision: 'date' });
  assert.deepEqual(parseIbpsDate('12 Dec 2026'), { publishedAt: '2026-12-11T18:30:00.000Z', publishedPrecision: 'date' });
  assert.equal(parseIbpsDate('31 Feb 26'), null);
  assert.equal(parseIbpsDate('soon'), null);
  const row = '<a href="/index.php/rural-bank-xv/"><div class="detail-section"><div class="detail-list">'
    + '<div class="detail-first-heading">bad date</div><div class="detail-second-heading">Officers &amp; Office Assistants&nbsp;(CRP-RRBs-XV)</div></div></div></a>';
  const [item] = parseIbpsCrpUpdates(row, { url: 'https://www.ibps.in/index.php/crp-updates/' });
  assert.equal(item.title, 'Officers & Office Assistants (CRP-RRBs-XV)');
  assert.equal(item.url, 'https://www.ibps.in/index.php/rural-bank-xv/');
  assert.equal(item.publishedAt, null);
  const headerOnly = '<div class="detail-section-header"><div class="detail-list"><div class="detail-first-heading fh">Date</div></div></div>';
  assert.deepEqual(parseIbpsCrpUpdates(headerOnly, {}), []);
  assert.throws(() => parseIbpsCrpUpdates(NOT_A_LIST, {}), LAYOUT);
});

test('IBPS: CRP updates keep the newest dates when the list is not in date order', () => {
  const row = (date, title, i) => `<a href="/u/${i}/"><div class="detail-section"><div class="detail-list">`
    + `<div class="detail-first-heading">${date}</div><div class="detail-second-heading">${title}</div></div></div></a>`;
  const rows = Array.from({ length: 4 }, (_, i) => row(`0${i + 1} Nov 26`, `Older ${i}`, i));
  const page = rows.join('') + row('bad date', 'Undated', 8) + row('11 Dec 26', 'Newest, listed last', 9);
  const items = parseIbpsCrpUpdates(page, { url: 'https://www.ibps.in/index.php/crp-updates/', source: { maxItems: 2 } });
  assert.deepEqual(items.map((item) => item.title), ['Newest, listed last', 'Older 3']);
  const all = parseIbpsCrpUpdates(page, { url: 'https://www.ibps.in/index.php/crp-updates/' });
  assert.equal(all.at(-1).title, 'Undated', 'undated after dated');
});

test('IBPS: parses the ongoing recruitments carousel and ignores future registration dates', () => {
  const source = ibpsSources[1];
  const html = fixture('ibps-home-ongoing.html');
  const items = parseIbpsOngoing(html, ctxFor(source));
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    title: 'RCF: Recruitment of Various Posts',
    url: 'https://ibpsreg.ibps.in/rcfvpjul26/',
    publishedAt: '2026-12-04T18:30:00.000Z', // "Registration From 05-Dec-2026"
    publishedPrecision: 'date',
    exam: 'RCF',
    noticeType: 'Ongoing recruitment',
  });
  assert.deepEqual(items.map((item) => item.exam), ['RCF', 'IPPB', 'DPA']);
  for (const item of items) assertRawItemShape(item);
  const early = parseIbpsOngoing(html, ctxFor(source, { fetchedAt: '2026-12-01T00:00:00.000Z' }));
  assert.equal(early[0].publishedAt, null, 'a registration date after the fetch is not a publication date');
  assert.equal(early[0].publishedPrecision, null);
  assert.throws(() => parseIbpsOngoing(NOT_A_LIST, {}), LAYOUT);
});

test('IBPS: the ongoing carousel keeps page order, so a card whose registration has not opened is not cut', () => {
  const card = (org, from) => `<div class="item mx-1"><a href="https://ibpsreg.ibps.in/${org.toLowerCase()}/">`
    + `<h4 class="heading">${org}</h4><p class="sub-heading mb-0">Recruitment</p>`
    + `<p class="sub-heading mb-0">Registration From</p><p class="sub-heading"><strong>${from}</strong></p></a></div>`;
  const html = `<div id="appl_list">${card('NEW', '20-Dec-2026')}${card('MID', '05-Dec-2026')}${card('OLD', '01-Nov-2026')}</div><script></script>`;
  const items = parseIbpsOngoing(html, { url: 'https://www.ibps.in/', fetchedAt: FETCHED_AT, source: { maxItems: 2 } });
  assert.deepEqual(items.map((item) => [item.exam, item.publishedAt]), [['NEW', null], ['MID', '2026-12-04T18:30:00.000Z']]);
});

// ---------------------------------------------------------------- SBI

test('SBI: parses openings, prefers the English advertisement and strips the Liferay stamp', () => {
  const [source] = sbiSources;
  const items = parseSbiOpenings(fixture('sbi-current-openings.html'), ctxFor(source));
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    title: 'ENGAGEMENT OF SPECIALIST CADRE OFFICER ON FIXED TERM EMPLOYMENT BASIS (Apply Online from 10.12.2026 TO 31.12.2026)',
    url: 'https://sbi.bank.in/documents/77530/57941334/ADV_CRPD_SCO_2026_27_33.pdf/4f1d2a03-0204-ed57-1ec6-ecc9730c0e6f',
    publishedAt: '2026-12-10T09:48:10.090Z', // t=1796896090090
    publishedPrecision: 'datetime',
    exam: 'CRPD/SCO/2026-27/33',
    noticeType: 'Advertisement',
  });
  assert.deepEqual(items.map((item) => item.exam), ['CRPD/SCO/2026-27/33', 'CRPD/SCO/2026-27/35', 'CRPD/SCO/2026-27/26']);
  // The third opening gained an interview schedule weeks after its advertisement.
  assert.equal(items[2].title, 'RECRUITMENT OF SPECIALIST CADRE OFFICER ON REGULAR BASIS FOR THE POSTS OF CHIEF MANAGER (PRODUCT & RESEARCH - FOREX & RUPEE DERIVATIVES) & MANAGER (PRODUCT & RESEARCH ANALYST) (INTERVIEW SCHEDULE ANNOUNCED) – INTERVIEW SCHEDULE');
  assert.equal(items[2].url, 'https://sbi.bank.in/documents/77530/57941334/04122026_SCO_26_INT_SCH.pdf/6b4b02bd-d4ca-5285-d82f-d50ed4e489ca');
  assert.equal(items[2].publishedAt, new Date(1796366353811).toISOString());
  assert.equal(items[2].noticeType, 'INTERVIEW SCHEDULE');
  assert.ok(items.every((item) => !/[?&]t=/.test(item.url)));
  for (const item of items) assertRawItemShape(item);
});

test('SBI: Hindi-first advertisement, commented-out links, empty list and layout change', () => {
  const block = '<div id="jobLinks"><div class="card"><div class="accordion" data-articleid="CRPD/CR/2026-27/17" id="section0">'
    + '<div class="row"><div class="col-md-8"><p>RECRUITMENT OF JUNIOR ASSOCIATES <span>(RESULT)</span></p></div></div></div>'
    + '<div class="accordion-content collapse"><ul class="text-link"><li class="icon-new">DOWNLOAD ADVERTISEMENT(<a href="/documents/1/2/JA+-+Hindi.pdf/abc?t=1787300674572">HINDI</a>/'
    + '<a aria-label="Download Advertisemnet document" href="https://sbi.bank.in/webfiles/uploads/files_2627/08/JA_2026_Detailed_Advt_Eng.pdf">English)</a></li>'
    + '<!--<li><a href="/documents/1/2/old.pdf/def?t=1799999999999">OLD</a></li>--></ul><hr></div></div></div>';
  const [item] = parseSbiOpenings(block, { url: 'https://sbi.bank.in/web/careers/current-openings' });
  assert.equal(item.title, 'RECRUITMENT OF JUNIOR ASSOCIATES (RESULT)');
  assert.equal(item.url, 'https://sbi.bank.in/webfiles/uploads/files_2627/08/JA_2026_Detailed_Advt_Eng.pdf');
  assert.equal(item.publishedAt, new Date(1787300674572).toISOString(), 'falls back to the Hindi copy stamp');
  assert.deepEqual(parseSbiOpenings('<div id="jobLinks"></div>', {}), []);
  assert.throws(() => parseSbiOpenings(NOT_A_LIST, {}), LAYOUT);
});

test('SBI: keeps the openings with the newest documents, wherever the page lists them', () => {
  // Openings are listed by advertisement; on 2026-12-12 a June 2026 result was the 55th of 94.
  const opening = (no, advertMs, laterMs) => `<div class="accordion" data-articleid="CRPD/SCO/2026-27/${no}"><p>OPENING ${no}</p></div>`
    + `<div class="accordion-content"><ul><li>DOWNLOAD ADVERTISEMENT <a href="/documents/1/${no}/advt.pdf/x?t=${advertMs}">English</a></li>`
    + (laterMs ? `<li><a href="/documents/1/${no}/result.pdf/y?t=${laterMs}">FINAL RESULT</a></li>` : '')
    + '</ul><hr></div>';
  const day = 86_400_000;
  const base = Date.UTC(2026, 0, 10, 6);
  const page = `<div id="jobLinks">${opening(40, base + 300 * day)}${opening(39, base + 290 * day)}${opening(38, base + 280 * day)}`
    + `${opening(12, base, base + 330 * day)}</div>`;
  const items = parseSbiOpenings(page, { url: 'https://sbi.bank.in/web/careers/current-openings', source: { maxItems: 2 } });
  assert.deepEqual(items.map((item) => item.exam), ['CRPD/SCO/2026-27/12', 'CRPD/SCO/2026-27/40']);
  assert.equal(items[0].noticeType, 'FINAL RESULT');
  assert.equal(items[0].publishedAt, new Date(base + 330 * day).toISOString());
});

test('newestFirst: stable, undated (null, missing or unparsable dates) after dated, nulls dropped', () => {
  const list = [
    { id: 'a', publishedAt: null }, null, { id: 'b', publishedAt: '2026-12-01T00:00:00.000Z' }, { id: 'c', publishedAt: 'soon' },
    { id: 'd', publishedAt: '2026-12-05T00:00:00.000Z' }, { id: 'e' }, { id: 'f', publishedAt: '2026-12-01T00:00:00.000Z' },
  ];
  assert.deepEqual(newestFirst(list).map((item) => item.id), ['d', 'b', 'f', 'a', 'c', 'e']);
  assert.deepEqual(newestFirst([{ id: 'x', ms: null }, { id: 'y', ms: 5 }], (item) => item.ms).map((item) => item.id), ['y', 'x']);
});

// ---------------------------------------------------------------- UPSC

test('UPSC: uses the guid as title, drops ghost items and keeps the written date only', () => {
  const [source] = upscSources;
  const items = parseUpscRss(fixture('upsc-rss.xml'), ctxFor(source));
  assert.equal(items.length, 2, 'ghost items without links are dropped');
  assert.deepEqual(items[0], {
    title: 'Advertisement No. 15 - 2026',
    url: 'https://www.upsc.gov.in/uploads/2026/12/AdvtNo-15-2026-Engl-111226.pdf',
    publishedAt: '2026-12-10T18:30:00.000Z', // 11 Dec 2026, 00:00 IST
    publishedPrecision: 'date',
    exam: null,
    noticeType: 'Advertisement',
  });
  assert.equal(items[1].title, 'Advertisement No. 14 - 2026');
  for (const item of items) assertRawItemShape(item);
  const akamaiDenied = '<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY><H1>Access Denied</H1></BODY></HTML>';
  assert.throws(() => parseUpscRss(akamaiDenied, {}), LAYOUT);
  assert.deepEqual(parseUpscRss('<rss version="2.0"><channel><title>Union Public Service Commission</title></channel></rss>', {}), []);
});

// ---------------------------------------------------------------- Generic RSS / Atom and discovery

test('RSS: Google News sample is sorted newest first with datetime precision', () => {
  const [source] = discoverySources;
  const items = parseRss(fixture('google-news-ssc.xml'), ctxFor(source));
  assert.equal(items.length, 3);
  assert.deepEqual(items[0], {
    title: 'Page 1 of 39 - SSC',
    url: 'https://news.google.com/rss/articles/CBMimgFBVV95cUxOek1GekdJN0RrQkdMdUFNNHZzcnNtRU4zNHVkVVN6ZXdkX3Jtdzl1a1ZzSjRMclVRLVVPNHVld2k0TGpJNFRTU21TemE5dWVjdm5VM1dPNlVrdkZmc3JKMEotbHVIajVDZi1lLWU3UWdfRUdtWGdoc0NwNTdBZzRXZnE1d1IyZFhlOWVxcVpjdDZLUFZ3LUcwWWVR?oc=5',
    publishedAt: '2026-11-17T08:00:00.000Z',
    publishedPrecision: 'datetime',
    exam: null,
    noticeType: null,
  });
  assert.deepEqual(items.map((item) => item.title), ['Page 1 of 39 - SSC', 'NOTICE - SSC', 'Home | Staff Selection Commission | GoI - SSC']);
  for (const item of items) assertRawItemShape(item);
});

test('RSS: entities, CDATA, zone-less and epoch dates, Atom, empty feed and non-feed bodies', () => {
  const rss = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
    + '<item><title><![CDATA[SSC <b>CGL</b> &amp; CHSL]]></title><link>https://a.example/1?x=1&amp;y=2</link><pubDate>Fri, 11 Dec 2026 16:55:00</pubDate></item>'
    + '<item><title>Tom &amp; Jerry &#8211; &quot;notice&quot;</title><link>https://a.example/2</link><pubDate>Fri, 11 Dec 2026 16:55:00 +0530</pubDate></item>'
    + '<item><title>Epoch</title><link>https://a.example/3</link><pubDate>Thu, 01 Jan 1970 00:00:00 +0000</pubDate></item>'
    + '<item><title>Duplicate</title><link>https://a.example/2</link></item>'
    + '<item><title>No link</title></item>'
    + '</channel></rss>';
  const items = parseRss(rss, { url: 'https://a.example/feed' });
  assert.deepEqual(items.map((item) => item.title), ['Tom & Jerry – "notice"', 'SSC CGL & CHSL', 'Epoch']);
  assert.equal(items[0].publishedAt, '2026-12-11T11:25:00.000Z');
  assert.equal(items[0].publishedPrecision, 'datetime');
  assert.equal(items[1].url, 'https://a.example/1?x=1&y=2');
  assert.equal(items[1].publishedAt, '2026-12-10T18:30:00.000Z', 'a zone-less pubDate keeps only its date');
  assert.equal(items[1].publishedPrecision, 'date');
  assert.equal(items[2].publishedAt, null);
  assert.equal(parseRss(rss, { source: { maxItems: 2 } }).length, 2);

  const atom = '<feed xmlns="http://www.w3.org/2005/Atom"><title>f</title>'
    + '<entry><title>Atom &amp; entry</title><link rel="enclosure" href="https://b.example/file.pdf"/><link href="https://b.example/a"/><updated>2026-12-11T10:00:00+05:30</updated></entry>'
    + '<entry><title>Relative</title><link rel="alternate" href="/b"/><published>2026-12-10</published></entry></feed>';
  const entries = parseRss(atom, { url: 'https://b.example/feed.atom' });
  assert.deepEqual(entries, [
    { title: 'Atom & entry', url: 'https://b.example/a', publishedAt: '2026-12-11T04:30:00.000Z', publishedPrecision: 'datetime', exam: null, noticeType: null },
    { title: 'Relative', url: 'https://b.example/b', publishedAt: '2026-12-09T18:30:00.000Z', publishedPrecision: 'date', exam: null, noticeType: null },
  ]);
  assert.equal(parseFeedDate('Sat, 12 Dec 2026 08:00:00 GMT').publishedAt, '2026-12-12T08:00:00.000Z');
  assert.equal(parseFeedDate(''), null);
  assert.deepEqual(parseRss('<rss><channel><title>empty</title></channel></rss>', {}), []);
  assert.throws(() => parseRss(NOT_A_LIST, {}), LAYOUT);
  assert.throws(() => parseRss('{"items":[]}', {}), LAYOUT);
});

// ---------------------------------------------------------------- SourceDef sanity

test('every exported SourceDef is well formed and parses its fixture', () => {
  const ids = new Set();
  for (const source of allSources) {
    assert.match(source.id, /^[a-z0-9]+(?:-[a-z0-9]+)+$/, source.id);
    assert.ok(!ids.has(source.id), `duplicate id ${source.id}`);
    ids.add(source.id);
    assert.ok(source.name, source.id);
    assert.ok(['ssc', 'rrb', 'banking', 'other'].includes(source.category), source.id);
    assert.ok(['official', 'discovery'].includes(source.type), source.id);
    assert.ok(['html', 'rss', 'json'].includes(source.format), source.id);
    assert.equal(source.verified, false, source.id);
    assert.equal(typeof source.parse, 'function', source.id);
    assert.ok(Number.isInteger(source.pollMinutes) && source.pollMinutes >= 5 && source.pollMinutes % 5 === 0, source.id);
    assert.ok(source.maxItems === undefined || (Number.isInteger(source.maxItems) && source.maxItems > 0 && source.maxItems <= 50), source.id);
    assert.equal(new URL(source.url).protocol, 'https:', source.id);
    assert.equal(new URL(source.officialSite).protocol, 'https:', source.id);
    if (source.type === 'discovery') {
      assert.match(source.name, /\(Google News discovery\)$/, source.id);
      assert.equal(source.pollMinutes, 15, source.id);
      assert.equal(new URL(source.url).hostname, 'news.google.com', source.id);
    } else {
      assert.ok(!/google/i.test(source.url), source.id);
    }
    const name = FIXTURE_FOR[source.id];
    assert.ok(name, `no fixture mapped for ${source.id}`);
    const items = source.parse(fixture(name), ctxFor(source));
    assert.ok(items.length > 0, `${source.id} parsed nothing from ${name}`);
    for (const item of items) assertRawItemShape(item);
  }
  assert.deepEqual([...discoverySources.map((source) => source.category)].sort(), ['banking', 'rrb', 'ssc']);
});

test('fixtures name their source URL and capture date on the first line and stay small', () => {
  for (const name of new Set(Object.values(FIXTURE_FOR))) {
    const body = fixture(name);
    const firstLine = body.slice(0, body.indexOf('\n'));
    assert.match(firstLine, /^<!-- Source: https:\/\/\S+ .*captured 2026-12-12/, name);
    assert.ok(Buffer.byteLength(body) < 30 * 1024, `${name} is over 30 KB`);
  }
});
