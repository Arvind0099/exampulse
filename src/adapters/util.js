// Shared helpers for source adapters. Pure functions with no network access.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', bull: '•', rarr: '→',
};

// Single pass, so "&amp;lt;" becomes the literal text "&lt;".
export function decodeEntities(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named === undefined ? match : named;
  });
}

// stripTags gives the same output as the three regexes
//   /<!--[\s\S]*?-->/g, /<(script|style)\b[\s\S]*?<\/\1>/gi, /<[^>]*>/g   (each replaced by ' ')
// but in linear time: those rescan to the end of the input from every opener that has no
// closer, so a run of unmatched "<", "<!--" or "<script" took seconds.

function stripComments(s) {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = s.indexOf('<!--', pos);
    if (start === -1) break;
    const end = s.indexOf('-->', start + 4);
    // No closer after this opener means none after any later opener either.
    if (end === -1) break;
    out += `${s.slice(pos, start)} `;
    pos = end + 3;
  }
  return out + s.slice(pos);
}

const BLOCK_OPENER = /<(script|style)\b/gi;
const BLOCK_CLOSER = { script: /<\/script>/gi, style: /<\/style>/gi };

function stripBlocks(s) {
  const opener = new RegExp(BLOCK_OPENER);
  const unclosed = new Set();
  let out = '';
  let pos = 0;
  let match;
  while (unclosed.size < 2 && (match = opener.exec(s))) {
    const name = match[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const closer = new RegExp(BLOCK_CLOSER[name]);
    closer.lastIndex = opener.lastIndex;
    const end = closer.exec(s);
    if (!end) {
      unclosed.add(name);
      continue;
    }
    out += `${s.slice(pos, match.index)} `;
    pos = end.index + end[0].length;
    opener.lastIndex = pos;
  }
  return out + s.slice(pos);
}

// Every "<" before the last ">" has a ">" after it, so the regex never scans past a failed match;
// text after the last ">" cannot contain a tag.
function stripPlainTags(s) {
  const last = s.lastIndexOf('>');
  return last === -1 ? s : s.slice(0, last + 1).replace(/<[^>]*>/g, ' ') + s.slice(last + 1);
}

export function stripTags(html) {
  return stripPlainTags(stripBlocks(stripComments(String(html))));
}

// Tags are stripped before entities are decoded so escaped markup stays visible text.
export function cleanText(html) {
  return decodeEntities(stripTags(html)).replace(/[\s ]+/g, ' ').trim();
}

export function toAbsoluteUrl(href, base) {
  if (!href) return null;
  try {
    const url = new URL(decodeEntities(String(href).trim()), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export function attr(tag, name) {
  const match = String(tag).match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : null;
}

const MONTHS = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10,
  dec: 11, december: 11,
};
const IST_OFFSET_MS = 330 * 60 * 1000;

// month is zero-based. Converts an IST wall-clock time to epoch milliseconds; null when invalid.
export function istToMs(year, month, day, hours = 0, minutes = 0, seconds = 0) {
  const parts = [year, month, day, hours, minutes, seconds];
  if (!parts.every(Number.isInteger)) return null;
  if (year < 2000 || year > 2100 || month < 0 || month > 11 || day < 1 || day > 31) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59 || seconds < 0 || seconds > 59) return null;
  const wallClock = Date.UTC(year, month, day, hours, minutes, seconds);
  const check = new Date(wallClock);
  if (check.getUTCDate() !== day || check.getUTCMonth() !== month) return null;
  return wallClock - IST_OFFSET_MS;
}

// Same as istToMs, as an ISO UTC string.
export function istToIso(year, month, day, hours = 0, minutes = 0, seconds = 0) {
  const ms = istToMs(year, month, day, hours, minutes, seconds);
  return ms === null ? null : new Date(ms).toISOString();
}

export function monthIndex(name) {
  const index = MONTHS[String(name).toLowerCase().replace(/\.$/, '')];
  return index === undefined ? null : index;
}

// Parses a date with no time component as 00:00 IST. Supports "11 Dec 2026", "12 Dec, 2026",
// "11 December 2026", "Dec 11, 2026", "12-12-2026", "12/12/2026", "12.12.2026" (day first) and "2026-12-12".
export function parseIndianDate(text) {
  const value = String(text ?? '').trim();
  let match = value.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (match) return dateResult(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  match = value.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/);
  if (match) return dateResult(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  match = value.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b/);
  if (match && monthIndex(match[2]) !== null) return dateResult(Number(match[3]), monthIndex(match[2]), Number(match[1]));
  match = value.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/);
  if (match && monthIndex(match[1]) !== null) return dateResult(Number(match[3]), monthIndex(match[1]), Number(match[2]));
  return null;
}

function dateResult(year, month, day) {
  const publishedAt = istToIso(year, month, day);
  return publishedAt ? { publishedAt, publishedPrecision: 'date' } : null;
}

export function layoutChanged(detail) {
  return new Error(`layout_changed: ${detail}`);
}

// Builds a RawItem, or returns null when the title or URL is unusable.
// `key` is only for sites whose links do not identify one notice:
// items with the same key on the same site are the same notice, whichever page listed them.
export function makeItem({ title, url, publishedAt = null, publishedPrecision = null, exam = null, noticeType = null, key = null }) {
  const cleanTitle = typeof title === 'string' ? title.replace(/[\s ]+/g, ' ').trim() : '';
  if (!cleanTitle || !url) return null;
  const validDate = typeof publishedAt === 'string' && Number.isFinite(Date.parse(publishedAt));
  const item = {
    title: cleanTitle,
    url,
    publishedAt: validDate ? new Date(publishedAt).toISOString() : null,
    publishedPrecision: validDate ? (publishedPrecision === 'date' ? 'date' : 'datetime') : null,
    exam: exam ? String(exam).trim() || null : null,
    noticeType: noticeType ? String(noticeType).trim() || null : null,
  };
  const cleanKey = typeof key === 'string' ? key.replace(/\s+/g, ' ').trim() : '';
  if (cleanKey) item.key = cleanKey;
  return item;
}

// The calendar date in India (YYYY-MM-DD) of an ISO instant, or null.
export function istDate(iso) {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? new Date(ms + 330 * 60 * 1000).toISOString().slice(0, 10) : null;
}

// Newest publishedAt first; ties and undated items keep their page order, undated after dated.
// Adapters sort before capping: a cap in page order can cut off a recent notice listed low on
// the page, which would then count as new, with an inflated delay, when it moves into view.
// timeOf returns epoch ms, or a non-finite value / null for undated entries.
export function newestFirst(items, timeOf = (item) => Date.parse(item.publishedAt ?? '')) {
  return items
    .map((item, index) => {
      const ms = item ? timeOf(item) : NaN;
      return { item, index, time: Number.isFinite(ms) ? ms : -Infinity };
    })
    .filter(({ item }) => item)
    .sort((a, b) => (b.time - a.time) || (a.index - b.index))
    .map(({ item }) => item);
}

export function dedupeByUrl(items, maxItems = 50) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}
