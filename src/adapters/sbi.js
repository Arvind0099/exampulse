// SBI careers "Current openings" (server-rendered Liferay). https://sbi.co.in/web/careers/current-openings
// answers 301 to https://sbi.bank.in/web/careers/current-openings, which is used directly.
// robots.txt on sbi.bank.in disallows only the Liferay search portlet. Responses are gzip and carry
// Cache-Control: max-age=3600, so polling faster than every 30 minutes gains little.
//
// Each opening is one accordion (2026-12-12):
//   <div class="accordion ..." data-articleid="CRPD/SCO/2026-27/33" ...>
//     <p>HEADLINE <span>(Apply Online from 10.12.2026 TO 31.12.2026)</span></p>
//   <div class="accordion-content ..."> <li>DOWNLOAD ADVERTISEMENT <a href="/documents/...pdf/<uuid>?t=1796896090090">English</a>
//     <li><a href="...">INTERVIEW SCHEDULE</a> ... <hr>
// Liferay's "t" parameter is the document's upload/modification time in epoch milliseconds. One
// item is emitted per opening: the advertisement, or the newest later document in the block
// (interview schedule, result...) when it was uploaded more than a day after the advertisement.
// "t" is removed from URLs so a re-upload does not look like a new notice; the bare URL serves
// the same PDF (checked 2026-12-12).
// Openings are listed roughly by advertisement, but an item is dated by its newest document, so
// the page is not in date order (94 openings on 2026-12-12; a result uploaded in June 2026 was
// 55th). Every opening is parsed and the newest maxItems are kept.
import { cleanText, toAbsoluteUrl, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const PAGE_URL = 'https://sbi.bank.in/web/careers/current-openings';
const MAX_ENTRIES = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAMP_MIN = Date.UTC(2000, 0, 1);
const STAMP_MAX = Date.UTC(2100, 0, 1);

function stampOf(href) {
  const match = href.match(/[?&]t=(\d{13})(?:&|$)/);
  const ms = match ? Number(match[1]) : NaN;
  return ms > STAMP_MIN && ms < STAMP_MAX ? ms : null;
}

function withoutStamp(url) {
  if (!url) return null;
  const parsed = new URL(url);
  parsed.searchParams.delete('t');
  return parsed.href;
}

function linksIn(html, base) {
  const links = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]{0,400}?)<\/a>/gi)) {
    const href = (match[1].match(/\shref\s*=\s*"([^"]+)"/i) || [])[1];
    const url = toAbsoluteUrl(href, base);
    if (!url) continue;
    const label = (match[1].match(/\saria-label\s*=\s*"([^"]*)"/i) || [])[1] || '';
    links.push({ url, stamp: stampOf(href), text: cleanText(match[2]), label });
  }
  return links;
}

export function parseSbiOpenings(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const base = ctx.url || PAGE_URL;
  const chunks = html.split('data-articleid="');
  if (chunks.length < 2) {
    if (html.includes('id="jobLinks"')) return [];
    throw layoutChanged('SBI current openings (data-articleid accordions) not found');
  }
  const items = [];
  for (let i = 1; i < chunks.length && i <= MAX_ENTRIES; i += 1) {
    const raw = chunks[i];
    const hr = raw.indexOf('<hr');
    const block = raw.slice(0, hr === -1 ? 12000 : hr).replace(/<!--[\s\S]*?-->/g, ' ');
    const advertNo = cleanText(block.slice(0, block.indexOf('"')));
    const split = block.indexOf('accordion-content');
    const header = split === -1 ? block : block.slice(0, split);
    const content = split === -1 ? '' : block.slice(split);
    const headline = cleanText((header.match(/<p>([\s\S]{0,1500}?)<\/p>/i) || [])[1] || '');

    const advertAt = content.search(/DOWNLOAD\s+ADVERTISEMENT/i);
    const advertEnd = advertAt === -1 ? -1 : content.indexOf('</li>', advertAt);
    const advertLinks = advertAt === -1 ? [] : linksIn(content.slice(advertAt, advertEnd === -1 ? undefined : advertEnd), base);
    const otherLinks = linksIn(advertEnd === -1 ? content : content.slice(advertEnd), base);
    const advert = advertLinks.find((link) => /english/i.test(link.label) || /^english/i.test(link.text)) || advertLinks[0];
    const advertStamp = advert?.stamp ?? Math.min(...advertLinks.map((link) => link.stamp ?? Infinity));
    const newest = otherLinks.filter((link) => link.stamp).sort((a, b) => b.stamp - a.stamp)[0];

    let chosen;
    if (newest && (!advert || !Number.isFinite(advertStamp) || newest.stamp - advertStamp > DAY_MS)) {
      chosen = { url: newest.url, stamp: newest.stamp, title: newest.text ? `${headline} – ${newest.text}` : headline, noticeType: newest.text || null };
    } else if (advert) {
      chosen = { url: advert.url, stamp: Number.isFinite(advertStamp) ? advertStamp : null, title: headline, noticeType: 'Advertisement' };
    } else {
      continue;
    }
    items.push(makeItem({
      title: chosen.title,
      url: withoutStamp(chosen.url),
      publishedAt: chosen.stamp ? new Date(chosen.stamp).toISOString() : null,
      publishedPrecision: 'datetime',
      exam: advertNo || null,
      noticeType: chosen.noticeType,
    }));
  }
  return dedupeByUrl(newestFirst(items), max);
}

export const sources = [
  {
    id: 'sbi-careers',
    name: 'SBI careers current openings',
    category: 'banking',
    type: 'official',
    format: 'html',
    url: PAGE_URL,
    officialSite: 'https://sbi.bank.in/web/careers',
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseSbiOpenings,
  },
];
