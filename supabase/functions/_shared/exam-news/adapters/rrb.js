// Railway Recruitment Board notices from the regional pages of https://rrb.indianrailways.gov.in/.
//
// The root page links all 21 boards as subpaths (/ahmedabad ... /thiruvananthapuram). On 2026-12-12
// every board page answered a plain GET with HTTP 200 and a server-rendered list of 200 entries in
//   <section class="announcement_sec"> ... three tab panes:
//     <ul id="notificationsCollectData" class="nti">   Pre-Examination Phase
//     <ul id="tenderCollectData" class="tnd">          Examination Phase
//     <ul id="recuitmentCollectData" class="rtm">      Post-Examination Phase  (sic: "recuitment")
//   <li><a href="/getdata?loc=chandigarh&cenum=06/2026&category=Notification"><Strong>(06/2026)
//       &nbsp;&nbsp; </Strong>Notification <span class="pub_date">(12-12-2026)</span></a></li>
// ("What's New", ul#whatsNewCollectData, is filled by script and is empty in the raw HTML.)
//
// Limits recorded for the coordinator:
// - A link names a (board, CEN, category) page, not one notice: the same href repeats for
//   different dates and several times on one date. One notice is one (CEN, category, date) entry,
//   so each item carries key "CEN|category|date" and its URL gets "#YYYY-MM-DD" (a fragment the
//   server never sees) so that each update is a distinct item with its own first-seen time.
// - About 100 of the ~690 distinct (CEN, category, date) entries appear on all 21 boards (national
//   CEN notices); each board also has 8-50 entries of its own. Hrefs differ by loc=, but the key
//   does not name the board, so national notices merge across boards with every board kept as
//   provenance.
// - /getdata, /whatsnew and robots.txt answer a plain GET with a WAF "Request Rejected" page, so
//   the linked pages open in a browser but were not fetched here.
import { cleanText, toAbsoluteUrl, parseIndianDate, istDate, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const RRB_ORIGIN = 'https://rrb.indianrailways.gov.in';
const LIST_IDS = ['notificationsCollectData', 'tenderCollectData', 'recuitmentCollectData'];
const MAX_ENTRIES = 1000;

export const RRB_BOARDS = Object.freeze([
  'ahmedabad', 'ajmer', 'bengaluru', 'bhopal', 'bhubaneswar', 'bilaspur', 'chandigarh', 'chennai',
  'gorakhpur', 'guwahati', 'jammu', 'kolkata', 'malda', 'mumbai', 'muzaffarpur', 'patna',
  'prayagraj', 'ranchi', 'secunderabad', 'siliguri', 'thiruvananthapuram',
]);

// Five boards spread across the network; any slug in RRB_BOARDS works with rrbBoardSource.
export const ENABLED_RRB_BOARDS = Object.freeze(['prayagraj', 'patna', 'mumbai', 'kolkata', 'chennai']);

function parseEntry(chunk, base) {
  const open = chunk.search(/<a\b/i);
  if (open === -1) return null;
  const tagEnd = chunk.indexOf('>', open);
  const href = (chunk.slice(open, tagEnd + 1).match(/\shref\s*=\s*"([^"]*)"/i) || [])[1];
  const close = chunk.search(/<\/a>/i);
  const inner = chunk.slice(tagEnd + 1, close === -1 ? chunk.length : close);
  const strong = inner.match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i);
  const cen = strong ? cleanText(strong[1]).replace(/^\(\s*|\s*\)$/g, '') : '';
  const dateHtml = (inner.match(/<span\b[^>]*class="pub_date"[^>]*>([\s\S]*?)<\/span>/i) || [])[1];
  const label = cleanText(inner
    .replace(/<strong\b[^>]*>[\s\S]*?<\/strong>/i, ' ')
    .replace(/<span\b[^>]*class="pub_date"[^>]*>[\s\S]*?<\/span>/i, ' '));
  const exam = cen ? `CEN ${cen}` : null;
  const date = parseIndianDate(dateHtml);
  const day = istDate(date?.publishedAt);
  const link = toAbsoluteUrl(href, base);
  return makeItem({
    title: exam && label ? `${exam}: ${label}` : label || exam,
    url: link && day ? `${link.split('#')[0]}#${day}` : link,
    ...date,
    exam,
    noticeType: label || null,
    key: `${cen}|${label}|${day ?? ''}`,
  });
}

export function parseRrbBoard(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const section = html.indexOf('class="announcement_sec"');
  if (section === -1) throw layoutChanged('RRB announcements (section.announcement_sec) not found');
  const base = ctx.url || ctx.source?.url || `${RRB_ORIGIN}/`;
  const items = [];
  let lists = 0;
  for (const id of LIST_IDS) {
    const open = html.indexOf(`id="${id}"`, section);
    if (open === -1) continue;
    lists += 1;
    const bodyStart = html.indexOf('>', open) + 1;
    const close = html.indexOf('</ul>', bodyStart);
    const chunks = html.slice(bodyStart, close === -1 ? html.length : close).split(/<li\b/i).slice(1);
    for (const chunk of chunks) {
      if (items.length >= MAX_ENTRIES) break;
      items.push(parseEntry(chunk, base));
    }
  }
  if (lists === 0) throw layoutChanged(`RRB notice lists (${LIST_IDS.map((id) => `#${id}`).join(', ')}) not found`);
  if (items.length > 0 && !items.some(Boolean)) throw layoutChanged('RRB list entries present but none parsed');
  return dedupeByUrl(newestFirst(items), max);
}

export function rrbBoardSource(slug) {
  if (!RRB_BOARDS.includes(slug)) throw new Error(`unknown RRB board: ${slug}`);
  const page = `${RRB_ORIGIN}/${slug}`;
  return {
    id: `rrb-${slug}`,
    name: `RRB ${slug[0].toUpperCase()}${slug.slice(1)} notices`,
    category: 'rrb',
    type: 'official',
    format: 'html',
    url: page,
    officialSite: page,
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseRrbBoard,
  };
}

export const sources = ENABLED_RRB_BOARDS.map(rrbBoardSource);
