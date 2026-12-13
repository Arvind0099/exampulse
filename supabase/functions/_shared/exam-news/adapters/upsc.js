// UPSC recruitment advertisements RSS, https://www.upsc.gov.in/rss-feed/
//
// RISK (2026-12-12): www.upsc.gov.in is behind Akamai, which answered HTTP 403 "Access Denied" to
// the Worker User-Agent for the feed, the home page and robots.txt; a plain GET with curl's own
// default User-Agent got 200. The adapter is registered so the failure shows in source status;
// it is not worked around. The fixture was captured with that diagnostic request.
//
// Feed quirks: every <title> is the generic "Union Public Service Commission" (the notice name
// is in <guid> and <description>), and each real item is followed by a ghost item that has no
// title or link and a 1970 pubDate. Ghost items are dropped because they have no link.
// pubDate is labelled +0000 but its wall-clock time is unconfirmed (it may be IST), so only the
// calendar date as written is kept, as 00:00 IST with precision 'date'.
import { cleanText, toAbsoluteUrl, istToIso, monthIndex, makeItem, dedupeByUrl, newestFirst } from './util.js';
import { readFeedEntries } from './rss.js';

const FEED_URL = 'https://www.upsc.gov.in/rss-feed/';
const GENERIC_TITLE = /^union public service commission$/i;
const RFC_DATE = /\b(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\b/;

function writtenDate(text) {
  const match = cleanText(text).match(RFC_DATE);
  const month = match ? monthIndex(match[2]) : null;
  if (month === null) return null;
  const publishedAt = istToIso(Number(match[3]), month, Number(match[1]));
  return publishedAt ? { publishedAt, publishedPrecision: 'date' } : null;
}

export function parseUpscRss(body, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const base = ctx.url || FEED_URL;
  const items = readFeedEntries(body).map((entry) => {
    const title = [entry.title, entry.guid, entry.description]
      .map((value) => cleanText(value))
      .find((value) => value && !GENERIC_TITLE.test(value));
    return makeItem({
      title,
      url: toAbsoluteUrl(entry.link, base),
      ...writtenDate(entry.date),
      noticeType: /advertisement/i.test(title ?? '') ? 'Advertisement' : null,
    });
  });
  return dedupeByUrl(newestFirst(items), max);
}

export const sources = [
  {
    id: 'upsc-advertisements',
    name: 'UPSC recruitment advertisements',
    category: 'other',
    type: 'official',
    format: 'rss',
    url: FEED_URL,
    officialSite: 'https://www.upsc.gov.in',
    verified: false,
    pollMinutes: 15,
    // upsc.gov.in answers automated requests with HTTP 403 (bot protection), which this project
    // does not work around. Kept for when UPSC grants access; remove `disabled` to poll it again.
    disabled: 'blocked: HTTP 403 bot protection on upsc.gov.in',
    maxItems: 50,
    accept: 'application/rss+xml,application/xml,text/xml',
    parse: parseUpscRss,
  },
];
