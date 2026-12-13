// runIngestion: fetch every due source, normalize, carry stale data forward, merge, measure delay.

import { fetchSource, validatorKey } from './fetcher.js';
import { normalizeItem, validateRawItem } from './normalize.js';
import { mergeSourceItems } from './merge.js';
import { computeSourceLag, nullLag, publishedBeforeBaseline } from './lag.js';
import { newestFirst } from '../adapters/util.js';

const HOUR_MS = 3_600_000;
const SEEN_LIMIT = 200;
// Workers allow 6 open connections per invocation and queue the rest; 5 leaves one for the Cache API.
const CONCURRENCY = 5;
const PER_HOST_CONCURRENCY = 2;
const defaultLog = (entry) => console.log(JSON.stringify(entry));
const clock = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  return typeof value === 'number' ? value : Date.parse(value);
}

function notAttemptedState(id) {
  return {
    id, ok: false, notModified: false, stale: false, error: 'not_attempted', httpStatus: null, durationMs: null,
    attemptedAt: null, lastSuccessAt: null, baselineAt: null, etag: null, lastModified: null, validatorKey: null,
    itemCount: 0, items: [], seen: {},
  };
}

function errorCode(error) {
  return /^layout_changed/.test(String(error?.message ?? '')) ? 'layout_changed' : 'parse_error';
}

// Remembers recent ids per source so an item that drops off a listing and returns
// is not counted as new. Current items are moved to the newest end before trimming.
function updateSeen(previousSeen, items) {
  const seen = { ...(previousSeen ?? {}) };
  for (const item of items) {
    const firstSeenAt = Object.hasOwn(seen, item.id) ? seen[item.id] : item.firstSeenAt;
    delete seen[item.id];
    seen[item.id] = firstSeenAt;
  }
  const keys = Object.keys(seen);
  for (const key of keys.slice(0, Math.max(0, keys.length - SEEN_LIMIT))) delete seen[key];
  return seen;
}

async function parseItems(source, body, ctx, previousState, fetchedAt) {
  const raw = source.parse(body, ctx);
  if (!Array.isArray(raw)) throw new Error('parser returned a non-array');
  const maxItems = source.maxItems ?? 50;
  // Adapters cap newest first already; this keeps the cap date-based for any parser that does not.
  // Sorting after validation means a date validateRawItem dropped cannot win a place.
  const valid = newestFirst(raw.map((rawItem) => validateRawItem(rawItem, { fetchedAt })));
  const byCanonical = new Map();
  for (const validItem of valid) {
    if (byCanonical.size >= maxItems) break;
    const item = await normalizeItem(validItem, source);
    if (item && !byCanonical.has(item.canonicalUrl)) byCanonical.set(item.canonicalUrl, item);
  }

  const previousById = new Map((previousState?.items ?? []).map((item) => [item.id, item]));
  const previousSeen = previousState?.seen ?? {};
  const baselineAt = previousState?.baselineAt ?? null;
  return [...byCanonical.values()].map((item) => {
    let firstSeenAt;
    if (previousById.has(item.id)) firstSeenAt = previousById.get(item.id).firstSeenAt ?? null;
    else if (Object.hasOwn(previousSeen, item.id)) firstSeenAt = previousSeen[item.id] ?? null;
    else firstSeenAt = baselineAt && !publishedBeforeBaseline(item, baselineAt) ? fetchedAt : null;
    return { ...item, firstSeenAt, provenance: [{ ...item.provenance[0], firstSeenAt }] };
  });
}

function hostOf(source) {
  try { return new URL(source.url).hostname; } catch { return `invalid:${source.id}`; }
}

/**
 * Runs tasks [{host, run}] with at most `limit` at once and at most `perHost` per hostname, and
 * resolves to their results in input order. Among tasks allowed to start, the one whose host has
 * the most tasks still waiting goes first (then input order), so a host with many sources is not
 * left to run alone at the end. With the 15-source registry and every fetch hanging, a run takes
 * 3 deadlines (about 24 s at the default 8 s), not 4.
 */
function runPool(tasks, { limit, perHost }) {
  const waiting = tasks.map((task, index) => ({ ...task, index }));
  const waitingByHost = new Map();
  for (const task of waiting) waitingByHost.set(task.host, (waitingByHost.get(task.host) ?? 0) + 1);
  const runningByHost = new Map();
  const results = new Array(tasks.length);
  let running = 0;
  let failed = false;

  return new Promise((resolve, reject) => {
    const pump = () => {
      if (failed) return;
      if (waiting.length === 0 && running === 0) {
        resolve(results);
        return;
      }
      while (running < limit) {
        let best = -1;
        for (let i = 0; i < waiting.length; i += 1) {
          const { host } = waiting[i];
          if ((runningByHost.get(host) ?? 0) >= perHost) continue;
          if (best === -1 || waitingByHost.get(host) > waitingByHost.get(waiting[best].host)) best = i;
        }
        if (best === -1) return;
        const [task] = waiting.splice(best, 1);
        running += 1;
        waitingByHost.set(task.host, waitingByHost.get(task.host) - 1);
        runningByHost.set(task.host, (runningByHost.get(task.host) ?? 0) + 1);
        Promise.resolve()
          .then(task.run)
          .then((value) => { results[task.index] = value; }, (error) => { failed = true; reject(error); })
          .finally(() => {
            running -= 1;
            runningByHost.set(task.host, runningByHost.get(task.host) - 1);
            pump();
          });
      }
    };
    pump();
  });
}

// Called when a connection slot is free, so attemptedAt, durationMs and the fetch deadline all
// start at dispatch, not when the run started.
async function ingestSource(source, previousState, options) {
  const { now, fetchImpl, timeoutMs, retries, staleMaxHours, retryDelayMs, maxBytes, sleep } = options;
  const attemptedAt = new Date(toMs(now())).toISOString();
  const started = clock();
  const result = await fetchSource(source, { previousState, fetchImpl, timeoutMs, retries, retryDelayMs, maxBytes, sleep });
  const fetchedAt = new Date(toMs(now())).toISOString();
  const base = { id: source.id, attemptedAt, httpStatus: result.httpStatus ?? null };

  let error = result.kind === 'error' ? result.error : null;
  if (result.kind === 'ok') {
    try {
      const items = await parseItems(source, result.body, { source, url: result.finalUrl, fetchedAt }, previousState, fetchedAt);
      return {
        ...base, ok: true, notModified: false, stale: false, error: null,
        durationMs: Math.round(clock() - started),
        lastSuccessAt: fetchedAt, baselineAt: previousState?.baselineAt ?? fetchedAt,
        etag: result.etag ?? null, lastModified: result.lastModified ?? null, validatorKey: validatorKey(source),
        itemCount: items.length, items, seen: updateSeen(previousState?.seen, items),
      };
    } catch (parseError) {
      error = errorCode(parseError);
    }
  }

  if (result.kind === 'not_modified') {
    const items = previousState?.items ?? [];
    return {
      ...base, ok: true, notModified: true, stale: false, error: null,
      durationMs: Math.round(clock() - started),
      lastSuccessAt: fetchedAt, baselineAt: previousState?.baselineAt ?? fetchedAt,
      etag: result.etag ?? previousState?.etag ?? null, lastModified: result.lastModified ?? previousState?.lastModified ?? null,
      validatorKey: validatorKey(source),
      itemCount: items.length, items, seen: previousState?.seen ?? {},
    };
  }

  const lastSuccessMs = Date.parse(previousState?.lastSuccessAt ?? '');
  const keep = Number.isFinite(lastSuccessMs) && toMs(now()) - lastSuccessMs <= staleMaxHours * HOUR_MS;
  const items = keep ? previousState?.items ?? [] : [];
  return {
    ...base, ok: false, notModified: false, stale: items.length > 0, error,
    durationMs: Math.round(clock() - started),
    lastSuccessAt: previousState?.lastSuccessAt ?? null, baselineAt: previousState?.baselineAt ?? null,
    // Dropped items must not be "revalidated" by a later 304, so their validators go too.
    etag: keep ? previousState?.etag ?? null : null,
    lastModified: keep ? previousState?.lastModified ?? null : null,
    validatorKey: keep ? previousState?.validatorKey ?? null : null,
    itemCount: items.length, items, seen: previousState?.seen ?? {},
  };
}

const positiveInt = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);

/**
 * Returns a version 2 Snapshot.
 * Fetches run through a pool: at most `concurrency` at once and `perHostConcurrency` per hostname.
 * Extra options for tests: retryDelayMs, maxBytes, sleep.
 */
export async function runIngestion({
  sources,
  previous = null,
  now = () => new Date(),
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = 8000,
  retries = 1,
  staleMaxHours = 72,
  onlySourceIds = null,
  log = defaultLog,
  retryDelayMs = 300,
  maxBytes = undefined,
  sleep = undefined,
  concurrency = CONCURRENCY,
  perHostConcurrency = PER_HOST_CONCURRENCY,
} = {}) {
  const startedAt = new Date(toMs(now())).toISOString();
  const previousStates = previous?.version === 2 && previous.sources ? previous.sources : {};
  const only = onlySourceIds ? new Set(onlySourceIds) : null;
  const options = { now, fetchImpl, timeoutMs, retries, staleMaxHours, retryDelayMs, maxBytes, sleep };
  const runStarted = clock();

  const states = new Array(sources.length);
  const tasks = [];
  sources.forEach((source, index) => {
    const previousState = previousStates[source.id] ?? null;
    if (only && !only.has(source.id)) {
      states[index] = { state: previousState ?? notAttemptedState(source.id), attempted: false };
      return;
    }
    tasks.push({
      sourceIndex: index,
      host: hostOf(source),
      run: async () => {
        const queuedMs = Math.round(clock() - runStarted);
        const state = await ingestSource(source, previousState, options);
        log({
          event: 'ingest_source', id: source.id, ok: state.ok, notModified: state.notModified, stale: state.stale,
          httpStatus: state.httpStatus, durationMs: state.durationMs, queuedMs, itemCount: state.itemCount, error: state.error,
        });
        return { state, attempted: true };
      },
    });
  });
  const results = await runPool(tasks, { limit: positiveInt(concurrency, CONCURRENCY), perHost: positiveInt(perHostConcurrency, PER_HOST_CONCURRENCY) });
  tasks.forEach((task, i) => { states[task.sourceIndex] = results[i]; });

  const items = mergeSourceItems(states.map(({ state }, order) => ({ order, items: state.items ?? [] })));
  const ingestedAt = new Date(toMs(now())).toISOString();
  const nowMs = toMs(ingestedAt);
  const sourceStates = {};
  const lag = {};
  sources.forEach((source, index) => {
    const { state } = states[index];
    sourceStates[source.id] = state;
    lag[source.id] = state.items?.length ? computeSourceLag(state.items, source.id, nowMs, state.baselineAt) : nullLag();
  });

  const attempted = states.filter((s) => s.attempted).map((s) => s.state);
  const anySuccess = attempted.some((state) => state.ok);
  const snapshot = {
    version: 2,
    startedAt,
    ingestedAt,
    lastSuccessfulIngestAt: anySuccess ? ingestedAt : previous?.lastSuccessfulIngestAt ?? null,
    sources: sourceStates,
    items,
    lag,
  };
  log({
    event: 'ingest_run', startedAt, ingestedAt, attempted: attempted.length,
    ok: attempted.filter((s) => s.ok).length, notModified: attempted.filter((s) => s.notModified).length,
    failed: attempted.filter((s) => !s.ok).length, stale: attempted.filter((s) => s.stale).length, items: items.length,
  });
  return snapshot;
}

export function publicSourceStatus(snapshot, sources) {
  return sources.map((source) => {
    const state = snapshot?.sources?.[source.id];
    return {
      id: source.id,
      name: source.name,
      category: source.category,
      type: source.type === 'official' ? 'official' : 'discovery',
      ok: Boolean(state?.ok),
      stale: Boolean(state?.stale),
      error: state ? state.error ?? null : 'not_attempted',
      itemCount: state?.itemCount ?? 0,
      lastAttemptAt: state?.attemptedAt ?? null,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      durationMs: state?.durationMs ?? null,
    };
  });
}

export function publicLag(snapshot, sources) {
  return Object.fromEntries(sources.map((source) => [source.id, snapshot?.lag?.[source.id] ?? nullLag()]));
}

export function hasUsableData(snapshot) {
  if (!snapshot) return false;
  return (snapshot.items?.length ?? 0) > 0 || Object.values(snapshot.sources ?? {}).some((state) => state?.ok);
}
