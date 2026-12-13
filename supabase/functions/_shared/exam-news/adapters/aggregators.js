// Third-party job-news sites, read only through the public RSS feeds they publish for
// syndication. Items are type 'discovery': unverified, linking to the aggregator's own post, which
// in turn links to the official notice. They often list notices from bodies this project cannot
// scrape directly (UPSC, state PSCs, defence, universities), and often within hours.
//
// Checked 2026-12-13:
// - sarkariresult.com robots.txt has groups only for Google's crawlers and no "User-agent: *"
//   group, so nothing is disallowed for other agents; it lists /feed_rss.xml (redirects to /feed/).
// - freejobalert.com robots.txt: "User-agent: *" / "Allow: /", disallowing only /api/, /home and
//   tracking-parameter URLs; /feed/ is allowed.
// - sarkariexam.com and rojgarresult.com robots.txt: "User-agent: *" / "Allow: /".
// - govtjobsalert.in robots.txt: "User-agent: *" with "Allow: /feed/".
// Rejected the same day: adda247.com, careerpower.in, sscadda.com, studyiq.com and naukrinama.com
// (robots.txt disallows their feeds); sarkarijobs.com and testbook.com (feeds days or years old);
// several others had no working feed. Re-check robots.txt before adding any site.
// Only titles, links and dates are kept: no post bodies, images or other content.
import { readFeedEntries, parseFeedDate } from './rss.js';
import { cleanText, decodeEntities, toAbsoluteUrl, makeItem, dedupeByUrl, newestFirst } from './util.js';

// First match wins. IBPS RRB and "Gramin/Regional Rural Bank" are banking exams, so banking
// patterns that mention RRB come before the railway rule.
const CATEGORY_RULES = [
  ['banking', /\bIBPS\b|Regional Rural Bank|Gramin Bank/i],
  ['ssc', /\bSSC\b|Staff Selection Commission/i],
  ['rrb', /\bRRB\b|\bRRC\b|\bRailways?\b|\bRPF\b|Railway Recruitment/i],
  ['banking', /\bBank\b|\bBanking\b|\bSBI\b|\bRBI\b|\bNABARD\b|\bSIDBI\b|\bSEBI\b|\bEXIM\b|\bIRDAI\b|\bLIC\b|\bNHB\b|\bIDBI\b/i],
];

export function categorize(text) {
  const value = String(text ?? '');
  for (const [category, pattern] of CATEGORY_RULES) if (pattern.test(value)) return category;
  return 'other';
}

// Like parseRss, plus a category per item from its title (and the description's first sentence,
// which usually names the organisation).
export function parseAggregatorFeed(body, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const base = ctx.url || ctx.source?.url;
  const items = readFeedEntries(body).map((entry) => {
    const title = cleanText(entry.title);
    const guidUrl = /^https?:\/\//i.test(entry.guid) ? entry.guid : null;
    const item = makeItem({ title, url: toAbsoluteUrl(entry.link || guidUrl, base), ...parseFeedDate(entry.date) });
    if (item) item.category = categorize(`${title} ${cleanText(decodeEntities(entry.description)).slice(0, 200)}`);
    return item;
  });
  return dedupeByUrl(newestFirst(items), max);
}

const aggregator = (id, name, url, officialSite, maxItems) => ({
  id,
  name,
  // The registry needs one category per source; each item carries its own.
  category: 'other',
  type: 'discovery',
  format: 'rss',
  url,
  officialSite,
  verified: false,
  pollMinutes: 10,
  maxItems,
  accept: 'application/rss+xml,application/xml,text/xml',
  parse: parseAggregatorFeed,
});

export const sources = [
  aggregator('sarkari-result-feed', 'Sarkari Result (aggregator, unverified)', 'https://www.sarkariresult.com/feed/', 'https://www.sarkariresult.com', 30),
  aggregator('freejobalert-feed', 'FreeJobAlert (aggregator, unverified)', 'https://www.freejobalert.com/feed/', 'https://www.freejobalert.com', 50),
  aggregator('sarkariexam-feed', 'SarkariExam (aggregator, unverified)', 'https://www.sarkariexam.com/feed/', 'https://www.sarkariexam.com', 40),
  aggregator('rojgarresult-feed', 'RojgarResult (aggregator, unverified)', 'https://rojgarresult.com/feed/', 'https://rojgarresult.com', 30),
  aggregator('govtjobsalert-feed', 'GovtJobsAlert (aggregator, unverified)', 'https://govtjobsalert.in/feed/', 'https://govtjobsalert.in', 30),
];
