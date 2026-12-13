// State Public Service Commission notices (category 'other'): BPSC (Bihar), TNPSC (Tamil Nadu)
// and UPPSC (Uttar Pradesh). Each page was checked on 2026-12-13 with a plain GET and the Worker
// User-Agent, no cookies.
//
// BPSC  https://bpsc.bihar.gov.in/whats-new/  (robots.txt: "User-agent: * / Disallow:" = allow all)
//   WordPress/Elementor. The server HTML has the curated "What's New" list (10 entries):
//     <h2 class="elementor-heading-title ...">What's New</h2> ...
//     <div class="elementor-shortcode"><li> <a href="https://bpsc.bihar.gov.in/wp-content/uploads/
//       BPSC_content/Notices/...-20261207-k1n7fl.pdf" target="_blank"><b>Important Notice:</b> TITLE</a></li>
//   Links are direct PDFs. The page shows no dates, so items are undated and keep page order (it is
//   mostly newest first, with a few pinned older notices). The /advertisement/ and /archived-news/
//   lists and the home page tabs are filled by admin-ajax.php calls (bsc_get_pdf_data), which this
//   project must not use.
//
// TNPSC https://www.tnpsc.gov.in/English/press_releases.aspx  (robots.txt: 404, no rules)
//   "Announcements / Press Note": one server-rendered table (134 rows on 2026-12-13, this year only),
//     <th id="ContentPlaceHolder1_thPRNo">Press Release No. </th> <th>Date</th> <th>Press Release </th> <th>View</th>
//     <tr><td>134/2026</td><td>08/12/2026</td><td>TITLE</td><td><a href="../Document/PressEnglish/X.pdf">View</a></td></tr>
//   Links are direct PDFs, but file names are reused ("English.pdf", "Press Release English.pdf"
//   each appear twice), so a link does not identify one release. Each item carries key
//   "press release NNN/YYYY" and its URL gets "#pr-NNN-YYYY" (a fragment the server never sees).
//   The home page "Whats new" list is dated and also covers results and counselling, but every
//   entry links to a section page (press_releases.aspx, latest_results.aspx...), not a notice.
//
// UPPSC https://uppsc.up.nic.in/  (robots.txt: 404, no rules)
//   The home page has the "What's New" marquee in server HTML (26 entries):
//     <div id="ctl00_MainContent_Div_Whats_New" ...><marquee ...><li> 1. <a title='FULL TITLE'
//       href=Open_PDF_DB.aspx?I4PnQ0tBagl8gTp44jEYdZ7bJ9EmQn9n target=_Blank>TRUNCATED..</a>
//       <span ...> Visible upto : 19/12/2026</span> ...</li>
//   "Visible upto" is an expiry date, not a publication date, so items are undated. The full title
//   is the title attribute; the link text is cut with "..". The Open_PDF_DB.aspx tokens were the
//   same in three fetches over 15 minutes. Limits recorded for the coordinator:
//   - A cookieless GET of an Open_PDF_DB.aspx / Open_PDF.aspx link answers 302 to /Default.aspx,
//     so a reader arriving from this feed without a UPPSC session lands on the home page.
//   - The "More >>" pages (FooterPages/Latest-News, Notice, Results, Press-Release) also answer a
//     cookieless GET with 302 to /Default.aspx, so they are not used.
import { attr, cleanText, toAbsoluteUrl, parseIndianDate, istToIso, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

// BPSC names each uploaded PDF "..._BPSC-YYYYMMDD-xxxxxx.pdf". The page shows no dates, so items are
// dated from that upload stamp (00:00 IST, precision 'date'), as the NTA and CUET adapters date
// theirs from file names. A stamp that is not a real calendar date is ignored.
export function bpscUploadDate(url) {
  const match = String(url ?? '').match(/_BPSC-(\d{4})(\d{2})(\d{2})-[^/]*\.pdf$/i);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return istToIso(year, month - 1, day);
}

const BPSC_URL = 'https://bpsc.bihar.gov.in/whats-new/';
const TNPSC_URL = 'https://www.tnpsc.gov.in/English/press_releases.aspx';
const UPPSC_URL = 'https://uppsc.up.nic.in/';
const MAX_ENTRIES = 1000;
const ACCEPT_HTML = 'text/html,application/xhtml+xml';

// An <a> start tag whose quoted attribute values may contain ">", then its content.
const LINK = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/i;

// Site furniture that can share a list with notices. Tenders are procurement notices, not
// candidate notices, and are skipped even when they concern the conduct of an examination.
const BOILERPLATE = /\b(?:RTI|right to information|e-?tenders?|tenders?|quotations?|manuals?|screen\s*reader|site\s*map|sitemap|disclaimer|privacy policy|copyright policy|hindi font|contact us|feedback)\b/i;

export function isBoilerplate(title) {
  return BOILERPLATE.test(title);
}

function firstLink(chunk, base) {
  const match = chunk.match(LINK);
  if (!match) return null;
  const url = toAbsoluteUrl(attr(match[1], 'href'), base);
  return url ? { url, title: attr(match[1], 'title'), text: match[2] } : null;
}

// Inline tags are removed without the space cleanText puts in their place, so
// "<b>Final Results</b>: X" reads "Final Results: X" as on the page.
const INLINE_TAG = /<\/?(?:b|strong|i|em|u|span|font|small|big|sup|sub)\b[^>]*>/gi;
function inlineText(html) {
  return cleanText(String(html ?? '').replace(INLINE_TAG, ''));
}

// attr() has already decoded entities, so only whitespace is normalised here.
function squash(value) {
  return String(value ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
}

// Splits html[start, end) at each <li> opener. The last chunk runs to `end`.
function listChunks(html, start, end) {
  return html.slice(start, end).split(/<li\b/i).slice(1, MAX_ENTRIES + 1);
}

// ---------------------------------------------------------------- BPSC

const BPSC_HEADING = /<h2\b[^>]*>\s*What(?:'|&#8217;|&#039;|&rsquo;|’)s\s+New\s*<\/h2>/i;

export function parseBpscWhatsNew(html, ctx = {}) {
  const page = String(html ?? '');
  const max = ctx.source?.maxItems ?? 30;
  const base = ctx.url || BPSC_URL;
  const heading = page.match(BPSC_HEADING);
  const list = heading ? page.indexOf('class="elementor-shortcode"', heading.index) : -1;
  if (list === -1) throw layoutChanged('BPSC "What\'s New" list (h2 + div.elementor-shortcode) not found');
  const close = page.indexOf('</div>', list);
  const chunks = listChunks(page, list, close === -1 ? page.length : close);
  const items = [];
  let usable = 0;
  for (const chunk of chunks) {
    const link = firstLink(chunk, base);
    const title = link ? inlineText(link.text) || squash(link.title) : '';
    if (!title) continue;
    usable += 1;
    if (isBoilerplate(title)) continue;
    const publishedAt = bpscUploadDate(link.url);
    items.push(makeItem(publishedAt ? { title, url: link.url, publishedAt, publishedPrecision: 'date' } : { title, url: link.url }));
  }
  if (chunks.length && !usable) throw layoutChanged('BPSC "What\'s New" entries have no usable links');
  return dedupeByUrl(newestFirst(items), max);
}

// ---------------------------------------------------------------- TNPSC

const TNPSC_HEADER = /<th\b[^>]*>\s*Press\s+Release\s+No\b/i;
const CELL = /<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi;
const PR_NUMBER = /^(\d{1,4})\s*\/\s*(\d{4})$/;

function tnpscItem({ cells, row, date }, base) {
  const link = firstLink(cells[3], base) || firstLink(row, base);
  const title = inlineText(cells[2]);
  if (!link || !title) return null;
  const number = cleanText(cells[0]).match(PR_NUMBER);
  const pdf = link.url.split('#')[0];
  return {
    boilerplate: isBoilerplate(title),
    item: makeItem({
      title,
      url: number ? `${pdf}#pr-${Number(number[1])}-${number[2]}` : pdf,
      publishedAt: date?.publishedAt ?? null,
      publishedPrecision: date?.publishedPrecision ?? null,
      key: number ? `press release ${Number(number[1])}/${number[2]}` : null,
    }),
  };
}

// Every row is dated first (cheap); titles and links are built only for the newest maxItems,
// as in nta.js: building all 134 rows took about 3 ms warm in Node, the newest 40 about 1.4 ms.
export function parseTnpscPressReleases(html, ctx = {}) {
  const page = String(html ?? '');
  const max = ctx.source?.maxItems ?? 40;
  const base = ctx.url || TNPSC_URL;
  const header = page.search(TNPSC_HEADER);
  const tableEnd = header === -1 ? -1 : page.indexOf('</table>', header);
  if (tableEnd === -1) throw layoutChanged('TNPSC press release table ("Press Release No." column) not found');
  const rows = page.slice(header, tableEnd).split(/<tr\b/i).slice(1, MAX_ENTRIES + 1);
  const entries = [];
  let dataRows = 0;
  for (const row of rows) {
    const cells = [...row.matchAll(CELL)].map((match) => match[1]);
    if (cells.length === 0) continue;
    dataRows += 1;
    if (cells.length >= 4) entries.push({ cells, row, date: parseIndianDate(cells[1]) });
  }
  const items = [];
  const urls = new Set();
  let usable = 0;
  for (const entry of newestFirst(entries, ({ date }) => Date.parse(date?.publishedAt ?? ''))) {
    if (items.length >= max) break;
    const built = tnpscItem(entry, base);
    if (!built) continue;
    usable += 1;
    if (built.boilerplate || !built.item || urls.has(built.item.url)) continue;
    urls.add(built.item.url);
    items.push(built.item);
  }
  if (dataRows && !usable) throw layoutChanged('TNPSC press release rows have no usable title/link cells');
  return items;
}

// ---------------------------------------------------------------- UPPSC

const UPPSC_LIST = 'id="ctl00_MainContent_Div_Whats_New"';

export function parseUppscWhatsNew(html, ctx = {}) {
  const page = String(html ?? '');
  const max = ctx.source?.maxItems ?? 30;
  const base = ctx.url || UPPSC_URL;
  const start = page.indexOf(UPPSC_LIST);
  if (start === -1) throw layoutChanged('UPPSC "What\'s New" list (#ctl00_MainContent_Div_Whats_New) not found');
  let end = page.indexOf('</marquee>', start);
  if (end === -1) end = page.indexOf('</div>', start);
  const chunks = listChunks(page, start, end === -1 ? page.length : end);
  const items = [];
  let usable = 0;
  for (const chunk of chunks) {
    const link = firstLink(chunk, base);
    if (!link) continue;
    // The title attribute is the full title, sometimes ending in "..."; the text is cut with "..".
    const full = squash(link.title).replace(/\s*\.{3,}$/, '');
    const title = full || inlineText(link.text).replace(/\s*\.{2,}$/, '');
    if (!title) continue;
    usable += 1;
    if (!isBoilerplate(title)) items.push(makeItem({ title, url: link.url }));
  }
  if (chunks.length && !usable) throw layoutChanged('UPPSC "What\'s New" entries have no usable links');
  return dedupeByUrl(newestFirst(items), max);
}

export const sources = [
  {
    id: 'bpsc-notices',
    name: 'BPSC official notices',
    category: 'other',
    type: 'official',
    format: 'html',
    url: BPSC_URL,
    officialSite: 'https://bpsc.bihar.gov.in',
    verified: false,
    pollMinutes: 10,
    maxItems: 30,
    accept: ACCEPT_HTML,
    parse: parseBpscWhatsNew,
  },
  {
    id: 'tnpsc-notices',
    name: 'TNPSC official press releases',
    category: 'other',
    type: 'official',
    format: 'html',
    url: TNPSC_URL,
    officialSite: 'https://www.tnpsc.gov.in',
    verified: false,
    pollMinutes: 10,
    maxItems: 40,
    accept: ACCEPT_HTML,
    parse: parseTnpscPressReleases,
  },
  {
    id: 'uppsc-notices',
    name: 'UPPSC official notices',
    // Every link is an Open_PDF_DB.aspx token that redirects a visitor without a UPPSC session to
    // the home page, so a reader would never reach the notice. Off until UPPSC links work directly.
    disabled: 'links redirect to the home page without a UPPSC session',
    category: 'other',
    type: 'official',
    format: 'html',
    url: UPPSC_URL,
    officialSite: 'https://uppsc.up.nic.in',
    verified: false,
    pollMinutes: 10,
    maxItems: 30,
    accept: ACCEPT_HTML,
    parse: parseUppscWhatsNew,
  },
];
