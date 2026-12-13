// IBPS official pages (server-rendered WordPress/Elementor).
//
// 1. CRP updates, https://www.ibps.in/index.php/crp-updates/ (the trailing slash matters; the
//    slash-less URL redirects and one capture failed at the TLS handshake).
//      <a href="URL"><div class="detail-section"><div class="detail-list">
//        <div class="detail-first-heading">12 Dec 26</div>
//        <div class="detail-second-heading">TITLE</div>
//    The list header uses class "detail-section-header" and has no link, so it is skipped.
//    Dates are day-month with a two-digit year and no time, stored as 00:00 IST.
//
// 2. "Other Ongoing Recruitments" carousel on https://www.ibps.in/ (div#appl_list): recruitment
//    portals IBPS runs for other organisations (RBI, SBI, IPPB...). Each card shows the
//    organisation, the post and a "Registration From" date. That date is a proxy for publication
//    and is only used when it is not in the future relative to the fetch.
//    The carousel stays in page order: IBPS lists it newest registration first (8 cards on
//    2026-12-12, cap 20), and its undated cards are the ones whose registration has not opened
//    yet, i.e. the newest, which a newest-first sort would move to the end.
import { cleanText, toAbsoluteUrl, istToIso, monthIndex, parseIndianDate, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const CRP_URL = 'https://www.ibps.in/index.php/crp-updates/';
const HOME_URL = 'https://www.ibps.in/';
const MAX_ENTRIES = 500;
const SHORT_DATE = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})\.?[\s,-]+(\d{2}|\d{4})$/;

// "12 Dec 26" or "12 Dec 2026" -> 00:00 IST.
export function parseIbpsDate(text) {
  const match = cleanText(text).match(SHORT_DATE);
  if (!match) return null;
  const month = monthIndex(match[2]);
  const year = match[3].length === 2 ? 2000 + Number(match[3]) : Number(match[3]);
  if (month === null) return null;
  const publishedAt = istToIso(year, month, Number(match[1]));
  return publishedAt ? { publishedAt, publishedPrecision: 'date' } : null;
}

// "CRP-SPL-XVI", "CRP-RRBs-XV", "CRP- PO/MTs-XVI".
const CRP_CODE = /\bCRP-\s?[A-Za-z/]{2,12}-[IVXL]{1,6}\b/;

export function parseIbpsCrpUpdates(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  if (!html.includes('class="detail-section"')) {
    if (html.includes('class="detail-section-header"')) return [];
    throw layoutChanged('IBPS CRP updates list (class="detail-section") not found');
  }
  const base = ctx.url || CRP_URL;
  const items = [];
  const chunks = html.split('class="detail-section"');
  for (let i = 1; i < chunks.length && items.length < MAX_ENTRIES; i += 1) {
    // The link opens just before the marker, at the end of the previous chunk.
    const before = chunks[i - 1];
    const open = before.lastIndexOf('<a ');
    const href = open === -1 ? null : (before.slice(open).match(/\shref\s*=\s*"([^"]+)"/i) || [])[1];
    const chunk = chunks[i].slice(0, 2000);
    const dateHtml = (chunk.match(/class="detail-first-heading"[^>]*>([^<]*)</) || [])[1] || '';
    const titleHtml = (chunk.match(/class="detail-second-heading"[^>]*>([\s\S]{0,1200}?)<\/div>/) || [])[1] || '';
    const title = cleanText(titleHtml);
    const date = parseIbpsDate(dateHtml);
    const exam = ((title.match(CRP_CODE) || [])[0] || '').replace(/\s+/g, '') || null;
    items.push(makeItem({ title, url: toAbsoluteUrl(href, base), ...date, exam }));
  }
  return dedupeByUrl(newestFirst(items), max);
}

export function parseIbpsOngoing(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const start = html.indexOf('id="appl_list"');
  if (start === -1) throw layoutChanged('IBPS "Other Ongoing Recruitments" carousel (id="appl_list") not found');
  const base = ctx.url || HOME_URL;
  const fetchedMs = Date.parse(ctx.fetchedAt ?? '') || Date.now();
  const items = [];
  // The carousel is followed by its <script> tags; stop there so later markup is never read.
  const stop = html.indexOf('<script', start);
  const chunks = html.slice(start, stop === -1 ? html.length : stop).split('<div class="item ');
  for (let i = 1; i < chunks.length && items.length < max * 2; i += 1) {
    const chunk = chunks[i].slice(0, 3000);
    const href = (chunk.match(/<a\b[^>]*?\shref\s*=\s*"([^"]+)"/i) || [])[1];
    const org = cleanText((chunk.match(/<h4 class="heading"[^>]*>([\s\S]{0,300}?)<\/h4>/) || [])[1] || '');
    const subs = [...chunk.matchAll(/<p class="sub-heading[^"]*"[^>]*>([\s\S]{0,300}?)<\/p>/g)].map((m) => cleanText(m[1]));
    const post = subs[0] || '';
    const fromIndex = subs.findIndex((text) => /registration\s+from/i.test(text));
    const date = fromIndex === -1 ? null : parseIndianDate(subs[fromIndex + 1]);
    const usable = date && Date.parse(date.publishedAt) <= fetchedMs ? date : null;
    const title = org && post ? `${org}: ${post}` : org || post;
    items.push(makeItem({ title, url: toAbsoluteUrl(href, base), ...usable, exam: org || null, noticeType: 'Ongoing recruitment' }));
  }
  return dedupeByUrl(items, max);
}

export const sources = [
  {
    id: 'ibps-crp-updates',
    name: 'IBPS CRP updates',
    category: 'banking',
    type: 'official',
    format: 'html',
    url: CRP_URL,
    officialSite: 'https://www.ibps.in',
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseIbpsCrpUpdates,
  },
  {
    id: 'ibps-ongoing-recruitments',
    name: 'IBPS ongoing recruitments',
    category: 'banking',
    type: 'official',
    format: 'html',
    url: HOME_URL,
    officialSite: 'https://www.ibps.in',
    verified: false,
    pollMinutes: 5,
    maxItems: 20,
    accept: 'text/html,application/xhtml+xml',
    parse: parseIbpsOngoing,
  },
];
