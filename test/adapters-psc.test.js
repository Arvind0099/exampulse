// Fixture-based tests for the state Public Service Commission adapters (src/adapters/psc.js).
// Fixtures are the untrimmed pages fetched on 2026-12-13 with the Worker User-Agent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseBpscWhatsNew, parseTnpscPressReleases, parseUppscWhatsNew, isBoilerplate, sources as pscSources, bpscUploadDate,
} from '../src/adapters/psc.js';
import { validateRegistry } from '../src/sources.js';
import { istDate } from '../src/adapters/util.js';

const FETCHED_AT = '2026-12-13T02:10:00.000Z';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const LAYOUT = { message: /^layout_changed: / };
const NOT_A_LIST = '<!DOCTYPE html><html><head><title>Maintenance</title></head><body><p>Site under maintenance</p>'
  + '<ul><li><a href="/rti.html">RTI</a></li><li><a href="/notice.pdf">Notice</a></li></ul></body></html>';

const byId = Object.fromEntries(pscSources.map((source) => [source.id, source]));
const bpsc = byId['bpsc-notices'];
const tnpsc = byId['tnpsc-notices'];
const uppsc = byId['uppsc-notices'];
const ctxFor = (source, extra = {}) => ({ source, url: source.url, fetchedAt: FETCHED_AT, ...extra });
const parseFixture = (source) => source.parse(fixture(`${source.id}.html`), ctxFor(source));

function assertRawItemShape(item, { keyed = false } = {}) {
  const keys = ['exam', 'noticeType', 'publishedAt', 'publishedPrecision', 'title', 'url'];
  assert.deepEqual(Object.keys(item).sort(), keyed ? [...keys, 'key'].sort() : keys);
  assert.ok(item.title.length > 0 && item.title === item.title.trim());
  assert.doesNotMatch(item.title, /<|&(?:amp|nbsp|#\d+);/, 'no markup or undecoded entities');
  assert.match(item.url, /^https?:\/\/[^/]+\//);
  assert.doesNotThrow(() => new URL(item.url));
  if (item.publishedAt === null) assert.equal(item.publishedPrecision, null);
  else {
    assert.equal(new Date(item.publishedAt).toISOString(), item.publishedAt);
    assert.equal(item.publishedPrecision, 'date');
  }
}

// ---------------------------------------------------------------- source definitions

test('PSC sources: SourceDef fields, no version, and a valid registry once versioned', () => {
  assert.deepEqual(pscSources.map((source) => source.id), ['bpsc-notices', 'tnpsc-notices', 'uppsc-notices']);
  for (const source of pscSources) {
    assert.equal(source.category, 'other');
    assert.equal(source.type, 'official');
    assert.equal(source.format, 'html');
    assert.equal(source.verified, false);
    assert.equal(source.pollMinutes, 10);
    assert.ok(source.maxItems >= 30 && source.maxItems <= 50);
    assert.equal(typeof source.parse, 'function');
    assert.equal(typeof source.accept, 'string');
    assert.equal('version' in source, false, 'version comes from ADAPTER_VERSIONS in src/sources.js');
    assert.match(source.url, /^https:\/\//);
    assert.equal(new URL(source.url).hostname.replace(/^www\./, ''), new URL(source.officialSite).hostname.replace(/^www\./, ''));
  }
  assert.deepEqual(validateRegistry(pscSources.map((source) => ({ ...source, version: '1' }))), []);
});

// ---------------------------------------------------------------- BPSC

test('BPSC: parses the What\'s New list into direct PDF links, dated from the upload stamp in each file name', () => {
  const items = parseFixture(bpsc);
  assert.equal(items.length, 10);
  assert.deepEqual(items[0], {
    title: 'Important Notice: For the post of Exploration & Excavation Officer/Assistant Director (Conservation)/ Conservation Officer under Art & Culture Dept., Govt. of Bihar. (Advt. No. 27/2026)',
    url: 'https://bpsc.bihar.gov.in/wp-content/uploads/BPSC_content/Notices/Important-Notice-272026-Exploration-Excavation-Officer-Art-Culture-Dept_BPSC-20261207-k1n7fl.pdf',
    publishedAt: '2026-12-06T18:30:00.000Z',
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
  });
  const dated = items.filter((item) => item.publishedAt).map((item) => Date.parse(item.publishedAt));
  assert.deepEqual([...dated].sort((a, b) => b - a), dated, 'dated items newest first');
  assert.ok(items.some((item) => item.url.endsWith('DV-Program-Integrated-71st-CCE_BPSC-20261118-vwk9rz.pdf') && item.publishedAt === '2026-11-17T18:30:00.000Z'));
  assert.ok(items.some((item) => item.title === 'Facility to Candidates to update data in Profile Tab in Online Application System.'));
  for (const item of items) {
    assertRawItemShape(item);
    assert.match(item.url, /^https:\/\/bpsc\.bihar\.gov\.in\/wp-content\/uploads\/.+\.pdf$/);
    assert.equal(isBoilerplate(item.title), false);
  }
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
});

test('bpscUploadDate reads real dates only', () => {
  assert.equal(bpscUploadDate('https://bpsc.bihar.gov.in/x/Notice_BPSC-20261207-k1n7fl.pdf'), '2026-12-06T18:30:00.000Z');
  assert.equal(bpscUploadDate('https://bpsc.bihar.gov.in/x/Notice_BPSC-20261332-k1n7fl.pdf'), null);
  assert.equal(bpscUploadDate('https://bpsc.bihar.gov.in/x/Notice.pdf'), null);
});

test('BPSC: skips boilerplate and javascript links, dedupes, caps, and returns [] for an empty list', () => {
  const page = '<h2 class="elementor-heading-title elementor-size-default">What&#8217;s New</h2>'
    + '<div class="elementor-shortcode">'
    + '<li> <a href="/wp-content/uploads/a.pdf"><b>Results</b>: Exam &amp; Interview</a></li>'
    + '<li> <a href="/wp-content/uploads/a.pdf">Duplicate link</a></li>'
    + '<li> <a href="/rti/">RTI Act manual</a></li>'
    + '<li> <a href="/tender-notices/">Tender Notice for printing</a></li>'
    + '<li> <a href="javascript:void(0)">Script link</a></li>'
    + '<li> <a href="https://bpsc.bihar.gov.in/b.pdf">Admit Card notice</a></li>'
    + '</div><ul><li><a href="/outside.pdf">Outside the list</a></li></ul>';
  const items = parseBpscWhatsNew(page, { url: bpsc.url });
  assert.deepEqual(items.map((item) => [item.title, item.url]), [
    ['Results: Exam & Interview', 'https://bpsc.bihar.gov.in/wp-content/uploads/a.pdf'],
    ['Admit Card notice', 'https://bpsc.bihar.gov.in/b.pdf'],
  ]);
  assert.equal(parseBpscWhatsNew(page, { url: bpsc.url, source: { maxItems: 1 } }).length, 1);
  assert.deepEqual(parseBpscWhatsNew('<h2 class="x">What\'s New</h2><div class="elementor-shortcode"></div>', {}), []);
});

test('BPSC: layout_changed when the list is missing or holds no usable links', () => {
  assert.throws(() => parseBpscWhatsNew(NOT_A_LIST, ctxFor(bpsc)), LAYOUT);
  assert.throws(() => parseBpscWhatsNew(fixture('tnpsc-notices.html'), ctxFor(bpsc)), LAYOUT);
  assert.throws(() => parseBpscWhatsNew('', ctxFor(bpsc)), LAYOUT);
  const noLinks = '<h2>What\'s New</h2><div class="elementor-shortcode"><li>Text only</li><li><a>no href</a></li></div>';
  assert.throws(() => parseBpscWhatsNew(noLinks, ctxFor(bpsc)), LAYOUT);
});

// ---------------------------------------------------------------- TNPSC

test('TNPSC: parses the press release table with dates, PR-number keys and direct PDF links', () => {
  const items = parseFixture(tnpsc);
  assert.equal(items.length, 40, '134 rows, capped at maxItems');
  assert.deepEqual(items[0], {
    title: 'Posts in Combined Technical Services Examination (Interview Posts vide., Notification No. 08/2026 dated 31.08.2026 and Addendum Nos.8A/2026 dated 05.11.2026 & 8B/2026 dated 01.12.2026) – (CBT Mode) – Download Hall Ticket – Press release regarding.',
    url: 'https://www.tnpsc.gov.in/Document/PressEnglish/Press%20Release%20-%20English.pdf#pr-134-2026',
    publishedAt: '2026-12-07T18:30:00.000Z', // 08/12/2026, 00:00 IST
    publishedPrecision: 'date',
    exam: null,
    noticeType: null,
    key: 'press release 134/2026',
  });
  assert.deepEqual(items.slice(1, 3).map((item) => [item.key, item.publishedAt, item.url]), [
    ['press release 133/2026', '2026-12-07T18:30:00.000Z', 'https://www.tnpsc.gov.in/Document/PressEnglish/Press%20Release%20-%202027%20.pdf#pr-133-2026'],
    ['press release 132/2026', '2026-12-03T18:30:00.000Z', 'https://www.tnpsc.gov.in/Document/PressEnglish/Press%20Release.pdf#pr-132-2026'],
  ]);
  assert.equal(items[1].title, 'Press Release relating to Publication of Annual Planner for the Year 2027 - Tentative Schedule of Examinations to be conducted by the Tamil Nadu Public Service Commission.');
  assert.equal(items[39].key, 'press release 95/2026');
  let previous = Infinity;
  for (const item of items) {
    assertRawItemShape(item, { keyed: true });
    assert.match(item.url, /^https:\/\/www\.tnpsc\.gov\.in\/Document\/PressEnglish\/[^#]+\.pdf#pr-\d+-2026$/i);
    assert.equal(isBoilerplate(item.title), false);
    const ms = Date.parse(item.publishedAt);
    assert.ok(ms <= previous, 'newest first');
    previous = ms;
  }
});

test('TNPSC: reused PDF file names stay separate notices with their own key and URL', () => {
  const items = parseTnpscPressReleases(fixture('tnpsc-notices.html'), ctxFor({ ...tnpsc, maxItems: 1000 }));
  assert.equal(items.length, 134);
  assert.equal(new Set(items.map((item) => item.key)).size, 134);
  assert.equal(new Set(items.map((item) => item.url)).size, 134);
  const shared = items.filter((item) => item.url.startsWith('https://www.tnpsc.gov.in/Document/PressEnglish/English.pdf#'));
  assert.deepEqual(shared.map((item) => [item.key, istDate(item.publishedAt)]), [
    ['press release 99/2026', '2026-08-18'],
    ['press release 44/2026', '2026-04-28'],
  ]);
  // Every key names the release, never the page, so the identity survives a reused file name.
  for (const item of items) assert.match(item.key, /^press release \d+\/2026$/);
});

test('TNPSC: unnumbered rows keep the bare PDF link; empty tables give []; boilerplate is skipped', () => {
  const head = '<table class="table table-striped"><thead><tr><th id="ContentPlaceHolder1_thPRNo">Press Release No. </th>'
    + '<th>Date</th><th>Press Release </th><th>View</th></tr></thead><tbody>';
  const row = (no, date, title, href) => `<tr><td>${no}</td><td>${date}</td><td>${title}</td><td><a href="${href}" class="viewlink">View</a></td></tr>`;
  const page = head
    + row('', '01/12/2026', 'Hall ticket &amp; schedule', '../Document/PressEnglish/HT.pdf')
    + row('12/2026', '02/12/2026', 'RTI disclosure under Section 4(1)(b)', '../Document/rti.pdf')
    + row('13/2026', 'not a date', 'Results published', '../Document/PressEnglish/R.pdf')
    + '</tbody></table>';
  const items = parseTnpscPressReleases(page, { url: tnpsc.url });
  assert.deepEqual(items.map((item) => [item.title, item.url, item.publishedAt, item.key ?? null]), [
    ['Hall ticket & schedule', 'https://www.tnpsc.gov.in/Document/PressEnglish/HT.pdf', '2026-11-30T18:30:00.000Z', null],
    ['Results published', 'https://www.tnpsc.gov.in/Document/PressEnglish/R.pdf#pr-13-2026', null, 'press release 13/2026'],
  ]);
  assert.deepEqual(parseTnpscPressReleases(`${head}</tbody></table>`, { url: tnpsc.url }), []);
});

test('TNPSC: layout_changed when the table is missing or its columns change', () => {
  assert.throws(() => parseTnpscPressReleases(NOT_A_LIST, ctxFor(tnpsc)), LAYOUT);
  assert.throws(() => parseTnpscPressReleases(fixture('bpsc-notices.html'), ctxFor(tnpsc)), LAYOUT);
  const twoColumns = '<table><tr><th>Press Release No.</th><th>Title</th></tr><tr><td>1/2026</td><td>Only two cells</td></tr></table>';
  assert.throws(() => parseTnpscPressReleases(twoColumns, ctxFor(tnpsc)), LAYOUT);
  assert.throws(() => parseTnpscPressReleases('<th>Press Release No.</th> but no closing table tag', ctxFor(tnpsc)), LAYOUT);
});

// ---------------------------------------------------------------- UPPSC

test('UPPSC: parses the home page What\'s New marquee using the full title attribute', () => {
  const items = parseFixture(uppsc);
  assert.equal(items.length, 26);
  assert.deepEqual(items[0], {
    title: 'NOTICE REGARDING ANSWER KEY FOR ADVT. NO. A-1/E-1/2026, COMBINED STATE / UPPER SUBORDINATE SERVICES (PRE.) EXAMINATION - 2026',
    url: 'https://uppsc.up.nic.in/Open_PDF_DB.aspx?I4PnQ0tBagl8gTp44jEYdZ7bJ9EmQn9n',
    publishedAt: null, // "Visible upto : 19/12/2026" is an expiry date, not a publication date
    publishedPrecision: null,
    exam: null,
    noticeType: null,
  });
  assert.deepEqual(items.slice(1, 3).map((item) => item.title), [
    'NOTICE REGARDING DISTRICT INFORMATION SLIP/ADMIT CARD FOR ADVT. NO:-D-6/E-1/2026, CHIKITSA ADHIKARI (AYURVED) (SCREENING) EXAM- 2025, DATED:-20/12/2026',
    'NOTICE REGARDING DISTRICT INFORMATION SLIP/ADMIT CARD FOR ADVT. NO:-D-6/E-1/2026, MEDICAL OFFICER COMMUNITY HEALTH (AYURVEDIC AND UNANI) (SCREENING) EXAM- 2025, DATED:-19/12/2026',
  ]);
  // Tokens with "+" and "/" are kept as the site wrote them.
  assert.equal(items[4].url, 'https://uppsc.up.nic.in/Open_PDF_DB.aspx?I4PnQ0tBagldjThZjoT+Rp+wwdWl3whS');
  // A title attribute ending in "..." loses the dots; the newline inside a title becomes a space.
  assert.equal(items[6].title, 'RESULT OF ADVT. NO:-D-1/E-1/2026, MEDICAL EDUCATION DEPARTMENT U.P. (ALLOPATHY) / PROFESSOR ANESTHESIOLOGY, S-08/05');
  assert.equal(items[14].title, 'LIST OF PROVISIONALLY SELECTED CANDIDATES IN ADVT. NO. A-5/E-1/2025, ASSISTANT TEACHER TRAINED GRADUATE (M./F.) EXAM 2025, SUBJECT-URDU');
  assert.equal(items[25].title, 'UPPSC Exam Calendar 2026');
  for (const item of items) {
    assertRawItemShape(item);
    assert.match(item.url, /^https:\/\/uppsc\.up\.nic\.in\/Open_PDF_DB\.aspx\?[A-Za-z0-9+/=]+$/);
    assert.doesNotMatch(item.title, /\.\.$/);
    assert.equal(isBoilerplate(item.title), false);
  }
  assert.equal(new Set(items.map((item) => item.url)).size, items.length);
});

test('UPPSC: falls back to the link text, skips boilerplate, and stops at the marquee end', () => {
  const page = '<div id="ctl00_MainContent_Div_Whats_New" class="post-sec circular"><marquee>'
    + "<li> 1. <a title='RESULT OF EXAM &amp; INTERVIEW > 2026...' href=Open_PDF_DB.aspx?AB+c/1 target=_Blank>RESULT..</a></li>"
    + '<li> 2. <a href=Open_PDF_DB.aspx?XYZ target=_Blank>NOTICE FOR ADMIT CARD..</a></li>'
    + "<li> 3. <a title='Screen Reader Access' href=FooterPages/ScreenAccess.aspx>Screen Reader</a></li>"
    + "<li> 4. <a title='Tender for stationery' href=Open_PDF_DB.aspx?T1>Tender</a></li>"
    + '</marquee></div><ul><li><a title="Outside" href="Open_PDF.aspx?OUT">Outside</a></li></ul>';
  const items = parseUppscWhatsNew(page, { url: 'https://uppsc.up.nic.in/Default.aspx' });
  assert.deepEqual(items.map((item) => [item.title, item.url]), [
    ['RESULT OF EXAM & INTERVIEW > 2026', 'https://uppsc.up.nic.in/Open_PDF_DB.aspx?AB+c/1'],
    ['NOTICE FOR ADMIT CARD', 'https://uppsc.up.nic.in/Open_PDF_DB.aspx?XYZ'],
  ]);
  assert.deepEqual(parseUppscWhatsNew('<div id="ctl00_MainContent_Div_Whats_New"><marquee></marquee></div>', {}), []);
});

test('UPPSC: layout_changed when the What\'s New container is missing or holds no usable links', () => {
  assert.throws(() => parseUppscWhatsNew(NOT_A_LIST, ctxFor(uppsc)), LAYOUT);
  assert.throws(() => parseUppscWhatsNew(fixture('bpsc-notices.html'), ctxFor(uppsc)), LAYOUT);
  assert.throws(() => parseUppscWhatsNew('<div id="ctl00_MainContent_Div_Whats_New"><marquee><li>1. text</li></marquee>', ctxFor(uppsc)), LAYOUT);
});

// ---------------------------------------------------------------- shared

test('PSC boilerplate filter: site furniture out, exam notices in', () => {
  for (const title of ['RTI', 'Right to Information', 'TNPSC Manual on RTI, 2005', 'Limited Tender for videography', 'E-Tender notice',
    'Screen Reader Access', 'Sitemap', 'Site Map', 'Hindi Font', 'Contact Us', 'Feedback', 'Disclaimer']) {
    assert.equal(isBoilerplate(title), true, title);
  }
  for (const title of ['Results: Research Officer (Preliminary) Competitive Examination', 'Admit card for Group IV', 'Answer key',
    'Notification No. 14/2026', 'Partial modification of exam dates', 'Departmental Examinations - December 2026']) {
    assert.equal(isBoilerplate(title), false, title);
  }
});

test('PSC parsers: a list holding only boilerplate is empty, not a layout change', () => {
  const bpscPage = '<h2>What\'s New</h2><div class="elementor-shortcode"><li><a href="/rti/">RTI</a></li></div>';
  assert.deepEqual(parseBpscWhatsNew(bpscPage, ctxFor(bpsc)), []);
  const tnpscPage = '<table><tr><th>Press Release No.</th></tr><tr><td>1/2026</td><td>01/12/2026</td>'
    + '<td>Tender for printing</td><td><a href="/t.pdf">View</a></td></tr></table>';
  assert.deepEqual(parseTnpscPressReleases(tnpscPage, ctxFor(tnpsc)), []);
  const uppscPage = '<div id="ctl00_MainContent_Div_Whats_New"><marquee><li><a title=\'Sitemap\' href=SiteMap.aspx>Sitemap</a></li></marquee>';
  assert.deepEqual(parseUppscWhatsNew(uppscPage, ctxFor(uppsc)), []);
});
