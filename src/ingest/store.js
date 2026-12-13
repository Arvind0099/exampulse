// Snapshot storage: a per-isolate memory layer in front of the Cache API.
// The Cache API is per data centre and evictable, and is a no-op on *.workers.dev,
// so the memory layer is what avoids re-fetching every source on each request there.

// key -> {snapshot, checkedAt}; checkedAt is when the Cache API was last consulted for key.
const memory = new Map();
const SNAPSHOT_MAX_AGE_SECONDS = 604800;
const INGESTED_AT_HEADER = 'x-snapshot-ingested-at';
const defaultLog = (entry) => console.log(JSON.stringify(entry));

export function snapshotKey(origin) {
  return `${String(origin).replace(/\/+$/, '')}/__cache/snapshot-v2`;
}

export function clearMemorySnapshots() {
  memory.clear();
}

const toMs = (value) => {
  const ms = Date.parse(value ?? '');
  return Number.isFinite(ms) ? ms : -Infinity;
};
const ingestedMs = (snapshot) => toMs(snapshot?.ingestedAt);

async function discard(response) {
  try { await response.body?.cancel(); } catch { /* already consumed */ }
}

/**
 * Returns the memory copy while it is younger than memoryTtlMs or the Cache API was checked
 * within memoryTtlMs; otherwise reads the Cache API (other isolates may have refreshed it) and
 * returns whichever snapshot is newer. The body (about 1 MB) is only parsed when its
 * x-snapshot-ingested-at header is newer than the memory copy, or the header is missing.
 * refreshAfterMs (the caller's snapshot TTL) adds one check when the copy becomes due for a
 * refresh, so an isolate does not redo a refresh another isolate has already saved.
 */
export async function loadSnapshot({
  cache, key, memoryTtlMs = 60_000, refreshAfterMs = Infinity, now = () => Date.now(), log = defaultLog,
}) {
  const entry = memory.get(key) ?? null;
  const remembered = entry?.snapshot ?? null;
  if (!cache) return remembered;
  const nowMs = now();
  if (remembered) {
    const dueAt = ingestedMs(remembered) + refreshAfterMs;
    const becameDue = nowMs >= dueAt && entry.checkedAt < dueAt;
    if (!becameDue && nowMs - Math.max(ingestedMs(remembered), entry.checkedAt) < memoryTtlMs) return remembered;
  }
  let cached = null;
  try {
    const response = await cache.match(key);
    if (response) {
      const headerMs = toMs(response.headers?.get(INGESTED_AT_HEADER));
      if (remembered && Number.isFinite(headerMs) && headerMs <= ingestedMs(remembered)) {
        await discard(response);
      } else {
        const parsed = await response.json();
        if (parsed?.version === 2) cached = parsed;
      }
    }
  } catch (error) {
    log({ event: 'snapshot_cache_error', op: 'match', message: String(error?.message ?? error).slice(0, 200) });
  }
  const newest = cached && (!remembered || ingestedMs(cached) > ingestedMs(remembered)) ? cached : remembered;
  // A saveSnapshot (or another load) may have replaced the entry while cache.match was pending;
  // a copy read before that save must not put an older snapshot back into memory.
  const current = memory.get(key) ?? null;
  if (current && current !== entry && (!newest || ingestedMs(current.snapshot) >= ingestedMs(newest))) return current.snapshot;
  if (newest) memory.set(key, { snapshot: newest, checkedAt: nowMs });
  return newest;
}

// No clock here: the saved copy's own ingestedAt keeps it fresh for memoryTtlMs.
export async function saveSnapshot({ cache, key, log = defaultLog }, snapshot) {
  memory.set(key, { snapshot, checkedAt: -Infinity });
  if (!cache) return;
  const headers = { 'content-type': 'application/json', 'cache-control': `public, max-age=${SNAPSHOT_MAX_AGE_SECONDS}` };
  if (Number.isFinite(ingestedMs(snapshot))) headers[INGESTED_AT_HEADER] = new Date(ingestedMs(snapshot)).toISOString();
  try {
    await cache.put(key, new Response(JSON.stringify(snapshot), { headers }));
  } catch (error) {
    log({ event: 'snapshot_cache_error', op: 'put', message: String(error?.message ?? error).slice(0, 200) });
  }
}
