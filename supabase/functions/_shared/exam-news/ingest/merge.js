// Cross-source dedupe: exact canonical URL first, then discovery items folded into an
// official item of the same category with an equal normalized title. Provenance is kept.

import { normalizeTitle } from './normalize.js';

const DAY_MS = 86_400_000;
// A title fold is a guess, so only specific titles qualify: bare labels such as "Notice" or
// "Mock Test Link" recur across unrelated notices.
const FOLD_MIN_TOKENS = 4;
const FOLD_MAX_DAYS_APART = 7;

const specificTitle = (normalized) => /\d/.test(normalized) && normalized.split(' ').length >= FOLD_MIN_TOKENS;
const titleKey = (category, normalized) => (normalized && specificTitle(normalized) ? `${category}\u0000${normalized}` : null);

function compareDesc(a, b) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return Date.parse(b) - Date.parse(a);
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function compareItems(a, b) {
  return compareDesc(a.publishedAt, b.publishedAt)
    || compareDesc(a.firstSeenAt, b.firstSeenAt)
    || compareText(a.title, b.title)
    || compareText(a.id, b.id);
}

function provenanceOf(members) {
  const out = [];
  const seen = new Set();
  for (const { item } of members) {
    for (const entry of item.provenance ?? []) {
      const key = `${entry.sourceId}\u0000${entry.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ sourceId: entry.sourceId, sourceType: entry.sourceType, url: entry.url, firstSeenAt: entry.firstSeenAt ?? null });
    }
  }
  return out;
}

// Members with `folded` joined by title alone. They are listed in provenance but never supply
// the date, labels or first-seen time, so a wrong fold cannot misstate the official item's delay.
function buildMerged(members) {
  const ordered = members
    .map((member, index) => ({ ...member, index }))
    .sort((a, b) => a.order - b.order || a.index - b.index);
  const core = ordered.filter((member) => !member.folded);
  const primary = (core.find((m) => m.item.sourceType === 'official') ?? core[0]).item;

  const provenance = provenanceOf(ordered);
  const coreProvenance = provenanceOf(core);
  let firstSeenAt = null;
  if (!coreProvenance.some((entry) => entry.firstSeenAt == null)) {
    firstSeenAt = coreProvenance.reduce((min, entry) => (min === null || Date.parse(entry.firstSeenAt) < Date.parse(min) ? entry.firstSeenAt : min), null);
  }

  let { publishedAt, publishedPrecision } = primary;
  if (publishedAt == null) {
    const dated = core.map((m) => m.item).filter((item) => item.publishedAt != null);
    const pick = dated.find((item) => item.publishedPrecision === 'datetime') ?? dated[0];
    publishedAt = pick ? pick.publishedAt : null;
    publishedPrecision = pick ? pick.publishedPrecision : null;
  }

  const firstLabel = (field) => primary[field] ?? core.map((m) => m.item[field]).find((value) => value != null) ?? null;

  return {
    id: primary.id,
    title: primary.title,
    url: primary.url,
    canonicalUrl: primary.canonicalUrl,
    category: primary.category,
    source: primary.source,
    sourceId: primary.sourceId,
    sourceType: primary.sourceType,
    officialSite: primary.officialSite,
    verified: false,
    publishedAt,
    publishedPrecision: publishedAt == null ? null : publishedPrecision,
    firstSeenAt,
    exam: firstLabel('exam'),
    noticeType: firstLabel('noticeType'),
    provenance,
  };
}

// Undated items cannot be compared, so only two known dates far apart block a fold.
function datesClose(members, official) {
  const officialMs = Date.parse(official.publishedAt ?? '');
  if (!Number.isFinite(officialMs)) return true;
  return members.every(({ item }) => {
    const ms = Date.parse(item.publishedAt ?? '');
    return !Number.isFinite(ms) || Math.abs(ms - officialMs) <= FOLD_MAX_DAYS_APART * DAY_MS;
  });
}

/**
 * perSource: [{order, items}] where order is the source's registry index.
 * Returns merged NewsItems, sorted latest first.
 */
export function mergeSourceItems(perSource) {
  const groups = new Map();
  for (const { order, items } of perSource) {
    for (const item of items) {
      let group = groups.get(item.canonicalUrl);
      if (!group) groups.set(item.canonicalUrl, (group = { members: [] }));
      group.members.push({ item, order });
    }
  }
  const list = [...groups.values()];

  // key -> {group, item}, or null when two official notices share the title (no fold then).
  const officialByTitle = new Map();
  for (const group of list) {
    for (const { item } of group.members) {
      if (item.sourceType !== 'official') continue;
      const key = titleKey(item.category, normalizeTitle(item.title));
      if (!key) continue;
      const known = officialByTitle.get(key);
      if (known === undefined) officialByTitle.set(key, { group, item });
      else if (known && known.group !== group) officialByTitle.set(key, null);
    }
  }

  const folded = new Set();
  for (const group of list) {
    if (group.members.some((m) => m.item.sourceType === 'official')) continue;
    const target = group.members
      .flatMap(({ item }) => [
        titleKey(item.category, normalizeTitle(item.title, { stripPublisher: true })),
        titleKey(item.category, normalizeTitle(item.title)),
      ])
      .map((key) => key && officialByTitle.get(key))
      .find((entry) => entry && datesClose(group.members, entry.item));
    if (target) {
      target.group.members.push(...group.members.map((member) => ({ ...member, folded: true })));
      folded.add(group);
    }
  }

  return list.filter((group) => !folded.has(group)).map((group) => buildMerged(group.members)).sort(compareItems);
}
