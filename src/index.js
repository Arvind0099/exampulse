import { sources as registry, activeSources } from './sources.js';
import { toRss, toJsonFeed } from './feed.js';
import { withDerivedFields } from './enrich.js';
import {
  runIngestion, publicSourceStatus, publicLag, hasUsableData, snapshotKey, loadSnapshot, saveSnapshot,
  supabaseWriteConfigured, supabaseReadConfigured, writeSnapshotToSupabase, readNewsFromSupabase, readSourcesFromSupabase,
} from './ingest/index.js';

const CATEGORIES = ['ssc', 'rrb', 'banking', 'other'];
const SOURCE_TYPES = ['official', 'discovery'];
const NULL_LAG = { precision: null, sampleSize: 0, windowDays: 30 };
const LAG_BASIS = 'Delay is the time this service first saw a notice minus the publication time given by the source. Notices already listed when monitoring of a source began are excluded.';
const BASE_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };
const CORS_HEADERS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'ETag' };
const UNAVAILABLE_HEADERS = { ...CORS_HEADERS, 'cache-control': 'no-store', 'retry-after': '60' };
const CRON_INTERVAL_MINUTES = 5;
const FAILURE_MEMO_MS = 60_000;
// Query parameters give about 1.5M news variants, so the per-isolate read cache must be bounded.
const READ_CACHE_MAX_ENTRIES = 100;

function respond(body, { status = 200, headers = {}, head = false } = {}) {
  return new Response(head ? null : body, { status, headers: { ...BASE_HEADERS, ...headers } });
}

function json(data, status = 200, headers = {}, head = false) {
  return respond(JSON.stringify(data), { status, head, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

function intSetting(value, min, max, fallback) {
  const number = Number(value);
  return Number.isInteger(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function settings(env) {
  const ttlSeconds = intSetting(env.CACHE_TTL_SECONDS, 60, 3600, 600);
  return {
    ttlSeconds,
    responseMaxAge: Math.min(60, ttlSeconds),
    staleAfterMs: ttlSeconds * 2000,
    staleSourceMaxHours: intSetting(env.STALE_SOURCE_MAX_HOURS, 1, 720, 72),
    backend: env.DATA_BACKEND === 'supabase' ? 'supabase' : 'live',
    liveFallback: env.LIVE_FALLBACK !== 'false',
  };
}

function parseQuery(url) {
  const params = url.searchParams;
  const category = params.get('category') || null;
  if (category && !CATEGORIES.includes(category)) return { error: { error: 'invalid_category', allowed: CATEGORIES } };
  const sourceType = params.get('sourceType') || null;
  if (sourceType && !SOURCE_TYPES.includes(sourceType)) return { error: { error: 'invalid_source_type', allowed: SOURCE_TYPES } };
  const limit = Number(params.get('limit') || '20');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return { error: { error: 'invalid_limit', allowed: '1..100' } };
  const offset = Number(params.get('offset') || '0');
  if (!Number.isInteger(offset) || offset < 0 || offset > 1000) return { error: { error: 'invalid_offset', allowed: '0..1000' } };
  return { query: { category, sourceType, limit, offset } };
}

function shortError(error) {
  return String(error?.message ?? error ?? 'unknown').slice(0, 120);
}

function edgeCache() {
  return typeof caches !== 'undefined' && caches?.default ? caches.default : null;
}

// Snapshot and read-cache keys use https plus the hostname only, so scheme and port variants of
// one host share one snapshot and one upstream fan-out.
function keyBase(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname ? `https://${url.hostname}` : null;
  } catch {
    return null;
  }
}

// The backend reads actually use: Supabase only when it is selected and its read config is complete.
function readBackend(cfg, env) {
  return cfg.backend === 'supabase' && supabaseReadConfigured(env) ? 'supabase' : 'live';
}

function makeEtag(parts) {
  return `W/"${parts.map((part) => String(part ?? 'none').replace(/[^A-Za-z0-9._-]/g, '')).join('-')}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const bare = etag.replace(/^W\//, '');
  return header.split(',').some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value.replace(/^W\//, '') === bare;
  });
}

function pollInterval(source) {
  const minutes = Number(source.pollMinutes);
  return Number.isInteger(minutes) && minutes >= CRON_INTERVAL_MINUTES ? minutes : 15;
}

// When every source failed and old items are still worth showing, keep those items but
// report the latest (failed) source states, so status never claims a source is healthy.
// itemCount is the number of shown items each source reported.
class UnusableResponse extends Error {
  constructor(status, text) {
    super('unusable_response');
    this.status = status;
    this.text = text;
  }
}

function keepOldItems(fresh, current) {
  const counts = new Map();
  for (const item of current.items) {
    for (const id of new Set((item.provenance ?? []).map((entry) => entry.sourceId))) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const sources = Object.fromEntries(Object.entries(fresh.sources ?? {})
    .map(([id, state]) => [id, { ...state, stale: counts.has(id), itemCount: counts.get(id) ?? 0 }]));
  return { ...fresh, sources, items: current.items, lag: current.lag, lastSuccessfulIngestAt: current.lastSuccessfulIngestAt };
}

export function createApp(options = {}) {
  const deps = {
    sources: options.sources ?? registry,
    fetchImpl: options.fetchImpl ?? ((...args) => fetch(...args)),
    now: options.now ?? (() => new Date()),
    log: options.log ?? ((entry) => console.log(JSON.stringify(entry))),
    ingest: options.ingest ?? {},
  };
  // Separates snapshots of different source sets that share one origin (DISCOVERY_FEEDS).
  const scope = options.snapshotScope ? `/${String(options.snapshotScope).replace(/[^a-z0-9-]/gi, '')}` : '';
  const inflight = new Map();
  // Cold-start failures are remembered briefly so an outage does not re-fetch every source per request.
  const recentFailures = new Map();
  const readCache = new Map();
  const statusReadCache = new Map();
  const readInflight = new Map();
  const nowMs = () => deps.now().getTime();
  const store = (cache, key) => ({ cache, key, now: nowMs, log: deps.log });

  function statusFor(list) {
    const byId = new Map((Array.isArray(list) ? list : Object.values(list ?? {})).map((entry) => [entry.id, entry]));
    return deps.sources.map((source) => {
      const entry = byId.get(source.id) ?? {};
      return {
        id: source.id,
        ok: entry.ok === true,
        name: source.name,
        category: source.category,
        type: source.type,
        stale: entry.stale === true,
        error: entry.ok === true ? null : (entry.error ?? 'not_attempted'),
        itemCount: Number.isInteger(entry.itemCount) ? entry.itemCount : 0,
        lastAttemptAt: entry.lastAttemptAt ?? null,
        lastSuccessAt: entry.lastSuccessAt ?? null,
        durationMs: Number.isFinite(entry.durationMs) ? entry.durationMs : null,
      };
    });
  }

  // Always resolves to a snapshot that is usable, or to the failed attempt when nothing usable exists.
  function refresh({ key, cache, previous, cfg }) {
    const running = inflight.get(key);
    if (running) return running;
    const promise = runIngestion({
      ...deps.ingest,
      sources: deps.sources,
      previous,
      now: deps.now,
      fetchImpl: deps.fetchImpl,
      staleMaxHours: cfg.staleSourceMaxHours,
      log: deps.log,
    }).then(async (fresh) => {
      let result = fresh;
      if (!hasUsableData(fresh) && previous && hasUsableData(previous)) result = keepOldItems(fresh, previous);
      if (hasUsableData(result)) {
        recentFailures.delete(key);
        await saveSnapshot(store(cache, key), result);
      } else {
        recentFailures.set(key, { at: nowMs(), snapshot: result });
      }
      return result;
    }).finally(() => inflight.delete(key));
    inflight.set(key, promise);
    return promise;
  }

  // Only a cold start waits for upstream. Past the TTL the previous snapshot is served (meta.stale
  // labels it once it is old) while one refresh runs in the background.
  async function liveSnapshot({ ctx, cfg, base }) {
    const cache = edgeCache();
    const key = snapshotKey(`${base}${scope}`);
    // refreshAfterMs makes the store re-check the Cache API once the copy is due, so this isolate
    // picks up a refresh another isolate already saved instead of running its own.
    const current = await loadSnapshot({ ...store(cache, key), refreshAfterMs: cfg.ttlSeconds * 1000 });
    if (!current) {
      const failure = recentFailures.get(key);
      if (failure && nowMs() - failure.at < FAILURE_MEMO_MS) return failure.snapshot;
      return refresh({ key, cache, previous: null, cfg });
    }
    const age = nowMs() - Date.parse(current.ingestedAt);
    if (!(age < cfg.ttlSeconds * 1000)) {
      const background = refresh({ key, cache, previous: current, cfg })
        .catch((error) => deps.log({ event: 'refresh_failed', error: shortError(error) }));
      if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(background);
    }
    return current;
  }

  function remember(memory, cacheKey, value, ttlSeconds) {
    memory.delete(cacheKey);
    memory.set(cacheKey, { value, expiresAt: nowMs() + ttlSeconds * 1000 });
    while (memory.size > READ_CACHE_MAX_ENTRIES) memory.delete(memory.keys().next().value);
  }

  // Per-isolate memory first (the Cache API is a no-op on *.workers.dev), then the Cache API, then
  // the loader. Concurrent misses for one key share a single load; failures are not cached.
  function cachedRead({ cacheKey, ttlSeconds, ctx, load, memory = readCache }) {
    const remembered = memory.get(cacheKey);
    if (remembered && nowMs() < remembered.expiresAt) return Promise.resolve(remembered.value);
    const running = readInflight.get(cacheKey);
    if (running) return running;
    const promise = (async () => {
      const cache = edgeCache();
      const hit = cache ? await cache.match(cacheKey).catch(() => undefined) : undefined;
      let value = hit ? await hit.json().catch(() => null) : null;
      if (!value) {
        value = await load();
        if (cache) {
          const put = cache.put(cacheKey, new Response(JSON.stringify(value), {
            headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttlSeconds}` },
          })).catch(() => {});
          if (typeof ctx?.waitUntil === 'function') ctx.waitUntil(put);
        }
      }
      remember(memory, cacheKey, value, ttlSeconds);
      return value;
    })().finally(() => readInflight.delete(cacheKey));
    readInflight.set(cacheKey, promise);
    return promise;
  }

  // Both Supabase readers fetch api_source_status, which does not depend on the query. Serving that
  // request from its own cache entry (kept apart from the bounded per-query entries) makes a new
  // news variant cost one Supabase call, not two. Rows are cached as returned because the readers
  // map them against the current STALE_SOURCE_MAX_HOURS cutoff. Error and unusable responses are
  // handed back uncached, so the reader reports its usual error code.
  function statusCachingFetch({ cfg, ctx, base }) {
    return async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (!url.pathname.endsWith('/rest/v1/api_source_status')) return deps.fetchImpl(input, init);
      try {
        const { rows } = await cachedRead({
          cacheKey: `${base}/__cache/supabase-status-v1`,
          ttlSeconds: cfg.responseMaxAge,
          ctx,
          memory: statusReadCache,
          load: async () => {
            const response = await deps.fetchImpl(input, init);
            const text = await response.text();
            let rows = null;
            try {
              rows = response.ok ? JSON.parse(text) : null;
            } catch {
              // Not JSON: handed back below.
            }
            if (!Array.isArray(rows)) throw new UnusableResponse(response.status, text);
            return { rows };
          },
        });
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
      } catch (error) {
        if (error instanceof UnusableResponse) return new Response(error.text || null, { status: error.status });
        throw error;
      }
    };
  }

  function supabaseReadOptions(req) {
    return { fetchImpl: statusCachingFetch(req), staleMaxHours: req.cfg.staleSourceMaxHours, now: deps.now };
  }

  // Resolves to the Supabase result, or to null when reads are not configured or failed (logged
  // as a short code; keys never reach the log). The caller then applies LIVE_FALLBACK.
  async function readSupabase({ env, ctx, cfg }, cacheKey, load) {
    if (!supabaseReadConfigured(env)) {
      deps.log({ event: 'supabase_read_not_configured' });
      return null;
    }
    try {
      return await cachedRead({ cacheKey, ttlSeconds: cfg.responseMaxAge, ctx, load });
    } catch (error) {
      deps.log({ event: 'supabase_read_failed', error: shortError(error) });
      return null;
    }
  }

  async function loadNews(req, query) {
    const { env, cfg, base } = req;
    if (cfg.backend === 'supabase') {
      const variant = `${query.category ?? 'all'}.${query.sourceType ?? 'all'}.${query.limit}.${query.offset}`;
      const result = await readSupabase(req, `${base}/__cache/supabase-news-v1/${variant}`,
        () => readNewsFromSupabase(env, query, supabaseReadOptions(req)));
      if (result) {
        return {
          ok: true,
          items: result.items,
          total: result.total,
          status: statusFor(result.sourceStatus),
          info: { ingestedAt: result.ingestedAt ?? null, lastSuccessfulIngestAt: result.lastSuccessfulIngestAt ?? null, backend: 'supabase' },
        };
      }
      if (!cfg.liveFallback) return { ok: false, status: 503, body: { error: 'storage_unavailable' } };
    }
    const snapshot = await liveSnapshot(req);
    const status = statusFor(publicSourceStatus(snapshot, deps.sources));
    if (!hasUsableData(snapshot)) return { ok: false, status: 503, body: { error: 'upstream_unavailable', sources: status } };
    let filtered = snapshot.items;
    if (query.category) filtered = filtered.filter((item) => item.category === query.category);
    if (query.sourceType) filtered = filtered.filter((item) => item.sourceType === query.sourceType);
    return {
      ok: true,
      items: filtered.slice(query.offset, query.offset + query.limit),
      total: filtered.length,
      status,
      info: { ingestedAt: snapshot.ingestedAt ?? null, lastSuccessfulIngestAt: snapshot.lastSuccessfulIngestAt ?? null, backend: 'live' },
    };
  }

  // format: 'json' (the API), 'rss' (/rss.xml) or 'jsonfeed' (/feed.json, JSON Feed 1.1).
  async function newsRoute(req, format) {
    const { request, url, cfg, head } = req;
    const parsed = parseQuery(url);
    if (parsed.error) return json(parsed.error, 400, CORS_HEADERS, head);
    const { query } = parsed;
    const result = await loadNews(req, query);
    if (!result.ok) return json(result.body, result.status, UNAVAILABLE_HEADERS, head);
    // kind and linkType are derived per response, so they reach items stored before they existed.
    const items = result.items.map(withDerivedFields);

    const now = deps.now();
    const last = result.info.lastSuccessfulIngestAt;
    const stale = !last || now.getTime() - Date.parse(last) > cfg.staleAfterMs;
    const etag = makeEtag([
      'v3', result.info.backend, Date.parse(result.info.ingestedAt).toString(36), stale ? 's' : 'f',
      query.category ?? 'all', query.sourceType ?? 'all', query.limit, query.offset, format,
    ]);
    const headers = { ...CORS_HEADERS, 'cache-control': `public, max-age=${cfg.responseMaxAge}`, etag };
    if (etagMatches(request.headers.get('if-none-match'), etag)) return respond(null, { status: 304, headers });

    if (format === 'rss') {
      const body = toRss(items, { origin: url.origin, ingestedAt: result.info.ingestedAt });
      return respond(body, { head, headers: { ...headers, 'content-type': 'application/rss+xml; charset=utf-8' } });
    }
    if (format === 'jsonfeed') {
      const body = JSON.stringify(toJsonFeed(items, { origin: url.origin, ingestedAt: result.info.ingestedAt }));
      return respond(body, { head, headers: { ...headers, 'content-type': 'application/feed+json; charset=utf-8' } });
    }
    const failing = result.status.filter((source) => !source.ok).length;
    return json({
      data: items,
      meta: {
        total: result.total,
        limit: query.limit,
        offset: query.offset,
        categories: CATEGORIES,
        sourceStatus: result.status,
        provisional: true,
        ingestedAt: result.info.ingestedAt,
        lastSuccessfulIngestAt: last ?? null,
        servedAt: now.toISOString(),
        stale,
        staleAfterSeconds: cfg.staleAfterMs / 1000,
        partial: failing > 0,
        staleSourceCount: failing,
        backend: result.info.backend,
      },
    }, 200, headers, head);
  }

  async function sourcesRoute(req) {
    const { env, cfg, base, head } = req;
    let statusList = null;
    let lag = {};
    let info = null;
    if (cfg.backend === 'supabase') {
      const result = await readSupabase(req, `${base}/__cache/supabase-sources-v1`,
        () => readSourcesFromSupabase(env, supabaseReadOptions(req)));
      if (result) {
        statusList = statusFor(result.status);
        lag = result.lag ?? {};
        info = { ingestedAt: result.ingestedAt ?? null, lastSuccessfulIngestAt: result.lastSuccessfulIngestAt ?? null, backend: 'supabase' };
      } else if (!cfg.liveFallback) {
        return json({ error: 'storage_unavailable' }, 503, UNAVAILABLE_HEADERS, head);
      }
    }
    if (!info) {
      const snapshot = await liveSnapshot(req);
      statusList = statusFor(publicSourceStatus(snapshot, deps.sources));
      lag = publicLag(snapshot, deps.sources);
      info = { ingestedAt: snapshot.ingestedAt ?? null, lastSuccessfulIngestAt: snapshot.lastSuccessfulIngestAt ?? null, backend: 'live' };
    }
    const statusById = new Map(statusList.map((entry) => [entry.id, entry]));
    return json({
      sources: deps.sources.map((source) => ({
        id: source.id,
        name: source.name,
        category: source.category,
        type: source.type,
        format: source.format,
        feedUrl: source.url,
        officialSite: source.officialSite,
        verified: false,
        pollMinutes: source.pollMinutes,
        status: statusById.get(source.id) ?? null,
        lag: lag[source.id] ?? NULL_LAG,
      })),
      meta: {
        ...info,
        servedAt: deps.now().toISOString(),
        lagBasis: LAG_BASIS,
        lagNote: info.backend === 'live'
          ? 'Live mode keeps first-seen times in the edge cache of one data centre, which can be evicted, so these figures are indicative.'
          : null,
      },
    }, 200, { ...CORS_HEADERS, 'cache-control': `public, max-age=${cfg.responseMaxAge}` }, head);
  }

  async function route(request, env, ctx) {
    const url = new URL(request.url);
    const head = request.method === 'HEAD';
    if (request.method === 'OPTIONS') {
      return respond(null, {
        status: 204,
        headers: { ...CORS_HEADERS, 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': 'If-None-Match', 'access-control-max-age': '86400' },
      });
    }
    if (request.method !== 'GET' && !head) return json({ error: 'method_not_allowed' }, 405, { ...CORS_HEADERS, allow: 'GET, HEAD, OPTIONS' });
    const cfg = settings(env);
    const base = keyBase(env.PUBLIC_ORIGIN) ?? keyBase(url.href);
    const req = { request, url, env, ctx, cfg, head, base };
    switch (url.pathname) {
      case '/health':
        return json({
          status: 'ok', service: 'exam-news-feed', backend: readBackend(cfg, env), configuredBackend: cfg.backend,
        }, 200, { ...CORS_HEADERS, 'cache-control': 'no-store' }, head);
      case '/api/v1/news':
        return newsRoute(req, 'json');
      case '/rss.xml':
        return newsRoute(req, 'rss');
      case '/feed.json':
        return newsRoute(req, 'jsonfeed');
      case '/api/v1/sources':
        return sourcesRoute(req);
      default:
        if (!url.pathname.startsWith('/api/') && typeof env.ASSETS?.fetch === 'function') return env.ASSETS.fetch(request);
        return json({ error: 'not_found' }, 404, CORS_HEADERS, head);
    }
  }

  return {
    async fetch(request, env, ctx) {
      try {
        return await route(request, env ?? {}, ctx ?? {});
      } catch (error) {
        deps.log({ event: 'request_failed', error: shortError(error) });
        return json({ error: 'internal_error' }, 500, { ...CORS_HEADERS, 'cache-control': 'no-store' });
      }
    },

    // Writes only when Supabase write secrets exist; live mode ingests on request instead.
    async scheduled(controller, env, ctx) {
      env = env ?? {};
      if (!supabaseWriteConfigured(env)) {
        deps.log({ event: 'cron_skipped', reason: 'supabase_write_not_configured' });
        return;
      }
      const cfg = settings(env);
      const minute = Math.floor((Number(controller?.scheduledTime) || deps.now().getTime()) / 60000);
      const due = deps.sources.filter((source) => minute % pollInterval(source) === 0).map((source) => source.id);
      if (due.length === 0) {
        deps.log({ event: 'cron_skipped', reason: 'no_sources_due' });
        return;
      }
      const base = keyBase(env.PUBLIC_ORIGIN);
      const cache = base ? edgeCache() : null;
      // The cron never touches the live snapshot: it fetches only due sources, so its snapshot holds
      // not_attempted placeholders and must not be served, and live refreshes must not reset its state.
      const key = snapshotKey(`${base ?? 'https://cron.invalid'}/cron${scope}`);
      const previous = await loadSnapshot(store(cache, key));
      const snapshot = await runIngestion({
        ...deps.ingest,
        sources: deps.sources,
        previous,
        now: deps.now,
        fetchImpl: deps.fetchImpl,
        staleMaxHours: cfg.staleSourceMaxHours,
        onlySourceIds: due,
        log: deps.log,
      });
      if (hasUsableData(snapshot)) await saveSnapshot(store(cache, key), snapshot);
      const result = await writeSnapshotToSupabase(env, snapshot, { sources: deps.sources, fetchImpl: deps.fetchImpl, attemptedSourceIds: due });
      const rejected = result?.summary?.items_rejected;
      deps.log({
        event: 'cron_ingest',
        due: due.length,
        written: result?.ok === true,
        error: result?.ok ? null : (result?.error ?? 'unknown'),
        itemsRejected: Number.isFinite(rejected) ? rejected : null,
      });
    },
  };
}

// One app per source set; env is only known per request, and DISCOVERY_FEEDS may differ per environment.
const variants = new Map();
function appFor(env) {
  const officialOnly = env?.DISCOVERY_FEEDS === 'off';
  let app = variants.get(officialOnly);
  if (!app) {
    app = createApp({ sources: activeSources(env), snapshotScope: officialOnly ? 'official-only' : '' });
    variants.set(officialOnly, app);
  }
  return app;
}

export default {
  fetch: (request, env, ctx) => appFor(env).fetch(request, env, ctx),
  scheduled: (controller, env, ctx) => appFor(env).scheduled(controller, env, ctx),
};
