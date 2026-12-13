// Turns adapter RawItems into contract NewsItems: validation, URL canonicalization, stable ids.

const ITEM_CATEGORIES = new Set(['ssc', 'rrb', 'banking', 'other']);
const TRACKING_PARAM = /^(?:utm_[a-z0-9_]*|fbclid|gclid|mc_[a-z0-9_]*)$/i;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const PRECISIONS = new Set(['datetime', 'date']);
const MAX_TITLE = 500;
const MAX_LABEL = 200;
// Control characters other than whitespace. Postgres rejects U+0000 in jsonb and text.
const CONTROL = /[\u0000-\u0008\u000E-\u001F\u007F]/g;
const MIN_PUBLISHED_MS = Date.UTC(2000, 0, 1);
// Allows a source that dates a notice "tomorrow" in IST; anything later is a typo.
const MAX_FUTURE_MS = 36 * 3_600_000;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function paramName(pair) {
  const raw = pair.split('=')[0].replace(/\+/g, ' ');
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// WHATWG URL already lower-cases the scheme and host and drops default ports.
// The query string is filtered as raw text so the remaining parameters keep their original encoding.
export function canonicalizeUrl(input) {
  let url;
  try { url = new URL(String(input ?? '').trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  const kept = url.search ? url.search.slice(1).split('&').filter((pair) => pair && !TRACKING_PARAM.test(paramName(pair))) : [];
  url.search = kept.length ? `?${kept.join('&')}` : '';
  return url.href;
}

// For sources whose links do not identify one notice (RawItem.key): the notice's identity is the
// site plus the adapter's key, e.g. https://rrb.indianrailways.gov.in/#notice=06%2F2026%7C...
// It is a valid http(s) URL, so the SQL check on ids and canonical_url still holds.
export function identityUrl(url, key) {
  let origin;
  try { origin = new URL(url).origin; } catch { return null; }
  if (!/^https?:\/\//.test(origin)) return null;
  return `${origin}/#notice=${encodeURIComponent(key)}`;
}

export async function itemId(canonicalUrl) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalUrl));
  let hex = '';
  for (const byte of new Uint8Array(digest).subarray(0, 16)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

// stripPublisher removes a trailing " - Publisher" segment, as appended by news aggregators.
export function normalizeTitle(title, { stripPublisher = false } = {}) {
  let text = String(title ?? '').normalize('NFKC');
  if (stripPublisher) {
    const match = text.match(/^([\s\S]*\S)\s+[-–—]\s+\S[\s\S]*$/);
    if (match) text = match[1];
  }
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Collapses whitespace, drops control characters, and cuts to `max` UTF-16 units without
// splitting a surrogate pair. Lone surrogates (an entity such as "&#xD83D;" decodes to one)
// become U+FFFD: Postgres rejects JSON containing them and encodeURIComponent throws on them.
function cleanString(value, max) {
  if (typeof value !== 'string') return '';
  let text = value.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  if (text.length > max) {
    const splitsPair = /[\uD800-\uDBFF]/.test(text[max - 1]) && /[\uDC00-\uDFFF]/.test(text[max]);
    text = text.slice(0, splitsPair ? max - 1 : max).trim();
  }
  return text.toWellFormed();
}

function label(value) {
  return cleanString(value, MAX_LABEL) || null;
}

const isLeapYear = (year) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

// Date.parse silently rolls "2026-02-31" over to 3 March and "T24:00" to the next day.
function realCalendarTime(match) {
  const [year, month, day, hours, minutes, seconds] = match.slice(1, 7).map((part) => Number(part ?? 0));
  if (month < 1 || month > 12 || hours > 23 || minutes > 59 || seconds > 59) return false;
  const days = month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1];
  return day >= 1 && day <= days;
}

/**
 * Returns a cleaned RawItem or null when the item breaks the adapter contract.
 * With fetchedAt, a date more than 36 hours after it, or any date before 2000, is dropped
 * (the item is kept, undated) so a mistyped year cannot pin an item to the top of the feed.
 */
export function validateRawItem(raw, { fetchedAt = null } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanString(raw.title, MAX_TITLE);
  if (!title) return null;
  let url;
  try { url = new URL(raw.url); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  let publishedAt = raw.publishedAt ?? null;
  let precision = raw.publishedPrecision ?? null;
  if (precision !== null && !PRECISIONS.has(precision)) return null;
  if (publishedAt !== null) {
    const match = typeof publishedAt === 'string' ? publishedAt.match(ISO_DATE) : null;
    if (!match || !realCalendarTime(match)) return null;
    const ms = Date.parse(publishedAt);
    if (!Number.isFinite(ms)) return null;
    const fetchedMs = Date.parse(fetchedAt ?? '');
    if (ms < MIN_PUBLISHED_MS || (Number.isFinite(fetchedMs) && ms > fetchedMs + MAX_FUTURE_MS)) {
      publishedAt = null;
      precision = null;
    } else {
      publishedAt = new Date(ms).toISOString();
      precision = precision ?? 'datetime';
    }
  } else {
    precision = null;
  }
  const key = cleanString(raw.key, MAX_LABEL);
  return {
    title, url: url.href, publishedAt, publishedPrecision: precision, exam: label(raw.exam), noticeType: label(raw.noticeType), key: key || null,
    // Optional per-item category, for multi-category feeds (aggregators); otherwise the source's.
    category: ITEM_CATEGORIES.has(raw.category) ? raw.category : null,
  };
}

// firstSeenAt starts as null; the pipeline fills it in from source history.
export async function normalizeItem(valid, source) {
  const canonicalUrl = valid.key ? identityUrl(valid.url, valid.key) : canonicalizeUrl(valid.url);
  if (!canonicalUrl) return null;
  const sourceType = source.type === 'official' ? 'official' : 'discovery';
  return {
    id: await itemId(canonicalUrl),
    title: valid.title,
    url: valid.url,
    canonicalUrl,
    category: valid.category ?? source.category,
    source: source.name,
    sourceId: source.id,
    sourceType,
    officialSite: source.officialSite ?? null,
    verified: false,
    publishedAt: valid.publishedAt,
    publishedPrecision: valid.publishedPrecision,
    firstSeenAt: null,
    exam: valid.exam,
    noticeType: valid.noticeType,
    provenance: [{ sourceId: source.id, sourceType, url: valid.url, firstSeenAt: null }],
  };
}
