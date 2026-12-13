// Publication-to-listing delay per source: firstSeenAt minus publishedAt, excluding baseline items.

export const LAG_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60 * 1000;

export const nullLag = () => ({ precision: null, sampleSize: 0, windowDays: LAG_WINDOW_DAYS });

// Nearest-rank percentile over an ascending-sorted array.
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

const istDay = (ms) => Math.floor((ms + IST_OFFSET_MS) / DAY_MS);
const oneDecimal = (value) => Math.round(value * 10) / 10;

/**
 * True when an item was published before observation of its source began (for date-only
 * items: on an earlier IST calendar day than baselineAt). Adapters cap their output, so such
 * an item can enter the window later although it was already listed at baseline; it counts as
 * baseline. supabase/migrations mirror this rule.
 */
export function publishedBeforeBaseline(item, baselineAt) {
  const baselineMs = Date.parse(baselineAt ?? '');
  const publishedMs = Date.parse(item?.publishedAt ?? '');
  if (!Number.isFinite(baselineMs) || !Number.isFinite(publishedMs)) return false;
  return item.publishedPrecision === 'date' ? istDay(publishedMs) < istDay(baselineMs) : publishedMs < baselineMs;
}

// baselineAt is the source's SourceState.baselineAt; it also drops samples stamped before that rule existed.
export function computeSourceLag(items, sourceId, nowMs, baselineAt = null) {
  const minutes = [];
  const days = [];
  for (const item of items ?? []) {
    const entry = item.provenance?.find((p) => p.sourceId === sourceId);
    const firstSeenAt = entry ? entry.firstSeenAt : item.firstSeenAt;
    if (!firstSeenAt || !item.publishedAt) continue;
    if (publishedBeforeBaseline(item, baselineAt)) continue;
    const seenMs = Date.parse(firstSeenAt);
    const publishedMs = Date.parse(item.publishedAt);
    if (!Number.isFinite(seenMs) || !Number.isFinite(publishedMs)) continue;
    if (nowMs - seenMs > LAG_WINDOW_DAYS * DAY_MS) continue;
    if (item.publishedPrecision === 'datetime') minutes.push(Math.max(0, (seenMs - publishedMs) / 60000));
    else if (item.publishedPrecision === 'date') days.push(Math.max(0, istDay(seenMs) - istDay(publishedMs)));
  }
  if (minutes.length) {
    minutes.sort((a, b) => a - b);
    return {
      precision: 'datetime',
      sampleSize: minutes.length,
      p50Minutes: oneDecimal(percentile(minutes, 50)),
      p95Minutes: oneDecimal(percentile(minutes, 95)),
      windowDays: LAG_WINDOW_DAYS,
    };
  }
  if (days.length) {
    days.sort((a, b) => a - b);
    return { precision: 'date', sampleSize: days.length, p50Days: percentile(days, 50), p95Days: percentile(days, 95), windowDays: LAG_WINDOW_DAYS };
  }
  return nullLag();
}
