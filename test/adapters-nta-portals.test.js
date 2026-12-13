// Fixture-based tests for src/adapters/nta-portals.js. The fixture is the live
// https://cuet.nta.nic.in/ home page captured on 2026-12-13 (untrimmed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCuetNotices, s3waasUploadDate, sources } from '../src/adapters/nta-portals.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const [cuet] = sources;
const ctxFor = (source, extra = {}) => ({ source, url: source.url, fetchedAt: '2026-12-13T02:15:00.000Z', ...extra });
const LAYOUT = { message: /^layout_changed: / };
const NOT_A_LIST = '<!DOCTYPE html><html><head><title>Maintenance</title></head><body><p>Site under maintenance</p></body></html>';
const CDN = 'https://cdnbbsr.s3waas.gov.in/s3d1a21da7bca4abff8b0b61b87597de73/uploads';

// The home page's notice column with the given list items, followed by the next column.
const page = (lis, { tab = 'Public Notice' } = {}) => '<div class="scrollable-notices wpb_column vc_column_container vc_col-sm-5">'
  + `<ul class="vc_tta-tabs-list"><li class="vc_tta-tab"><h4><a href="#p1" data-vc-tabs><span class="vc_tta-title-text">${tab}</span></a></h4></li>`
  + '<li class="vc_tta-tab"><h4><a href="#p2" data-vc-tabs><span class="vc_tta-title-text">News &amp; Events</span></a></h4></li></ul>'
  + `<div class="gen-list"><ul>${lis}</ul></div><div class="gen-list"><p>No post to display</p></div></div>`
  + '<div class="wpb_column vc_column_container vc_col-sm-7"><h2>Candidate Activity</h2><ul>'
  + '<li><a href="https://examinationservices.nic.in/ResultoService26/CUET2026/Login">Score Card for CUET(UG) &#8211; 2026</a></li></ul></div>';
const li = (href, title) => `<li><a download href="${href}" title="download" >${title}</a></li>`;

function assertRawItemShape(item) {
  assert.deepEqual(Object.keys(item).sort(), ['exam', 'noticeType', 'publishedAt', 'publishedPrecision', 'title', 'url']);
  assert.ok(item.title.length > 0 && item.title === item.title.trim());
  assert.match(item.url, /^https?:\/\//);
  if (item.publishedAt === null) assert.equal(item.publishedPrecision, null);
  else {
    assert.equal(new Date(item.publishedAt).toISOString(), item.publishedAt);
    assert.equal(item.publishedPrecision, 'date');
  }
}

test('CUET (UG): source definition', () => {
  assert.equal(sources.length, 1);
  assert.equal(cuet.id, 'cuet-ug-notices');
  assert.equal(cuet.category, 'other');
  assert.equal(cuet.type, 'official');
  assert.equal(cuet.format, 'html');
  assert.equal(cuet.url, 'https://cuet.nta.nic.in/');
  assert.equal(cuet.officialSite, 'https://cuet.nta.nic.in');
  assert.equal(cuet.verified, false);
  assert.equal(cuet.pollMinutes, 10);
  assert.ok(cuet.maxItems >= 30 && cuet.maxItems <= 50);
  assert.equal(typeof cuet.accept, 'string');
  assert.equal(cuet.parse, parseCuetNotices);
  assert.equal('version' in cuet, false, 'version comes from ADAPTER_VERSIONS in src/sources.js');
});

test('CUET (UG): parses the Public Notice tab of the live home page, newest first', () => {
  const items = parseCuetNotices(fixture('cuet-ug-notices.html'), ctxFor(cuet));
  assert.equal(items.length, 10);
  assert.deepEqual(items[0], {
    title: 'List of toppers of CUET (UG) – 2026',
    url: `${CDN}/2026/06/20260623268704934.pdf`,
    publishedAt: '2026-06-22T18:30:00.000Z', // 23 Jun 2026, 00:00 IST
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  assert.deepEqual(items[1], {
    title: 'NTA Declares the Result/NTA Scores of Common University Entrance Test (UG) – 2026 – reg.',
    url: `${CDN}/2026/06/20260623716111016.pdf`,
    publishedAt: '2026-06-22T18:30:00.000Z',
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  assert.equal(items[2].title, 'Final Answer Keys for CUET(UG) – 2026');
  assert.equal(items[2].url, `${CDN}/2026/06/202606231857909583.pdf`);
  assert.deepEqual(items.map((item) => item.publishedAt.slice(0, 10)), [
    '2026-06-22', '2026-06-22', '2026-06-22', '2026-06-08', '2026-06-07',
    '2026-05-31', '2026-05-29', '2026-05-26', '2026-05-23', '2026-05-09',
  ]);
  assert.equal(items[9].title, 'Press Briefing Note on Commencement of the Common University Entrance Test (Undergraduate) — CUET (UG) 2026 — on 11 May 2026.');
  for (const item of items) {
    assertRawItemShape(item);
    // Direct official PDFs only: no tab controls, login links or other page furniture.
    assert.match(item.url, /^https:\/\/cdnbbsr\.s3waas\.gov\.in\/.+\.pdf$/);
    assert.doesNotMatch(item.title, /^(Public Notice|News & Events|Score Card|Admit Card|Confirmation Page)/);
    assert.ok(!/&#?\w+;/.test(item.title), 'entities decoded');
  }
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
});

test('CUET (UG): sorts by upload date, keeps undated links last, dedupes, caps and skips other columns', () => {
  const html = page([
    li(`${CDN}/2026/05/20260510111.pdf`, 'Older &amp; listed first'),
    li('/wp-content/uploads/notice.pdf', 'Relative, undated'),
    li(`${CDN}/2026/06/20260623222.pdf`, 'Newer&nbsp;notice'),
    li(`${CDN}/2026/06/20260623222.pdf`, 'Duplicate link'),
    li('javascript:void(0)', 'Script link'),
    li(`${CDN}/2026/06/20260601333.pdf`, '  '),
  ].join(''));
  const items = parseCuetNotices(html, ctxFor(cuet));
  assert.deepEqual(items.map((item) => item.title), ['Newer notice', 'Older & listed first', 'Relative, undated']);
  assert.equal(items[0].publishedAt, '2026-06-22T18:30:00.000Z');
  assert.equal(items[2].url, 'https://cuet.nta.nic.in/wp-content/uploads/notice.pdf');
  assert.equal(items[2].publishedAt, null);
  assert.equal(items[2].publishedPrecision, null);
  const capped = parseCuetNotices(html, ctxFor({ ...cuet, maxItems: 1 }));
  assert.deepEqual(capped.map((item) => item.title), ['Newer notice']);
});

test('CUET (UG): an empty notice tab is an empty list; a missing list is a layout change', () => {
  assert.deepEqual(parseCuetNotices(page(''), ctxFor(cuet)), []);
  assert.throws(() => parseCuetNotices(NOT_A_LIST, ctxFor(cuet)), LAYOUT);
  assert.throws(() => parseCuetNotices(page(li(`${CDN}/2026/06/20260623222.pdf`, 'x'), { tab: 'Gallery' }), ctxFor(cuet)), LAYOUT);
  // Another NTA portal's layout (ugcnet.nta.ac.in style) is not mistaken for the CUET list.
  const otherPortal = '<div id="home" class="tab-pane active"><div class="news-eve-scroll"><ul>'
    + '<li><a href="images/public-notice.pdf" target="_blank">Release of Admit Card</a></li></ul></div></div>';
  assert.throws(() => parseCuetNotices(otherPortal, ctxFor(cuet)), LAYOUT);
});

test('CUET (UG): S3WaaS upload dates need a matching uploads/YYYY/MM folder and a real date', () => {
  assert.equal(s3waasUploadDate(`${CDN}/2026/01/202601031633478370.pdf`), '2026-01-02T18:30:00.000Z');
  assert.equal(s3waasUploadDate(`${CDN}/2025/03/2025030146.PDF`), '2025-02-28T18:30:00.000Z');
  assert.equal(s3waasUploadDate(`${CDN}/2026/02/202601031633478370.pdf`), null, 'folder month differs');
  assert.equal(s3waasUploadDate(`${CDN}/2026/02/20260231123.pdf`), null, 'no 31 Feb');
  assert.equal(s3waasUploadDate(`${CDN}/2026/06/notice-2026.pdf`), null);
  assert.equal(s3waasUploadDate('https://cuet.nta.nic.in/score-card-for-cuetug-2026/'), null);
  assert.equal(s3waasUploadDate('not a url'), null);
});
