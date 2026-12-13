// NTA official notices from the "Latest @ NTA" list on https://nta.ac.in/ (server-rendered).
// The newer https://nta.gov.in/notices page is not used: its server HTML is a static snapshot
// (12 notices, last entry 18 Sep 2026); current notices are injected there by client-side code.
//
// Markup (2026-12-12):
//   <marquee ... class="latestPart">
//     <p> <content style="...">TITLE&nbsp;</content> <a href="/Download/Notice/Notice_20261211184016.pdf">Read More</a> </p>
//   </marquee>
// The PDF name carries the upload time as YYYYMMDDHHmmss in IST: every sampled stamp matched the
// IST date that nta.gov.in lists, including 20:37 and 23:00 uploads that would fall on the next
// IST day if the stamp were UTC.
//
// The list keeps every notice back to 2021 (873 on 2026-12-12) and is mostly, not strictly, newest
// first: a few entries carry a stamp days or weeks newer than their neighbours (a replaced file
// keeps its place). Every entry is ranked by its stamp, and only the newest maxItems are built:
// in Node the whole parse then takes about 2.5 ms, against about 12 ms when every item is built.
import { cleanText, toAbsoluteUrl, istToMs, layoutChanged, makeItem, newestFirst } from './util.js';

const PAGE_URL = 'https://nta.ac.in/';
const FILE_STAMP = /Notice_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.pdf/i;
const ANCHOR = 'class="latestPart"';
const MAX_ENTRIES = 3000;

export function parseNtaLatest(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const start = html.indexOf(ANCHOR);
  if (start === -1) throw layoutChanged('nta.ac.in "Latest @ NTA" list (class="latestPart") not found');
  const closing = html.indexOf('</marquee>', start);
  const end = closing === -1 ? html.length : closing;
  const base = ctx.url || PAGE_URL;
  const entries = [];
  let cursor = html.indexOf('<content', start);
  while (cursor !== -1 && cursor < end && entries.length < MAX_ENTRIES) {
    const next = html.indexOf('<content', cursor + 8);
    const chunk = html.slice(cursor, next === -1 || next > end ? end : next);
    const href = (chunk.match(/<a\b[^>]*?\shref\s*=\s*"([^"]+)"/i) || [])[1];
    const stamp = href ? href.match(FILE_STAMP) : null;
    const ms = stamp
      ? istToMs(Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]), Number(stamp[4]), Number(stamp[5]), Number(stamp[6]))
      : null;
    entries.push({ chunk, href, ms });
    cursor = next;
  }
  const items = [];
  const urls = new Set();
  for (const { chunk, href, ms } of newestFirst(entries, (entry) => entry.ms)) {
    if (items.length >= max) break;
    const titleEnd = chunk.indexOf('</content>');
    const title = titleEnd === -1 ? '' : cleanText(chunk.slice(chunk.indexOf('>') + 1, titleEnd));
    const publishedAt = ms === null ? null : new Date(ms).toISOString();
    const item = makeItem({ title, url: toAbsoluteUrl(href, base), publishedAt, publishedPrecision: 'datetime' });
    if (!item || urls.has(item.url)) continue;
    urls.add(item.url);
    items.push(item);
  }
  return items;
}

export const sources = [
  {
    id: 'nta-notices',
    name: 'NTA official notices',
    category: 'other',
    type: 'official',
    format: 'html',
    url: PAGE_URL,
    officialSite: 'https://nta.ac.in',
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseNtaLatest,
  },
];
