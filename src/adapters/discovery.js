// Google News RSS search feeds used for discovery only: results are third-party search hits,
// unverified, and labelled type 'discovery'. They are ordered by relevance (parseRss sorts them
// newest first) and often old: in the 2026-12-12 SSC sample the newest of 100 results was three
// days old and the median was about a year old. Links are news.google.com redirect URLs.
//
// POLICY RISK: https://news.google.com/robots.txt (2026-12-12) has "User-agent: *" / "Disallow: /"
// and its Allow lines do not cover /rss/. Keep or drop these entries only after an owner decides.
import { parseRss } from './rss.js';

const googleNews = (query) =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`;

const discovery = (id, name, category, query, officialSite) => ({
  id,
  name: `${name} (Google News discovery)`,
  category,
  type: 'discovery',
  format: 'rss',
  url: googleNews(query),
  officialSite,
  verified: false,
  pollMinutes: 15,
  maxItems: 30,
  accept: 'application/rss+xml,application/xml,text/xml',
  parse: parseRss,
});

export const sources = [
  discovery('ssc-google-news', 'SSC', 'ssc', 'site:ssc.gov.in notice recruitment exam', 'https://ssc.gov.in'),
  discovery(
    'rrb-google-news',
    'RRB',
    'rrb',
    'site:rrb.indianrailways.gov.in OR site:rrbcdg.gov.in recruitment exam notice',
    'https://indianrailways.gov.in',
  ),
  discovery(
    'banking-google-news',
    'Banking (IBPS/SBI)',
    'banking',
    'site:ibps.in OR site:sbi.co.in careers recruitment exam',
    'https://www.ibps.in',
  ),
];
