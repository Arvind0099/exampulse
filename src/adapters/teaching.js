// Teacher eligibility and teacher recruitment bodies: CTET (run by CBSE) and Kendriya Vidyalaya
// Sangathan (KVS). Both sites run on S3WaaS (NIC's WordPress platform) and are server-rendered.
// Checked 2026-12-13 with a plain GET and the project User-Agent: robots.txt on ctet.nic.in and
// kvs.gov.in disallows only /wp-admin/ (kvsangathan.nic.in answers 301 to https://kvs.gov.in).
//
// CTET: https://ctet.nic.in/ (English). The home page is the only notice listing; it shows no dates.
//   <div class="newsticker flexslider ..."><ul class="slides">            "LATEST NEWS" ticker
//     <li><a class="with-urlchange" href="https://ctet.nic.in/admit-card-ctet-dec-2026-link1/">TITLE</a></li>
//   <ul class="vc_tta-tabs-list"> tabs "Public Notices" | "News & Events", each <a href="#PANEL_ID">
//   <div class="vc_tta-panel" id="PANEL_ID"> ... <div class="vc_tta-panel-body"><div class="gen-list ..."><ul>
//     <li><a download href="https://cdnbbsr.s3waas.gov.in/s3.../uploads/2026/12/20261206659424708.pdf">TITLE</a></li>
// Every tab of the tab set that holds "Public Notices" is read, then the ticker, whose links are kept
// only on .nic.in / .gov.in hosts (S3WaaS tickers can carry press coverage from news sites; KVS's
// does). A ticker entry with the same title as a tab entry is dropped, so the direct PDF wins.
// The page shows no dates, so CTET items are undated and stay in page order. S3WaaS names an upload
// YYYYMMDD + random digits; on 2026-12-13 that stamp matched the "Publish Date" of the CTET post for
// the newest PDF and the "Published On" date of all 30 KVS documents below, but it is not shown on
// the page and is not used here.
//
// KVS: https://kvs.gov.in/ is Hindi by default; the English pages are under /en/. The home page lists
// a few "Updates" and press coverage; these pages use the S3WaaS documents table, newest first,
// with a "Published On" date (DD/MM/YYYY):
//   - /en/interview-notice/ ("Notifications/Recruitment"): recruitment only, 10 documents.
//   - /en/updates/ ("Updates", the home page's "View All"): 81 documents, 20 on page 1. It also has
//     the recruitment select panels, but about half its rows are administrative circulars
//     (holidays, pensions, postings).
//   <table class="documents-table"><thead><tr><th>Name</th><th>Published On</th><th>View / Download</th></tr></thead>
//   <tbody><tr><td><span ...><img alt="pdf document"></span><strong> TITLE</strong></td>
//     <td class="text-center">12/12/2026</td>
//     <td class="text-right"><span class="view-download-link"><a target="_blank" href="PDF">..</a><a download href="PDF">..</a></span></td></tr>
// /en/recruitment/ is a static page (reservation, syllabus, rules) and is not used.
import { attr, cleanText, toAbsoluteUrl, parseIndianDate, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';
import { s3waasUploadDate } from './nta-portals.js';

const CTET_URL = 'https://ctet.nic.in/';
const KVS_RECRUITMENT_URL = 'https://kvs.gov.in/en/interview-notice/';
const KVS_UPDATES_URL = 'https://kvs.gov.in/en/updates/';
const CTET_TAB = /<span class="vc_tta-title-text">\s*Public Notices?\s*<\/span>/i;
const ANCHOR = /<a\b([^>]*)>([\s\S]{0,2000}?)<\/a>/gi;
const BOILERPLATE = /^(?:view all|view more|read more|more|click here|download|view|archive|sitemap|screen reader access|skip to main content|home)$/i;
const OFFICIAL_HOST = /(?:^|\.)(?:nic\.in|gov\.in)$/i;
const MAX_REGION = 50000;

// Letters of any script, so Hindi titles do not all collapse to the same key.
const titleKey = (title) => title.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

// Links of the first <ul> after `from`, or [] when the block holds no list before its first </div>
// (an empty S3WaaS list shows <p>No post to display</p> instead).
function listLinks(html, from, base) {
  const ulStart = html.indexOf('<ul', from);
  const blockEnd = html.indexOf('</div>', from);
  if (ulStart === -1 || (blockEnd !== -1 && blockEnd < ulStart)) return [];
  const ulEnd = html.indexOf('</ul>', ulStart);
  const list = html.slice(ulStart, ulEnd === -1 ? Math.min(html.length, ulStart + MAX_REGION) : ulEnd);
  const links = [];
  for (const match of list.matchAll(ANCHOR)) {
    const href = attr(match[1], 'href');
    if (!href || href.trim().startsWith('#')) continue;
    const title = cleanText(match[2]);
    if (BOILERPLATE.test(title)) continue;
    links.push({ title, url: toAbsoluteUrl(href, base) });
  }
  return links;
}

export function parseCtetHome(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 30;
  const base = ctx.url || CTET_URL;
  const tab = CTET_TAB.exec(html);
  if (!tab) throw layoutChanged('ctet.nic.in "Public Notices" tab not found');
  const tabsStart = html.lastIndexOf('vc_tta-tabs-list', tab.index);
  const tabsEnd = html.indexOf('</ul>', tab.index);
  if (tabsStart === -1 || tabsEnd === -1) throw layoutChanged('ctet.nic.in notice tab list (class="vc_tta-tabs-list") not found');
  const panelIds = [...html.slice(tabsStart, tabsEnd).matchAll(/\shref\s*=\s*"#([^"]+)"/gi)].map((match) => match[1]);
  if (!panelIds.length) throw layoutChanged('ctet.nic.in notice tabs have no panel links');

  const tabLinks = [];
  for (const id of panelIds) {
    const panel = html.indexOf(`id="${id}"`, tabsEnd);
    // Not the data-vc-content=".vc_tta-panel-body" attribute of the panel itself.
    const body = panel === -1 ? -1 : html.indexOf('class="vc_tta-panel-body"', panel);
    if (body === -1) throw layoutChanged(`ctet.nic.in notice panel ${id} not found`);
    tabLinks.push(...listLinks(html, body, base));
  }

  const seenTitles = new Set(tabLinks.map((link) => titleKey(link.title)));
  const tickerLinks = [];
  const ticker = html.indexOf('class="newsticker');
  if (ticker !== -1) {
    for (const link of listLinks(html, ticker, base)) {
      if (!link.url || !OFFICIAL_HOST.test(new URL(link.url).hostname)) continue;
      if (seenTitles.has(titleKey(link.title))) continue;
      seenTitles.add(titleKey(link.title));
      tickerLinks.push(link);
    }
  }

  // The page shows no dates. A PDF on NIC's S3WaaS CDN carries its upload date in its file name
  // (as in the CUET adapter), so those items are dated from it, 00:00 IST with precision 'date';
  // ticker links to post pages stay undated. Otherwise page order is kept.
  const items = [...tickerLinks, ...tabLinks].map((link) => {
    const publishedAt = s3waasUploadDate(link.url);
    return makeItem(publishedAt ? { ...link, publishedAt, publishedPrecision: 'date' } : link);
  });
  return dedupeByUrl(newestFirst(items), max);
}

// S3WaaS documents table (class="documents-table"), as on the KVS pages above.
export function parseS3waasDocuments(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 30;
  const base = ctx.url || ctx.source?.url || KVS_UPDATES_URL;
  const start = html.indexOf('class="documents-table"');
  if (start === -1) throw layoutChanged(`S3WaaS documents table (class="documents-table") not found on ${base}`);
  const end = html.indexOf('</table>', start);
  const table = html.slice(start, end === -1 ? html.length : end);
  const tbody = table.search(/<tbody\b/i);
  if (tbody === -1) throw layoutChanged(`S3WaaS documents table body not found on ${base}`);
  // The theme prints the "Published On" column only when the page enables it, so find it by header.
  const headers = [...table.slice(0, tbody).matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map((match) => cleanText(match[1]).toLowerCase());
  if (!headers.some((header) => header.includes('name'))) throw layoutChanged(`S3WaaS documents table header changed on ${base}`);
  const dateColumn = headers.findIndex((header) => header.includes('published') || header.includes('date'));

  const items = [];
  for (const row of table.slice(tbody).split(/<tr\b/i).slice(1)) {
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => match[1]);
    if (!cells.length) continue;
    const strong = cells[0].match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i);
    const title = cleanText(strong ? strong[1] : cells[0]);
    const href = [...row.matchAll(ANCHOR)].map((match) => attr(match[1], 'href')).find((value) => value && !value.trim().startsWith('#'));
    const date = dateColumn >= 0 && cells[dateColumn] !== undefined ? parseIndianDate(cleanText(cells[dateColumn])) : null;
    items.push(makeItem({ title, url: toAbsoluteUrl(href, base), ...(date ?? {}) }));
  }
  return dedupeByUrl(newestFirst(items), max);
}

const common = {
  category: 'other',
  type: 'official',
  format: 'html',
  verified: false,
  pollMinutes: 10,
  maxItems: 30,
  accept: 'text/html,application/xhtml+xml',
};

export const sources = [
  {
    ...common,
    id: 'ctet-notices',
    name: 'CTET official notices (CBSE)',
    url: CTET_URL,
    officialSite: 'https://ctet.nic.in',
    parse: parseCtetHome,
  },
  {
    ...common,
    id: 'kvs-recruitment',
    name: 'KVS notifications and recruitment',
    url: KVS_RECRUITMENT_URL,
    officialSite: 'https://kvs.gov.in',
    parse: parseS3waasDocuments,
  },
  {
    ...common,
    id: 'kvs-notices',
    name: 'KVS updates',
    // About half of this page is office circulars (holiday lists, pension, postings). Off until the
    // owner wants them; kvs-recruitment carries the recruitment notices.
    disabled: 'mostly office circulars, not exam notices',
    url: KVS_UPDATES_URL,
    officialSite: 'https://kvs.gov.in',
    parse: parseS3waasDocuments,
  },
];
