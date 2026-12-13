// SSC official notices from regional office websites (server-rendered HTML).
//
// Headquarters, https://ssc.gov.in/, is NOT used. It is an Angular single-page app: its server HTML
// (80 KB, 2026-12-12) has no notice text, and the notices come from ssc.gov.in/api/... endpoints
// that need a key embedded in the site's JavaScript, which this project must not use. Its
// robots.txt is 404 and the "SSC Old Website" link is script-handled (href="#").
//
// The regional URLs come from SSC's own page https://ssc.gov.in/about-us/regional-network. Each one
// was checked on 2026-12-12 with a plain GET and the Worker User-Agent:
//   NR  www.sscnr.nic.in        DNS name does not resolve
//   CR  www.ssc-cr.org          HTTP 403 Cloudflare challenge (not bypassed)
//   ER  www.sscer.org           connection timed out
//   WR  www.sscwr.net           200, server-rendered list, robots.txt has no rules -> 'ssc-wr'
//   SR  www.sscsr.gov.in        200, but every link is indexes/pdf_view?file=<ciphertext>&token=...
//                               and the ciphertext changes on every request, so URLs are not
//                               stable identifiers
//   NWR www.sscnwr.org          200, but robots.txt disallows every user agent
//   KKR www.ssckkr.kar.nic.in   redirects to ssckkr.gov.in, which timed out
//   NER www.sscner.org.in       TLS certificate expired
//   MPR www.sscmpr.gov.in       200, server-rendered list, robots.txt 404 -> 'ssc-mpr'
//
// Regional boards repeat national notices that link to ssc.gov.in; those share a URL across
// sources, so the ingest merges them by canonical URL.
import { cleanText, toAbsoluteUrl, istToIso, monthIndex, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const WR_URL = 'https://www.sscwr.net/';
const MPR_URL = 'https://www.sscmpr.gov.in/newlook/site/index.html';
const MAX_ENTRIES = 500;
const COMMENTS = /<!--[\s\S]*?-->/g;
const POSTED = /^(\d{1,2})\s*,?\s*([A-Za-z]{3,9})\.?\s*[-,]?\s*(\d{4})$/;
const PHASE = /\bphase[\s-]*([ivxl]+)\s*\/\s*(\d{4})\b/i;

// "19, Nov-2026" (WR) or "04, Dec - 2026" / "08, April - 2026" (MPR), optionally after "Posted Date :".
export function parseSscPostedDate(text) {
  const value = cleanText(text ?? '').replace(/^posted\s+date\s*:?\s*/i, '');
  const match = value.match(POSTED);
  const month = match ? monthIndex(match[2]) : null;
  if (month === null) return null;
  const publishedAt = istToIso(Number(match[3]), month, Number(match[1]));
  return publishedAt ? { publishedAt, publishedPrecision: 'date' } : null;
}

// Selection Posts phases are the one exam reference both regional lists write consistently.
export function sscPhase(title) {
  const match = String(title ?? '').match(PHASE);
  return match ? `Selection Posts Phase-${match[1].toUpperCase()}/${match[2]}` : null;
}

function rawHref(tag) {
  return (String(tag).match(/\shref\s*=\s*"([^"]*)"/i) || [])[1] ?? null;
}

// https://www.sscwr.net/ "Candidates Alert" list. Markup (2026-12-12), irregular nesting:
//   <div id="lyr1"> <ul>
//     <li ...> <a href="noticeboard/X.pdf" class="my-link" target="_blank"> <!--...-->TITLE</a> ... </li>
//     <span class="txt-1"><strong>Posted Date : </strong>19, Nov-2026 </span>
// Some links sit outside <li>, the date follows the link, and retired notices are left in HTML
// comments, so comments are removed first and each link owns the text up to the next link.
export function parseSscWr(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const start = html.indexOf('<div id="lyr1"');
  if (start === -1) throw layoutChanged('SSC WR notice list (div#lyr1) not found');
  const region = html.slice(start).replace(COMMENTS, ' ');
  const ulStart = region.search(/<ul\b/i);
  const ulEnd = ulStart === -1 ? -1 : region.indexOf('</ul>', ulStart);
  if (ulEnd === -1) throw layoutChanged('SSC WR notice list <ul> not found inside div#lyr1');
  const list = region.slice(ulStart, ulEnd);
  const tags = [...list.matchAll(/<a\b[^>]*\bclass\s*=\s*"[^"]*\bmy-link\b[^"]*"[^>]*>/gi)].slice(0, MAX_ENTRIES);
  if (tags.length === 0) {
    if (/<li\b/i.test(list)) throw layoutChanged('SSC WR list has entries but no a.my-link links');
    return [];
  }
  if (!/Posted\s+Date/i.test(list)) throw layoutChanged('SSC WR list has links but no "Posted Date" labels');
  const base = ctx.url || WR_URL;
  const items = tags.map((tag, i) => {
    const bodyStart = tag.index + tag[0].length;
    const next = i + 1 < tags.length ? tags[i + 1].index : list.length;
    const close = list.indexOf('</a>', bodyStart);
    const titleEnd = close === -1 || close > next ? next : close;
    const title = cleanText(list.slice(bodyStart, titleEnd));
    const posted = list.slice(titleEnd, next).match(/Posted\s+Date\s*:\s*(?:<\/strong>)?\s*([^<]+)/i);
    return makeItem({
      title,
      url: toAbsoluteUrl(rawHref(tag[0]), base),
      ...(posted ? parseSscPostedDate(posted[1]) : null),
      exam: sscPhase(title),
    });
  });
  if (!items.some(Boolean)) throw layoutChanged('SSC WR links present but none parsed');
  return dedupeByUrl(newestFirst(items), max);
}

// https://www.sscmpr.gov.in/newlook/site/index.html notice board. Markup (2026-12-12):
//   <ul class="ssc-left-uls"> <li> <a href="../downloads/noticeboard/X.pdf"> HINDI TITLE <br />
//     <div class="addnew-class"> <span> ENGLISH TITLE </span> <img .../> </div> </a>
//     <div class="ssc-posted">Posted Date : 04, Dec - 2026</div> </li>
// The English title is used; the whole link text is the fallback when the span is empty.
export function parseSscMpr(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const start = html.indexOf('class="ssc-left-uls"');
  if (start === -1) throw layoutChanged('SSC MPR notice list (ul.ssc-left-uls) not found');
  const end = html.indexOf('</ul>', start);
  const list = html.slice(start, end === -1 ? html.length : end).replace(COMMENTS, ' ');
  const chunks = list.split(/<li\b/i).slice(1, MAX_ENTRIES + 1);
  if (chunks.length === 0) return [];
  const base = ctx.url || MPR_URL;
  const items = chunks.map((chunk) => {
    const open = chunk.search(/<a\b/i);
    if (open === -1) return null;
    const tagEnd = chunk.indexOf('>', open);
    const close = chunk.indexOf('</a>', tagEnd);
    const anchorHtml = chunk.slice(tagEnd + 1, close === -1 ? chunk.length : close);
    const english = (anchorHtml.match(/class="addnew-class"[^>]*>\s*<span\b[^>]*>([\s\S]*?)<\/span>/i) || [])[1];
    const title = cleanText(english ?? '') || cleanText(anchorHtml);
    const posted = chunk.match(/class="ssc-posted"[^>]*>([\s\S]*?)<\/div>/i);
    return makeItem({
      title,
      url: toAbsoluteUrl(rawHref(chunk.slice(open, tagEnd + 1)), base),
      ...(posted ? parseSscPostedDate(posted[1]) : null),
      exam: sscPhase(title),
    });
  });
  if (!items.some(Boolean)) throw layoutChanged('SSC MPR list entries present but none parsed');
  return dedupeByUrl(newestFirst(items), max);
}

export const sources = [
  {
    id: 'ssc-wr',
    name: 'SSC Western Region (Mumbai) notices',
    category: 'ssc',
    type: 'official',
    format: 'html',
    url: WR_URL,
    officialSite: 'https://www.sscwr.net',
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseSscWr,
  },
  {
    id: 'ssc-mpr',
    name: 'SSC MP Region (Raipur) notices',
    category: 'ssc',
    type: 'official',
    format: 'html',
    url: MPR_URL,
    officialSite: 'https://www.sscmpr.gov.in',
    verified: false,
    pollMinutes: 5,
    maxItems: 50,
    accept: 'text/html,application/xhtml+xml',
    parse: parseSscMpr,
  },
];
