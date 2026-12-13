// RSS 2.0 output. Text comes from third-party pages, so everything is escaped and links are re-validated.

const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

const escapeXml = (value) => String(value ?? '')
  .replace(INVALID_XML_CHARS, '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const safeUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
};

const rfc822 = (iso) => {
  const time = Date.parse(iso);
  return Number.isFinite(time) ? new Date(time).toUTCString() : null;
};

const FEED_TITLE = 'Indian Exam News';
const FEED_DESCRIPTION = 'Exam notices from official exam-body websites, plus labelled discovery results that are unverified. Verify every notice on the issuing body\'s website.';

// JSON Feed 1.1 (https://jsonfeed.org/version/1.1). Same items and caveats as the RSS feed;
// serialised with JSON.stringify, so only the links need re-validating.
export function toJsonFeed(items, { origin = '', ingestedAt = null, feedPath = '/feed.json' } = {}) {
  const home = origin ? `${origin}/` : '/';
  return {
    version: 'https://jsonfeed.org/version/1.1',
    title: FEED_TITLE,
    home_page_url: home,
    feed_url: `${origin}${feedPath}`,
    description: FEED_DESCRIPTION,
    language: 'en-IN',
    _exam_news: { provisional: true, ingestedAt },
    items: items.flatMap((item) => {
      const link = safeUrl(item.url);
      if (!link) return [];
      const label = item.sourceType === 'official' ? 'Official source' : 'Discovery result, unverified';
      const entry = {
        id: item.id,
        url: link,
        title: String(item.title ?? '').replace(INVALID_XML_CHARS, ''),
        content_text: `${item.category} | ${item.source} | ${label}`,
        tags: [item.category, item.sourceType, item.kind].filter(Boolean),
      };
      if (item.publishedAt) entry.date_published = item.publishedAt;
      if (item.linkType === 'pdf') entry.attachments = [{ url: link, mime_type: 'application/pdf', title: item.sourceType === 'official' ? 'Official notice (PDF)' : 'Notice (PDF), unverified' }];
      const site = safeUrl(item.officialSite);
      if (site) entry.external_url = site;
      return [entry];
    }),
  };
}

export function toRss(items, options = {}) {
  const { origin = '', ingestedAt = null } = typeof options === 'string' ? { origin: options } : options;
  const body = items.flatMap((item) => {
    const link = safeUrl(item.url);
    if (!link) return [];
    const label = item.sourceType === 'official' ? 'Official source' : 'Discovery result, unverified';
    const pubDate = item.publishedAt ? rfc822(item.publishedAt) : null;
    return [
      `<item><title>${escapeXml(item.title)}</title><link>${escapeXml(link)}</link>`
      + `<guid isPermaLink="false">${escapeXml(item.id)}</guid>`
      + `<description>${escapeXml(`${item.category} | ${item.source} | ${label}`)}</description>`
      + `<category>${escapeXml(item.category)}</category>`
      + (item.kind ? `<category>${escapeXml(item.kind)}</category>` : '')
      + (pubDate ? `<pubDate>${pubDate}</pubDate>` : '')
      + '</item>',
    ];
  }).join('');
  const built = ingestedAt ? rfc822(ingestedAt) : null;
  return '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>'
    + `<title>${FEED_TITLE}</title>`
    + `<link>${escapeXml(origin ? `${origin}/` : '/')}</link>`
    + `<description>${escapeXml(FEED_DESCRIPTION)}</description>`
    + '<language>en-IN</language>'
    + (built ? `<lastBuildDate>${built}</lastBuildDate>` : '')
    + `${body}</channel></rss>`;
}
