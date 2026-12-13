import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRrbBoard, rrbBoardSource, RRB_BOARDS, ENABLED_RRB_BOARDS, sources as rrbSources } from '../src/adapters/rrb.js';
import { parseSscWr, parseSscMpr, parseSscPostedDate, sscPhase, sources as sscSources } from '../src/adapters/ssc.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const ctxFor = (source, overrides = {}) => ({ source, url: source.url, fetchedAt: '2026-12-12T08:00:00.000Z', ...overrides });
const LAYOUT = { message: /^layout_changed: / };

const chandigarh = rrbBoardSource('chandigarh');
const [sscWr, sscMpr] = sscSources;

// ---------- RRB ----------

test('RRB board page: exact first item from the Pre-Examination list', () => {
  const items = parseRrbBoard(fixture('rrb-chandigarh.html'), ctxFor(chandigarh));
  assert.deepEqual(items[0], {
    title: 'CEN 06/2026: Notification',
    url: 'https://rrb.indianrailways.gov.in/getdata?loc=chandigarh&cenum=06/2026&category=Notification#2026-12-12',
    publishedAt: '2026-12-11T18:30:00.000Z',
    publishedPrecision: 'date',
    exam: 'CEN 06/2026',
    noticeType: 'Notification',
    key: '06/2026|Notification|2026-12-12',
  });
});

test('RRB board page: one item per (CEN, category, date) entry, newest first', () => {
  const items = parseRrbBoard(fixture('rrb-chandigarh.html'), ctxFor(chandigarh));
  assert.equal(items.length, 8, '9 entries; only the second 05/2026 Objection Tracker on 08-12-2026 is an exact repeat');
  assert.deepEqual(items.map((item) => [item.title, item.publishedAt.slice(0, 10)]), [
    ['CEN 06/2026: Notification', '2026-12-11'],
    ['CEN 07/2026: Application (Special Notice)', '2026-12-11'],
    ['CEN 06/2026: Mock Test Link', '2026-12-11'],
    ['CEN 06/2026: City Intimation (Exam)', '2026-12-11'],
    ['CEN 06/2026: City Intimation (Exam)', '2026-12-10'],
    ['CEN 05/2026: Objection Tracker', '2026-12-07'],
    ['CEN 04/2026: Objection Tracker', '2026-11-17'],
    ['CEN 06/2026: Notification', '2026-10-14'],
  ]);
  // A later update under an existing href is a separate item, so its first-seen time is its own.
  const notifications = items.filter((item) => item.url.includes('cenum=06/2026&category=Notification#'));
  assert.deepEqual(notifications.map((item) => item.key), ['06/2026|Notification|2026-12-12', '06/2026|Notification|2026-10-15']);
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
  assert.equal(new Set(items.map((item) => item.key)).size, items.length);
  // Keys never name the board, so national entries listed by several boards are one notice.
  for (const item of items) assert.doesNotMatch(item.key, /chandigarh/);
});

test('RRB board page: the same entry on two boards has the same key and different links', () => {
  const html = fixture('rrb-chandigarh.html');
  const mumbai = rrbBoardSource('mumbai');
  const a = parseRrbBoard(html, ctxFor(chandigarh))[0];
  const b = parseRrbBoard(html.replaceAll('loc=chandigarh', 'loc=mumbai'), ctxFor(mumbai))[0];
  assert.equal(a.key, b.key);
  assert.notEqual(a.url, b.url);
});

test('RRB board page: decodes &nbsp; and encodes spaces in hrefs', () => {
  const items = parseRrbBoard(fixture('rrb-chandigarh.html'), ctxFor(chandigarh));
  for (const item of items) {
    assert.doesNotMatch(`${item.title}|${item.exam}`, /&nbsp;| |\s{2}/);
    assert.match(item.exam, /^CEN \d{2}\/\d{4}$/);
    assert.doesNotMatch(item.url, / /);
  }
  assert.equal(items[1].url, 'https://rrb.indianrailways.gov.in/getdata?loc=chandigarh&cenum=07/2026&category=Application%20(Special%20Notice)#2026-12-12');
  assert.equal(items[1].noticeType, 'Application (Special Notice)');
});

test('RRB board page: respects maxItems and falls back to the source URL as base', () => {
  const items = parseRrbBoard(fixture('rrb-chandigarh.html'), { source: { ...chandigarh, maxItems: 2 } });
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://rrb.indianrailways.gov.in/getdata?loc=chandigarh&cenum=06/2026&category=Notification#2026-12-12');
});

test('RRB board page: layout_changed when anchors are missing, [] for empty lists', () => {
  assert.throws(() => parseRrbBoard('<html><body>Request Rejected</body></html>', ctxFor(chandigarh)), LAYOUT);
  assert.throws(() => parseRrbBoard('<section class="announcement_sec"><ul id="other"></ul></section>', ctxFor(chandigarh)), LAYOUT);
  assert.throws(
    () => parseRrbBoard('<section class="announcement_sec"><ul id="notificationsCollectData"><li>text only</li></ul></section>', ctxFor(chandigarh)),
    LAYOUT,
  );
  const empty = '<section class="announcement_sec"><ul id="notificationsCollectData" class="nti"> </ul>'
    + '<ul id="tenderCollectData"></ul><ul id="recuitmentCollectData"></ul></section>';
  assert.deepEqual(parseRrbBoard(empty, ctxFor(chandigarh)), []);
});

test('RRB SourceDefs: five boards sharing one parser, factory covers all 21 boards', () => {
  assert.equal(RRB_BOARDS.length, 21);
  assert.deepEqual(rrbSources.map((source) => source.id), ENABLED_RRB_BOARDS.map((slug) => `rrb-${slug}`));
  assert.equal(rrbSources.length, 5);
  for (const slug of RRB_BOARDS) assert.equal(rrbBoardSource(slug).url, `https://rrb.indianrailways.gov.in/${slug}`);
  assert.throws(() => rrbBoardSource('atlantis'), /unknown RRB board/);
  for (const source of rrbSources) {
    assert.equal(source.category, 'rrb');
    assert.equal(source.parse, parseRrbBoard);
  }
  assert.equal(rrbBoardSource('mumbai').name, 'RRB Mumbai notices');
});

// ---------- SSC Western Region ----------

test('SSC WR: exact first item, newest first, commented-out notice ignored', () => {
  const items = parseSscWr(fixture('ssc-wr.html'), ctxFor(sscWr));
  assert.deepEqual(items[0], {
    title: 'Annual Departmental Typing Test (English/Hindi) and Stenographer Skill Test (English/Hindi) (80/100/ 120 WPM) Examination 2026 is to be held in the 1st week of March-2027-reg',
    url: 'https://www.sscwr.net/noticeboard/Annual%20DepartmentalExam-2026.pdf',
    publishedAt: '2026-12-07T18:30:00.000Z',
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  assert.equal(items.length, 5);
  assert.deepEqual(items.map((item) => item.publishedAt), [
    '2026-12-07T18:30:00.000Z',
    '2026-12-03T18:30:00.000Z',
    '2026-05-06T18:30:00.000Z',
    '2024-01-03T18:30:00.000Z',
    null,
  ]);
  assert.equal(items[4].title, 'NOTICE/INSTRUCTION TO CANDIDATE REGARDING SSC EXAM');
  assert.equal(items[4].publishedPrecision, null);
  assert.ok(!items.some((item) => item.url.includes('notice_01092025')), 'notice inside an HTML comment is skipped');
});

test('SSC WR: keeps UTF-8 punctuation and reads the Selection Posts phase', () => {
  const second = parseSscWr(fixture('ssc-wr.html'), ctxFor(sscWr))[1];
  assert.equal(second.url, 'https://www.sscwr.net/noticeboard/WR11725%20DV%20Schedule%20Notice_04122026.pdf');
  assert.match(second.title, /^Notice of Document Verification Schedule of Post Category WR11725 – Telecom Assistant,/);
  assert.equal(second.exam, 'Selection Posts Phase-XIII/2025');
});

test('SSC WR: layout_changed when anchors are missing, [] for an empty list', () => {
  assert.throws(() => parseSscWr('<html><body>maintenance</body></html>', ctxFor(sscWr)), LAYOUT);
  assert.throws(() => parseSscWr('<div id="lyr1"><p>no list</p></div>', ctxFor(sscWr)), LAYOUT);
  assert.throws(() => parseSscWr('<div id="lyr1"><ul><li><a href="x.pdf">x</a></li></ul></div>', ctxFor(sscWr)), LAYOUT);
  assert.throws(() => parseSscWr('<div id="lyr1"><ul><li><a href="x.pdf" class="my-link">x</a></li></ul></div>', ctxFor(sscWr)), LAYOUT);
  assert.deepEqual(parseSscWr('<div id="lyr1"> <ul> </ul> </div>', ctxFor(sscWr)), []);
});

// ---------- SSC MPR ----------

test('SSC MPR: exact first item uses the English title and resolves ../ links', () => {
  const items = parseSscMpr(fixture('ssc-mpr.html'), ctxFor(sscMpr));
  assert.deepEqual(items[0], {
    title: 'TENTATIVE LIST OF INELIGIBLE CANDIDATES/TENTATIVE LIST OF PROVISIONALLY ELIGIBLE CANDIDATES IN RESPECT OF Assistant Curator (Arabic Manuscript) ,POST CATEGORY MP13225, SELECTION POSTS/PHASE-XIII/2025 -reg',
    url: 'https://www.sscmpr.gov.in/newlook/downloads/noticeboard/MP13225_Tentative_Rejection_04122026.pdf',
    publishedAt: '2026-12-03T18:30:00.000Z',
    publishedPrecision: 'date',
    exam: 'Selection Posts Phase-XIII/2025',
    noticeType: null,
  });
});

test('SSC MPR: count, order, absolute links and multi-line titles', () => {
  const items = parseSscMpr(fixture('ssc-mpr.html'), ctxFor(sscMpr));
  assert.equal(items.length, 5);
  assert.deepEqual(items.map((item) => item.publishedAt.slice(0, 10)), ['2026-12-03', '2026-12-02', '2026-12-01', '2025-10-23', '2025-06-16']);
  assert.equal(items[1].title, 'Final List of Ineligible Candidates and List of Provisionally Eligible Candidates in respect of “Technical Officer (Storage & Research)”, Post Category MP10825, Selection Posts/ Phase-XIII/2025.');
  assert.equal(items[3].title, 'Self-Slot Selection for Tier 1 CHSLE 2025 by the candidates.');
  assert.equal(items[3].url, 'https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/Approved%20Notice%20Slot%20Selection%2022102025.pdf');
  assert.equal(items[4].url, 'https://www.sscmpr.org/index.php?Page=sel_post_2024_phase_12_dov_17062025');
  assert.equal(items[4].exam, 'Selection Posts Phase-XII/2024');
});

test('SSC MPR: decodes entities once and falls back to the link text', () => {
  const html = '<ul class="ssc-left-uls">'
    + '<li><a href="a.pdf"><div class="addnew-class"><span>Admit card &amp; &quot;CGL&quot; &amp;lt;tier&amp;gt;</span></div></a>'
    + '<div class="ssc-posted">Posted Date : 08, April - 2026</div></li>'
    + '<li><a href="b.pdf">हिंदी सूचना &amp; notice<div class="addnew-class"><span> </span></div></a>'
    + '<div class="ssc-posted">Posted Date : 07, April - 2026</div></li></ul>';
  const items = parseSscMpr(html, ctxFor(sscMpr));
  assert.equal(items[0].title, 'Admit card & "CGL" &lt;tier&gt;');
  assert.equal(items[0].publishedAt, '2026-04-07T18:30:00.000Z');
  assert.equal(items[1].title, 'हिंदी सूचना & notice');
  assert.equal(items[1].url, 'https://www.sscmpr.gov.in/newlook/site/b.pdf');
});

test('SSC MPR: layout_changed when anchors are missing, [] for an empty list', () => {
  assert.throws(() => parseSscMpr('<html><body>404</body></html>', ctxFor(sscMpr)), LAYOUT);
  assert.throws(() => parseSscMpr('<ul class="ssc-left-uls"><li>no link</li></ul>', ctxFor(sscMpr)), LAYOUT);
  assert.deepEqual(parseSscMpr('<ul class="ssc-left-uls">\n</ul>', ctxFor(sscMpr)), []);
});

// ---------- SSC helpers and SourceDefs ----------

test('SSC posted dates parse as 00:00 IST; invalid dates are null', () => {
  assert.deepEqual(parseSscPostedDate('19, Nov-2026 '), { publishedAt: '2026-11-18T18:30:00.000Z', publishedPrecision: 'date' });
  assert.equal(parseSscPostedDate('Posted Date : 04, Dec - 2026').publishedAt, '2026-12-03T18:30:00.000Z');
  assert.equal(parseSscPostedDate('\n   08, April - 2026\n ').publishedAt, '2026-04-07T18:30:00.000Z');
  assert.equal(parseSscPostedDate('31, Feb-2026'), null);
  assert.equal(parseSscPostedDate('soon'), null);
  assert.equal(parseSscPostedDate(undefined), null);
  assert.equal(sscPhase('Selection Posts/ Phase-XIII/2025.'), 'Selection Posts Phase-XIII/2025');
  assert.equal(sscPhase('CGL 2026 notice'), null);
});

test('SourceDefs follow the registry rules', () => {
  const all = [...sscSources, ...rrbSources];
  assert.deepEqual(sscSources.map((source) => source.id), ['ssc-wr', 'ssc-mpr']);
  assert.equal(new Set(all.map((source) => source.id)).size, all.length);
  for (const source of all) {
    assert.match(source.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(source.name);
    assert.ok(['ssc', 'rrb'].includes(source.category));
    assert.equal(source.type, 'official');
    assert.equal(source.format, 'html');
    assert.equal(source.verified, false);
    assert.equal(typeof source.parse, 'function');
    assert.ok(Number.isInteger(source.pollMinutes) && source.pollMinutes >= 5 && source.pollMinutes % 5 === 0);
    assert.match(source.url, /^https:\/\//);
    assert.match(source.officialSite, /^https:\/\//);
  }
  assert.ok(sscSources.every((source) => source.category === 'ssc'));
});
