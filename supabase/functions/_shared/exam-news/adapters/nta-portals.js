// NTA per-exam portals. Only the CUET (UG) portal is polled; the other portals checked on
// 2026-12-13 are left out (plain GET with the project User-Agent):
//   - https://ugcnet.nta.ac.in/: reachable (robots.txt 404), but stale. Its newest notice is UGC-NET
//     June 2025 certificates, and nta.ac.in now links https://ugcnet.nta.nic.in/, which answers 403 (Akamai).
//   - https://csirnet.nta.nic.in/, neet.nta.nic.in, jeemain.nta.nic.in: 403 (Akamai), robots.txt included.
//   - https://exams.nta.ac.in/: a static index of exam portals with 2024-2025 application windows, no notices.
//
// CUET (UG): https://cuet.nta.nic.in/ (S3WaaS WordPress, served from WP-Super-Cache). robots.txt
// disallows only /wp-admin/. The <title> still says "CUET-UG 2025", but the Public Notice tab lists the
// CUET (UG) 2026 notices (10 on 2026-12-13, newest 23 Jun 2026).
//
// Markup (2026-12-13):
//   <div class="scrollable-notices wpb_column ...">  tabs "Public Notice" | "News & Events" (href="#...")
//     <div class="gen-list ..."><ul>
//       <li><a download href="https://cdnbbsr.s3waas.gov.in/s3.../uploads/2026/06/20260623716111016.pdf" title="download" >TITLE</a></li>
//     </ul></div>   News & Events: <p>No post to display</p>
//   </div><div class="wpb_column ... vc_col-sm-7">  Introduction and Candidate Activity (login links, not parsed)
//
// The site shows no dates (the Date column of its document archive is empty). S3WaaS names an upload
// YYYYMMDD + random digits inside uploads/YYYY/MM/. On 2026-12-13 that date matched the IST date of the
// CDN's Last-Modified header for all 4 PDFs checked, so it is used as the date (00:00 IST, precision
// 'date') when it agrees with the folder; otherwise the item is undated.
import { attr, cleanText, toAbsoluteUrl, istToIso, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const CUET_URL = 'https://cuet.nta.nic.in/';
const REGION = 'scrollable-notices';
const NEXT_COLUMN = '<div class="wpb_column';
const MAX_REGION = 50000;
const UPLOAD_STAMP = /\/uploads\/(\d{4})\/(\d{2})\/(\d{4})(\d{2})(\d{2})\d*\.pdf$/i;

// The S3WaaS upload date of a PDF URL as an ISO instant (00:00 IST), or null.
export function s3waasUploadDate(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const match = path.match(UPLOAD_STAMP);
  if (!match || match[1] !== match[3] || match[2] !== match[4]) return null;
  return istToIso(Number(match[3]), Number(match[4]) - 1, Number(match[5]));
}

export function parseCuetNotices(html, ctx = {}) {
  const max = ctx.source?.maxItems ?? 30;
  const base = ctx.url || CUET_URL;
  const start = html.indexOf(REGION);
  if (start === -1) throw layoutChanged('CUET (UG) notice column (class="scrollable-notices") not found');
  const next = html.indexOf(NEXT_COLUMN, start);
  const region = html.slice(start, next === -1 ? start + MAX_REGION : next);
  if (!/>\s*Public Notices?\s*</i.test(region)) throw layoutChanged('CUET (UG) "Public Notice" tab not found');
  const items = [];
  for (const match of region.matchAll(/<a\b([^>]*)>([\s\S]{0,2000}?)<\/a>/gi)) {
    const href = attr(match[1], 'href');
    if (!href || href.trim().startsWith('#')) continue; // tab and accordion controls
    const url = toAbsoluteUrl(href, base);
    const publishedAt = url ? s3waasUploadDate(url) : null;
    items.push(makeItem({ title: cleanText(match[2]), url, publishedAt, publishedPrecision: 'date' }));
  }
  return dedupeByUrl(newestFirst(items), max);
}

export const sources = [
  {
    id: 'cuet-ug-notices',
    name: 'CUET (UG) public notices (NTA)',
    category: 'other',
    type: 'official',
    format: 'html',
    url: CUET_URL,
    officialSite: 'https://cuet.nta.nic.in',
    verified: false,
    pollMinutes: 10,
    maxItems: 30,
    accept: 'text/html,application/xhtml+xml',
    parse: parseCuetNotices,
  },
];
