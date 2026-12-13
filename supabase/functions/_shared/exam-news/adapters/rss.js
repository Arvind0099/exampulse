// Generic RSS 2.0 / RSS 1.0 / Atom parser. Pure: no network, no DOM.
// Dates: a pubDate/published/updated value that names its zone ("GMT", "+0000", "Z", "+05:30") is
// parsed as a datetime. A value without a zone is never handed to Date.parse (that would use the
// runtime's local zone); its calendar date is kept as 00:00 IST with precision 'date'.
// Dates before 2000 (for example the 1970 epoch some feeds emit) are treated as missing.
// Items are returned newest first, undated last, then de-duplicated and capped, because search
// feeds such as Google News are ordered by relevance rather than by date.
import { cleanText, decodeEntities, toAbsoluteUrl, parseIndianDate, layoutChanged, makeItem, dedupeByUrl, newestFirst } from './util.js';

const MIN_MS = Date.UTC(2000, 0, 1);
const ZONE_AT_END = /(?:\b(?:GMT|UTC|UT|[ECMP][SD]T)|[+-]\d{2}:?\d{2}|\dZ)\s*$/i;

function unwrapCdata(value) {
  const text = String(value ?? '').trim();
  return text.startsWith('<![CDATA[') && text.endsWith(']]>') ? text.slice(9, -3) : text;
}

// `lower` is block.toLowerCase(), computed once per entry; `tag` is lower case.
function tagText(block, lower, tag) {
  let open = lower.indexOf(`<${tag}`);
  while (open !== -1 && !/[\s>/]/.test(lower[open + tag.length + 1] ?? '')) open = lower.indexOf(`<${tag}`, open + 1);
  if (open === -1) return '';
  const start = lower.indexOf('>', open) + 1;
  if (start === 0 || lower[start - 2] === '/') return '';
  const end = lower.indexOf(`</${tag}>`, start);
  return end === -1 ? '' : unwrapCdata(block.slice(start, end));
}

export function parseFeedDate(text) {
  const value = cleanText(text);
  if (!value) return null;
  if (ZONE_AT_END.test(value)) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms < MIN_MS) return null;
    return { publishedAt: new Date(ms).toISOString(), publishedPrecision: 'datetime' };
  }
  return parseIndianDate(value);
}

function atomLink(block) {
  let fallback = null;
  for (const match of block.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const href = (match[1].match(/\shref\s*=\s*"([^"]+)"/i) || [])[1];
    const rel = ((match[1].match(/\srel\s*=\s*"([^"]+)"/i) || [])[1] || 'alternate').toLowerCase();
    if (!href) continue;
    if (rel === 'alternate') return decodeEntities(href);
    fallback ??= decodeEntities(href);
  }
  return fallback;
}

// Splits a feed into raw entries: {title, link, guid, description, date}. Throws layout_changed
// when the body is not an RSS or Atom document.
export function readFeedEntries(body) {
  const xml = String(body ?? '');
  const isAtom = /<feed[\s>]/i.test(xml) && !/<channel[\s>]/i.test(xml);
  if (!isAtom && !/<(?:rss|rdf:RDF)[\s>]/i.test(xml) && !/<channel[\s>]/i.test(xml)) {
    throw layoutChanged('not an RSS or Atom document');
  }
  const lower = xml.toLowerCase();
  const open = isAtom ? '<entry' : '<item';
  const closing = isAtom ? '</entry>' : '</item>';
  const entries = [];
  let pos = 0;
  for (;;) {
    let at = lower.indexOf(open, pos);
    // Skip look-alikes such as <items> in RSS 1.0.
    while (at !== -1 && !/[\s>]/.test(lower[at + open.length] ?? '')) at = lower.indexOf(open, at + 1);
    if (at === -1) break;
    const end = lower.indexOf(closing, at);
    const block = xml.slice(at, end === -1 ? xml.length : end);
    const low = lower.slice(at, end === -1 ? xml.length : end);
    entries.push({
      title: tagText(block, low, 'title'),
      link: isAtom ? atomLink(block) : decodeEntities(tagText(block, low, 'link')),
      guid: decodeEntities(tagText(block, low, 'guid') || tagText(block, low, 'id')),
      description: tagText(block, low, 'description') || tagText(block, low, 'summary'),
      date: isAtom
        ? tagText(block, low, 'published') || tagText(block, low, 'updated')
        : tagText(block, low, 'pubdate') || tagText(block, low, 'dc:date'),
    });
    if (end === -1) break;
    pos = end + closing.length;
  }
  return entries;
}

export function parseRss(body, ctx = {}) {
  const max = ctx.source?.maxItems ?? 50;
  const base = ctx.url || ctx.source?.url;
  const items = readFeedEntries(body).map((entry) => {
    const guidUrl = /^https?:\/\//i.test(entry.guid) ? entry.guid : null;
    return makeItem({
      title: cleanText(entry.title),
      url: toAbsoluteUrl(entry.link || guidUrl, base),
      ...parseFeedDate(entry.date),
    });
  });
  return dedupeByUrl(newestFirst(items), max);
}
