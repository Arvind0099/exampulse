// Fixture-based tests for src/adapters/teaching.js (CTET and KVS).
// Fixtures are full pages captured on 2026-12-13 with a plain GET and the project User-Agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCtetHome, parseS3waasDocuments, sources } from '../src/adapters/teaching.js';
import { validateRegistry } from '../src/sources.js';

const FETCHED_AT = '2026-12-13T02:15:00.000Z';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const sourceById = (id) => sources.find((source) => source.id === id);
const ctxFor = (source, extra = {}) => ({ source, url: source.url, fetchedAt: FETCHED_AT, ...extra });
const LAYOUT = { message: /^layout_changed: / };
const NOT_A_LIST = '<!DOCTYPE html><html><head><title>Maintenance</title></head><body><p>Site under maintenance</p><ul><li><a href="/sitemap/">Sitemap</a></li></ul></body></html>';
const BOILERPLATE = /screen reader|sitemap|skip to|contact us|privacy|copyright|hyperlink|terms|help|faq|\bRTI\b|manual|feedback|view all|read more/i;

const ctet = sourceById('ctet-notices');
const kvsRecruitment = sourceById('kvs-recruitment');
const kvsNotices = sourceById('kvs-notices');

function assertRawItemShape(item) {
  assert.deepEqual(Object.keys(item).sort(), ['exam', 'noticeType', 'publishedAt', 'publishedPrecision', 'title', 'url']);
  assert.ok(item.title.length > 0 && item.title === item.title.trim());
  assert.doesNotMatch(item.title, /&[a-z#0-9]+;|<|\s{2}/i, 'entities decoded, no markup');
  assert.match(item.url, /^https?:\/\/[^/\s]+\//);
  if (item.publishedAt === null) assert.equal(item.publishedPrecision, null);
  else {
    assert.equal(new Date(item.publishedAt).toISOString(), item.publishedAt);
    assert.equal(item.publishedPrecision, 'date');
  }
}

// ---------------------------------------------------------------- registry entries

test('teaching sources: SourceDef fields, no version, and the registry rules pass once versioned', () => {
  assert.deepEqual(sources.map((source) => source.id), ['ctet-notices', 'kvs-recruitment', 'kvs-notices']);
  for (const source of sources) {
    assert.equal(source.version, undefined, 'the registry adds version');
    assert.equal(source.category, 'other');
    assert.equal(source.type, 'official');
    assert.equal(source.format, 'html');
    assert.equal(source.verified, false);
    assert.equal(source.pollMinutes, 10);
    assert.ok(source.maxItems >= 30 && source.maxItems <= 50);
    assert.match(source.url, /^https:\/\//);
  }
  assert.deepEqual(validateRegistry(sources.map((source) => ({ ...source, version: '1' }))), []);
});

// ---------------------------------------------------------------- CTET

test('CTET: parses the Public Notices and News & Events tabs plus the official ticker links, PDFs dated from their upload file names', () => {
  const items = parseCtetHome(fixture('ctet-notices.html'), ctxFor(ctet));
  assert.equal(items.length, 15);
  assert.deepEqual(items.slice(0, 2), [
    {
      // The ticker also links this notice's post page; the tab's direct PDF wins.
      title: 'Press release: Do’s and Don’ts for candidates for CTET Dec., 2026',
      url: 'https://cdnbbsr.s3waas.gov.in/s3443dec3062d0286986e21dc0631734c9/uploads/2026/12/20261206659424708.pdf',
      publishedAt: '2026-12-05T18:30:00.000Z',
      publishedPrecision: 'date',
      exam: null,
      noticeType: null,
    },
    {
      title: 'PUBLIC NOTICE: Exam Dates for 22nd edition of CTET',
      url: 'https://cdnbbsr.s3waas.gov.in/s3443dec3062d0286986e21dc0631734c9/uploads/2026/09/20260914325514446.pdf',
      publishedAt: '2026-09-13T18:30:00.000Z',
      publishedPrecision: 'date',
      exam: null,
      noticeType: null,
    },
  ]);
  // Ticker links to post pages have no date and come after every dated item, in page order.
  assert.deepEqual(items.slice(-3).map((item) => item.title), ['Admit Card: CTET Dec-2026 (link2)', 'Admit Card: CTET Dec-2026 (link1)', 'CTET SEP 2026 Login']);
  assert.ok(items.slice(-3).every((item) => item.publishedAt === null));
  const dated = items.filter((item) => item.publishedAt).map((item) => Date.parse(item.publishedAt));
  assert.deepEqual([...dated].sort((a, b) => b - a), dated, 'dated items newest first');
  assert.ok(items.some((item) => item.title === 'PUBLIC NOTICE – CTET Feb 2026 – RESULT'));
  assert.ok(items.some((item) => item.url.endsWith('/2022042551.pdf')) && items.some((item) => item.url.endsWith('/2022032515.pdf')), 'News & Events tab parsed');
  assert.equal(items.filter((item) => /\.pdf$/.test(item.url)).length, 12, 'every tab entry is a direct PDF');
  for (const item of items) {
    assertRawItemShape(item);
    assert.doesNotMatch(item.title, BOILERPLATE);
    assert.doesNotMatch(item.url, /\/(sitemap|contact-us|faq|help|archive|privacy-policy)\//);
  }
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
  assert.ok(!items.some((item) => item.url.includes('press-release-dos-and-donts')), 'duplicate ticker entry dropped');
  assert.ok(!items.some((item) => item.url.includes('examinationservices.nic.in')), 'Candidate Activity list not parsed');
  assert.ok(!items.some((item) => item.url.endsWith('2022032562.pdf')), 'Important Links list not parsed');
});

test('CTET: ticker keeps only nic.in / gov.in links, empty tabs give [], cap applies, and layout changes throw', () => {
  const tab = (id, title) => `<li class="vc_tta-tab"><a href="#${id}" data-vc-tabs><span class="vc_tta-title-text">${title}</span></a></li>`;
  const panel = (id, title, list) => `<div class="vc_tta-panel" id="${id}" data-vc-content=".vc_tta-panel-body"><div class="vc_tta-panel-heading">`
    + `<a href="#${id}"><span class="vc_tta-title-text">${title}</span></a></div><div class="vc_tta-panel-body"><div class="gen-list">${list}</div></div></div>`;
  const ticker = '<div class="newsticker flexslider"><ul class="slides">'
    + '<li><a href="https://www.example-news.com/kvs-story/">Press coverage</a></li>'
    + '<li><a href="https://ctet.nic.in/result-ctet-dec-2026/">Result: CTET Dec-2026</a></li>'
    + '<li><a href="https://cbseit.in.example.org/x">Lookalike host</a></li>'
    + '</ul></div>';
  const page = `${ticker}<ul class="vc_tta-tabs-list">${tab('p1', 'Public Notices')}${tab('p2', 'News &amp; Events')}</ul>`
    + panel('p1', 'Public Notices', '<ul><li><a download href="/wp-content/a.pdf">Notice &amp; corrigendum</a></li><li><a href="#top">View All</a></li></ul>')
    + panel('p2', 'News &amp; Events', '<p class="box">No post to display</p>')
    + '<div class="gen-list"><h2>Candidate Activity</h2><ul><li><a href="https://examinationservices.nic.in/login">Login</a></li></ul></div>';
  const items = parseCtetHome(page, { url: 'https://ctet.nic.in/' });
  assert.deepEqual(items.map((item) => [item.title, item.url]), [
    ['Result: CTET Dec-2026', 'https://ctet.nic.in/result-ctet-dec-2026/'],
    ['Notice & corrigendum', 'https://ctet.nic.in/wp-content/a.pdf'],
  ]);
  assert.deepEqual(parseCtetHome(page, { url: 'https://ctet.nic.in/', source: { maxItems: 1 } }).map((item) => item.title), ['Result: CTET Dec-2026']);
  const empty = `<ul class="vc_tta-tabs-list">${tab('p1', 'Public Notices')}</ul>${panel('p1', 'Public Notices', '<p class="box">No post to display</p>')}`;
  assert.deepEqual(parseCtetHome(empty, {}), []);
  assert.throws(() => parseCtetHome(NOT_A_LIST, ctxFor(ctet)), LAYOUT);
  assert.throws(() => parseCtetHome(fixture('kvs-notices.html'), ctxFor(ctet)), LAYOUT);
  assert.throws(() => parseCtetHome(`<ul class="vc_tta-tabs-list">${tab('gone', 'Public Notices')}</ul>`, {}), LAYOUT);
  assert.throws(() => parseCtetHome('<ul class="vc_tta-tabs-list"><li><span class="vc_tta-title-text">Public Notices</span></li></ul>', {}), LAYOUT);
});

test('CTET: ticker de-duplication compares titles in any script', () => {
  const page = '<div class="newsticker"><ul class="slides">'
    + '<li><a href="https://ctet.nic.in/hi-1/">सार्वजनिक सूचना: परीक्षा तिथियाँ</a></li>'
    + '<li><a href="https://ctet.nic.in/hi-2/">सीटीईटी परिणाम</a></li></ul></div>'
    + '<ul class="vc_tta-tabs-list"><li><a href="#p1"><span class="vc_tta-title-text">Public Notices</span></a></li></ul>'
    + '<div class="vc_tta-panel" id="p1"><div class="vc_tta-panel-body"><div class="gen-list"><ul>'
    + '<li><a href="/n.pdf">सार्वजनिक सूचना: परीक्षा तिथियाँ</a></li></ul></div></div></div>';
  assert.deepEqual(parseCtetHome(page, { url: 'https://ctet.nic.in/' }).map((item) => item.url), [
    'https://ctet.nic.in/hi-2/',
    'https://ctet.nic.in/n.pdf',
  ]);
});

// ---------------------------------------------------------------- KVS

test('KVS Notifications/Recruitment: dated PDF rows, newest first', () => {
  const items = parseS3waasDocuments(fixture('kvs-recruitment.html'), ctxFor(kvsRecruitment));
  assert.equal(items.length, 10);
  assert.deepEqual(items[0], {
    title: 'Select Panel for the post of Post Graduate Teacher (Physics, Chemistry, Biology) in KVS and NVS through Direct Recruitment against recruitment notification no. 01/2025',
    url: 'https://cdnbbsr.s3waas.gov.in/s32d2ca7eedf739ef4c3800713ec482e1a/uploads/2026/12/2026121220.pdf',
    publishedAt: '2026-12-11T18:30:00.000Z', // 12/12/2026, 00:00 IST
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  assert.deepEqual(items[1], {
    title: 'Notice for Extension of last date of application for filling up the post of Executive Engineer and Assistant Director through transfer on deputation basis against advertisement no. 03/2026',
    url: 'https://cdnbbsr.s3waas.gov.in/s32d2ca7eedf739ef4c3800713ec482e1a/uploads/2026/11/2026112359.pdf',
    publishedAt: '2026-11-22T18:30:00.000Z', // 23/11/2026
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  assert.equal(items[7].title, 'Advertisement No. 05/2026 – Filling up the post of Deputy Commissioner through Direct Recruitment in Kendriya Vidyalaya Sangathan.');
  assert.equal(items[7].publishedAt, '2026-09-30T18:30:00.000Z'); // 01/10/2026
  assert.equal(items[9].publishedAt, '2026-09-16T18:30:00.000Z'); // 17/09/2026
  for (const item of items) {
    assertRawItemShape(item);
    assert.match(item.url, /^https:\/\/cdnbbsr\.s3waas\.gov\.in\/.+\.pdf$/);
    assert.doesNotMatch(item.title, BOILERPLATE);
  }
  assert.ok(items.every((item, i) => i === 0 || item.publishedAt <= items[i - 1].publishedAt), 'newest first');
});

test('KVS Updates: 20 dated rows from page 1, newest first, capped by maxItems', () => {
  const html = fixture('kvs-notices.html');
  const items = parseS3waasDocuments(html, ctxFor(kvsNotices));
  assert.equal(items.length, 20);
  assert.deepEqual(items.slice(0, 3).map((item) => [item.publishedAt, item.title, item.url.split('/').pop()]), [
    ['2026-12-11T18:30:00.000Z', 'Select Panel for the post of Post Graduate Teacher (Physics, Chemistry, Biology) in KVS and NVS through Direct Recruitment against recruitment notification no. 01/2025', '2026121220.pdf'],
    ['2026-12-10T18:30:00.000Z', 'Select Panel for the post of Vice Principal in KVS through Direct Recruitment against recruitment notification no. 01/2025.', '2026121130.pdf'],
    ['2026-12-10T18:30:00.000Z', 'Select Panel for the post of Principal in KVS and NVS through Direct Recruitment against recruitment notification no. 01/2025.', '2026121136.pdf'],
  ]);
  assert.equal(items[3].title, 'Final seniority list for the post of TGT (P&HE, WE, AE), Librarian, H.M. & PRT Music for the year 2026.');
  assert.equal(items[19].publishedAt, '2026-11-17T18:30:00.000Z'); // 18/11/2026
  for (const item of items) assertRawItemShape(item);
  assert.equal(new Set(items.map((item) => item.url)).size, 20);
  assert.ok(items.every((item, i) => i === 0 || item.publishedAt <= items[i - 1].publishedAt), 'newest first');
  assert.equal(parseS3waasDocuments(html, ctxFor({ ...kvsNotices, maxItems: 2 })).length, 2);
});

test('S3WaaS documents table: sorts by date, keeps undated rows last, finds the date column by header, detects layout changes', () => {
  const row = (title, date, href) => `<tr><td><span class="notification-image"><img alt="pdf document"></span><strong> ${title}</strong></td>`
    + `${date === undefined ? '' : `<td class="text-center">${date}</td>`}<td class="text-right"><a target="_blank" href="${href}" aria-label="View">`
    + `<img alt="View"></a><a download href="${href}"><img alt="Download"></a></td></tr>`;
  const table = (withDate, rows) => `<table class="documents-table"><thead><tr><th scope="col">Name</th>${withDate ? '<th>Published On</th>' : ''}`
    + `<th>View / Download</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  const ctx = { url: 'https://kvs.gov.in/en/updates/' };
  const items = parseS3waasDocuments(table(true, [
    row('Older &amp; notice', '01/12/2026', '/a.pdf'),
    row('No date', '', '/b.pdf'),
    row('Newer', '05/12/2026', 'https://cdnbbsr.s3waas.gov.in/c.pdf'),
    row('Duplicate link', '06/12/2026', '/a.pdf'),
    row('No link', '07/12/2026', '#'),
  ]), ctx);
  assert.deepEqual(items.map((item) => [item.title, item.url, item.publishedAt]), [
    ['Duplicate link', 'https://kvs.gov.in/a.pdf', '2026-12-05T18:30:00.000Z'],
    ['Newer', 'https://cdnbbsr.s3waas.gov.in/c.pdf', '2026-12-04T18:30:00.000Z'],
    ['No date', 'https://kvs.gov.in/b.pdf', null],
  ]);
  const undated = parseS3waasDocuments(table(false, [row('Only title', undefined, '/x.pdf')]), ctx);
  assert.deepEqual(undated.map((item) => [item.title, item.publishedAt, item.publishedPrecision]), [['Only title', null, null]]);
  assert.deepEqual(parseS3waasDocuments(table(true, []), ctx), []);
  assert.throws(() => parseS3waasDocuments(NOT_A_LIST, ctxFor(kvsNotices)), LAYOUT);
  assert.throws(() => parseS3waasDocuments(fixture('ctet-notices.html'), ctxFor(kvsNotices)), LAYOUT);
  assert.throws(() => parseS3waasDocuments('<table class="documents-table"><tr><td>x</td></tr></table>', ctx), LAYOUT);
});
