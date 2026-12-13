// Supabase (PostgREST) access for the exam news Worker, using plain fetch instead of an SDK.
// Writes go through the ingest_snapshot RPC with SUPABASE_SERVICE_ROLE_KEY (cron only); reads use
// SUPABASE_READ_KEY against the api_* views. Keys are only ever placed in request headers: they
// never appear in logs, errors, or return values. Errors are reported as short codes.

const CATEGORIES = new Set(['ssc', 'rrb', 'banking', 'other']);
const SOURCE_TYPES = new Set(['official', 'discovery']);
const FORMATS = new Set(['html', 'rss', 'json']);
const ITEM_ID = /^[0-9a-f]{32}$/;
const SOURCE_ID = /^[a-z0-9][a-z0-9-]*$/;
// Case-sensitive to match the SQL check constraints; ingestion lower-cases the scheme.
const HTTP_URL = /^https?:\/\/\S+$/;
const MAX_TEXT = 2000;
const MAX_SOURCE_NAME = 200;
const PAYLOAD_VERSION = 2;
const DEFAULT_STALE_MAX_HOURS = 72;
const HOUR_MS = 3_600_000;
// id.asc makes the order total, so offset pages neither repeat nor skip tied rows.
const NEWS_ORDER = 'published_at.desc.nullslast,first_seen_at.desc.nullslast,title.asc,id.asc';

const NEWS_COLUMNS = [
  'id', 'title', 'url', 'canonical_url', 'category', 'source', 'source_id', 'source_type', 'official_site',
  'verified', 'published_at', 'published_precision', 'first_seen_at', 'exam', 'notice_type', 'provenance',
].join(',');
const STATUS_COLUMNS = [
  'id', 'name', 'category', 'type', 'ok', 'stale', 'error', 'item_count', 'last_attempt_at',
  'last_completed_at', 'last_success_at', 'duration_ms',
].join(',');
const LAG_COLUMNS = 'source_id,precision,sample_size,p50_minutes,p95_minutes,p50_days,p95_days,window_days';

export class SupabaseError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SupabaseError';
    this.code = code;
  }
}

function supabaseBase(env) {
  const raw = typeof env?.SUPABASE_URL === 'string' ? env.SUPABASE_URL.trim() : '';
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function secretValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function supabaseWriteConfigured(env) {
  return Boolean(supabaseBase(env) && secretValue(env?.SUPABASE_SERVICE_ROLE_KEY));
}

export function supabaseReadConfigured(env) {
  return env?.DATA_BACKEND === 'supabase' && Boolean(supabaseBase(env) && secretValue(env?.SUPABASE_READ_KEY));
}

// Legacy anon/service_role keys are JWTs and also go in Authorization. The newer
// sb_publishable_/sb_secret_ keys are not JWTs and must only be sent as apikey.
export function supabaseHeaders(key) {
  const headers = { apikey: key };
  if (key.startsWith('eyJ')) headers.authorization = `Bearer ${key}`;
  return headers;
}

async function send(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SupabaseError('supabase_timeout'));
    }, timeoutMs);
  });
  const request = Promise.resolve()
    .then(() => fetchImpl(url, { ...init, signal: controller.signal }))
    .catch(() => {
      throw new SupabaseError(controller.signal.aborted ? 'supabase_timeout' : 'supabase_network');
    });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function httpErrorCode(response) {
  let detail = '';
  try {
    const body = await response.json();
    if (body && typeof body.code === 'string' && /^[A-Za-z0-9]{3,10}$/.test(body.code)) detail = `_${body.code.toLowerCase()}`;
  } catch {
    // Body is not JSON; the status code is enough.
  }
  return `supabase_http_${response.status}${detail}`;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new SupabaseError('supabase_bad_response');
  }
}

const toIso = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

const httpUrl = (value) => (typeof value === 'string' && HTTP_URL.test(value) ? value : null);
// Postgres rejects the whole jsonb payload if any string holds U+0000 or an unpaired surrogate.
// toWellFormed() runs after slice() because slicing can split a surrogate pair.
const text = (value, max = MAX_TEXT) => (typeof value === 'string'
  ? value.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim().slice(0, max).toWellFormed()
  : '');
const optionalText = (value) => text(value) || null;

function precisionFor(publishedAt, precision) {
  if (!publishedAt) return null;
  return precision === 'date' ? 'date' : 'datetime';
}

function errorCode(value) {
  const code = String(value ?? 'unknown').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return code || 'unknown';
}

function validSourceDef(source) {
  return Boolean(source && SOURCE_ID.test(source.id ?? '') && CATEGORIES.has(source.category) && SOURCE_TYPES.has(source.type)
    && FORMATS.has(source.format) && httpUrl(source.url) && httpUrl(source.officialSite) && text(source.name));
}

function itemRow(merged, knownSources) {
  if (!merged || !ITEM_ID.test(merged.id ?? '')) return null;
  const canonicalUrl = httpUrl(merged.canonicalUrl);
  const url = httpUrl(merged.url);
  const title = text(merged.title);
  if (!canonicalUrl || !url || !title || !CATEGORIES.has(merged.category) || !knownSources.has(merged.sourceId)) return null;
  const publishedAt = toIso(merged.publishedAt);
  return {
    id: merged.id,
    canonical_url: canonicalUrl,
    url,
    title,
    category: merged.category,
    primary_source_id: merged.sourceId,
    published_at: publishedAt,
    published_precision: precisionFor(publishedAt, merged.publishedPrecision),
    exam: optionalText(merged.exam),
    notice_type: optionalText(merged.noticeType),
    observations: [],
  };
}

// Builds the ingest_snapshot payload. Only sources attempted in this run get a run row, and only
// sources that succeeded in this run (including 304 Not Modified) contribute observations; stale
// items carried forward from an earlier success are not re-observed. Every source item is its own
// observation (source_item_id = its own id), so two items of one source folded into one notice
// both reach the database.
export function buildIngestPayload(snapshot, { sources = [], attemptedSourceIds = null } = {}) {
  if (!snapshot || typeof snapshot !== 'object') throw new SupabaseError('supabase_payload_invalid');
  const registry = (sources ?? []).filter(validSourceDef);
  const knownSources = new Set(registry.map((source) => source.id));
  const states = snapshot.sources && typeof snapshot.sources === 'object' ? snapshot.sources : {};
  const runStartedAt = toIso(snapshot.startedAt) ?? toIso(snapshot.ingestedAt);
  const runCompletedAt = toIso(snapshot.ingestedAt) ?? runStartedAt;

  let attempted;
  if (Array.isArray(attemptedSourceIds)) {
    attempted = attemptedSourceIds.filter((id) => typeof id === 'string');
  } else {
    attempted = Object.keys(states).filter((id) => {
      const at = toIso(states[id]?.attemptedAt);
      return at && (!runStartedAt || at >= runStartedAt);
    });
  }

  const runs = [];
  for (const id of new Set(attempted)) {
    const state = states[id];
    if (!state || !knownSources.has(id)) continue;
    const startedAt = toIso(state.attemptedAt) ?? runStartedAt;
    if (!startedAt) continue;
    const durationMs = Number.isInteger(state.durationMs) && state.durationMs >= 0 ? state.durationMs : null;
    let completedAt = durationMs !== null ? new Date(Date.parse(startedAt) + durationMs).toISOString() : runCompletedAt ?? startedAt;
    if (completedAt < startedAt) completedAt = startedAt;
    const success = state.ok === true;
    const httpStatus = Number.isInteger(state.httpStatus) && state.httpStatus >= 100 && state.httpStatus <= 599 ? state.httpStatus : null;
    runs.push({
      source_id: id,
      started_at: startedAt,
      completed_at: completedAt,
      success,
      not_modified: success && state.notModified === true,
      http_status: httpStatus,
      duration_ms: durationMs,
      error_code: success ? null : errorCode(state.error),
      items_found: success ? (Array.isArray(state.items) ? state.items.length : Number(state.itemCount) || 0) : 0,
      _stale: state.stale === true,
    });
  }

  const mergedByObservation = new Map();
  const mergedById = new Map();
  for (const merged of Array.isArray(snapshot.items) ? snapshot.items : []) {
    if (!merged) continue;
    mergedById.set(merged.id, merged);
    for (const entry of Array.isArray(merged.provenance) ? merged.provenance : []) {
      if (entry?.sourceId && entry.url) mergedByObservation.set(`${entry.sourceId}\n${entry.url}`, merged);
    }
  }

  const items = new Map();
  const seenObservations = new Set();
  for (const run of runs) {
    if (!run.success || run._stale) continue;
    for (const item of Array.isArray(states[run.source_id].items) ? states[run.source_id].items : []) {
      const url = httpUrl(item?.url);
      const title = text(item?.title);
      if (!url || !title || !ITEM_ID.test(item.id ?? '')) continue;
      const key = `${run.source_id}\n${item.id}`;
      if (seenObservations.has(key)) continue;
      // An item's own id names its merged group unless the group was folded into another notice.
      const merged = mergedById.get(item.id) ?? mergedByObservation.get(`${run.source_id}\n${url}`) ?? item;
      let row = items.get(merged.id);
      if (!row) {
        row = itemRow(merged, knownSources);
        if (!row) continue;
        items.set(row.id, row);
      }
      seenObservations.add(key);
      const publishedAt = toIso(item.publishedAt);
      row.observations.push({
        source_id: run.source_id,
        source_item_id: item.id,
        url,
        title,
        published_at: publishedAt,
        published_precision: precisionFor(publishedAt, item.publishedPrecision),
        fetched_at: run.started_at,
        raw: {
          canonicalUrl: httpUrl(item.canonicalUrl),
          exam: optionalText(item.exam),
          noticeType: optionalText(item.noticeType),
        },
      });
    }
  }

  return {
    version: PAYLOAD_VERSION,
    run_started_at: runStartedAt,
    run_completed_at: runCompletedAt,
    sources: registry.map((source) => ({
      id: source.id,
      name: text(source.name, MAX_SOURCE_NAME),
      category: source.category,
      type: source.type,
      format: source.format,
      feed_url: source.url,
      official_site: source.officialSite,
      poll_minutes: Number.isInteger(source.pollMinutes) ? Math.min(1440, Math.max(1, source.pollMinutes)) : 15,
    })),
    runs: runs.map(({ _stale, ...run }) => run),
    items: [...items.values()].filter((row) => row.observations.length > 0),
  };
}

export async function writeSnapshotToSupabase(env, snapshot, {
  sources = [], fetchImpl = (...args) => fetch(...args), attemptedSourceIds = null, timeoutMs = 8000,
} = {}) {
  if (!supabaseWriteConfigured(env)) return { ok: false, error: 'supabase_not_configured' };
  let payload;
  try {
    payload = buildIngestPayload(snapshot, { sources, attemptedSourceIds });
  } catch {
    return { ok: false, error: 'supabase_payload_invalid' };
  }
  if (payload.runs.length === 0 && payload.items.length === 0) {
    return { ok: true, summary: { skipped: true, reason: 'nothing_attempted' } };
  }
  const key = secretValue(env.SUPABASE_SERVICE_ROLE_KEY);
  try {
    const response = await send(fetchImpl, `${supabaseBase(env)}/rest/v1/rpc/ingest_snapshot`, {
      method: 'POST',
      headers: { ...supabaseHeaders(key), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ p_payload: payload }),
    }, timeoutMs);
    if (!response.ok) return { ok: false, error: await httpErrorCode(response) };
    const summary = await readJson(response);
    return { ok: true, summary: summary && typeof summary === 'object' ? summary : null };
  } catch (error) {
    return { ok: false, error: error instanceof SupabaseError ? error.code : 'supabase_network' };
  }
}

// Start time of the newest stored ingestion run of any source, or null when there is none. Uses
// the service key: the ingest trigger reads it to refuse runs that come too soon after another.
export async function latestRunStartedAt(env, { fetchImpl = (...args) => fetch(...args), timeoutMs = 5000 } = {}) {
  if (!supabaseWriteConfigured(env)) throw new SupabaseError('supabase_not_configured');
  const key = secretValue(env.SUPABASE_SERVICE_ROLE_KEY);
  const response = await send(fetchImpl, `${supabaseBase(env)}/rest/v1/ingestion_runs?select=started_at&order=started_at.desc&limit=1`, {
    method: 'GET',
    headers: { ...supabaseHeaders(key), accept: 'application/json' },
  }, timeoutMs);
  if (!response.ok) throw new SupabaseError(await httpErrorCode(response));
  const rows = await readJson(response);
  return Array.isArray(rows) && typeof rows[0]?.started_at === 'string' ? rows[0].started_at : null;
}

// Latest run start per source, as {sourceId: iso}, from the newest 200 runs (enough for every
// source polled within the last few runs; a source missing here is simply due). Service key.
export async function lastAttemptsBySource(env, { fetchImpl = (...args) => fetch(...args), timeoutMs = 5000 } = {}) {
  if (!supabaseWriteConfigured(env)) throw new SupabaseError('supabase_not_configured');
  const key = secretValue(env.SUPABASE_SERVICE_ROLE_KEY);
  const response = await send(fetchImpl, `${supabaseBase(env)}/rest/v1/ingestion_runs?select=source_id,started_at&order=started_at.desc&limit=200`, {
    method: 'GET',
    headers: { ...supabaseHeaders(key), accept: 'application/json' },
  }, timeoutMs);
  if (!response.ok) throw new SupabaseError(await httpErrorCode(response));
  const rows = await readJson(response);
  if (!Array.isArray(rows)) throw new SupabaseError('supabase_bad_response');
  const latest = {};
  for (const row of rows) {
    if (typeof row?.source_id === 'string' && typeof row.started_at === 'string' && !(row.source_id in latest)) latest[row.source_id] = row.started_at;
  }
  return latest;
}

async function getRows(env, path, params, { fetchImpl, timeoutMs, count = false }) {
  const key = secretValue(env.SUPABASE_READ_KEY);
  const headers = { ...supabaseHeaders(key), accept: 'application/json' };
  if (count) headers.prefer = 'count=exact';
  const response = await send(fetchImpl, `${supabaseBase(env)}/rest/v1/${path}?${params}`, { method: 'GET', headers }, timeoutMs);
  // With an exact count, PostgREST answers 416 (PGRST103) when the offset is past the last row.
  // That is an empty page, not a storage failure.
  if (count && response.status === 416) {
    await response.text().catch(() => '');
    return { rows: [], contentRange: response.headers.get('content-range') };
  }
  if (!response.ok) throw new SupabaseError(await httpErrorCode(response));
  const rows = await readJson(response);
  if (!Array.isArray(rows)) throw new SupabaseError('supabase_bad_response');
  return { rows, contentRange: response.headers.get('content-range') };
}

// "0-19/123" → 123; "*/0" → 0; "0-19/*" or a missing header → null.
export function parseContentRange(header) {
  const match = typeof header === 'string' ? header.match(/\/(\d+|\*)\s*$/) : null;
  return match && match[1] !== '*' ? Number(match[1]) : null;
}

function mapNewsRow(row) {
  const publishedAt = toIso(row.published_at);
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    canonicalUrl: row.canonical_url,
    category: row.category,
    source: row.source,
    sourceId: row.source_id,
    sourceType: row.source_type,
    officialSite: row.official_site,
    verified: row.verified === true,
    publishedAt,
    publishedPrecision: precisionFor(publishedAt, row.published_precision),
    firstSeenAt: toIso(row.first_seen_at),
    exam: row.exam ?? null,
    noticeType: row.notice_type ?? null,
    provenance: (Array.isArray(row.provenance) ? row.provenance : []).map((entry) => ({
      sourceId: entry.sourceId,
      sourceType: entry.sourceType,
      url: entry.url,
      firstSeenAt: toIso(entry.firstSeenAt),
    })),
  };
}

// cutoff: now minus STALE_SOURCE_MAX_HOURS. A failed source whose last success is older no longer
// has its items listed (readNewsFromSupabase filters on last_seen_at), so it is not "stale" either.
function mapStatusRow(row, cutoff) {
  const ok = row.ok === true;
  const lastSuccessAt = toIso(row.last_success_at);
  const listed = ok || (lastSuccessAt !== null && lastSuccessAt >= cutoff);
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    type: row.type,
    ok,
    stale: row.stale === true && listed,
    error: ok ? null : (row.error ?? 'not_attempted'),
    itemCount: listed ? Number(row.item_count) || 0 : 0,
    lastAttemptAt: toIso(row.last_attempt_at),
    lastSuccessAt,
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
  };
}

function staleCutoff(now, staleMaxHours) {
  const hours = Number.isFinite(staleMaxHours) && staleMaxHours > 0 ? staleMaxHours : DEFAULT_STALE_MAX_HOURS;
  const current = typeof now === 'function' ? now() : now;
  const nowMs = current instanceof Date ? current.getTime() : Number.isFinite(current) ? current : Date.now();
  return new Date(nowMs - hours * HOUR_MS).toISOString();
}

function newsFilters({ category, sourceType, cutoff }) {
  const filters = [['last_seen_at', `gte.${cutoff}`]];
  if (category) filters.push(['category', `eq.${category}`]);
  if (sourceType) filters.push(['source_type', `eq.${sourceType}`]);
  return filters;
}

// Count-only request with the same filters, for when the page response carries no total.
async function countNews(env, filters, options) {
  const params = new URLSearchParams([['select', 'id'], ['limit', '1'], ['offset', '0'], ...filters]);
  const { contentRange } = await getRows(env, 'api_news_items', params, { ...options, count: true });
  const total = parseContentRange(contentRange);
  if (total === null) throw new SupabaseError('supabase_bad_response');
  return total;
}

function mapLagRow(row) {
  const windowDays = Number(row.window_days) || 30;
  const sampleSize = Number(row.sample_size) || 0;
  if (row.precision === 'datetime' && sampleSize > 0) {
    return { precision: 'datetime', sampleSize, p50Minutes: Number(row.p50_minutes), p95Minutes: Number(row.p95_minutes), windowDays };
  }
  if (row.precision === 'date' && sampleSize > 0) {
    return { precision: 'date', sampleSize, p50Days: Number(row.p50_days), p95Days: Number(row.p95_days), windowDays };
  }
  return { precision: null, sampleSize: 0, windowDays };
}

function freshness(statusRows) {
  const latest = (field) => statusRows.map((row) => toIso(row[field])).filter(Boolean).sort().at(-1) ?? null;
  return { ingestedAt: latest('last_completed_at'), lastSuccessfulIngestAt: latest('last_success_at') };
}

async function getStatusRows(env, options) {
  const params = new URLSearchParams({ select: STATUS_COLUMNS, order: 'type.desc,name.asc' });
  return (await getRows(env, 'api_source_status', params, options)).rows;
}

// staleMaxHours is STALE_SOURCE_MAX_HOURS: a notice is listed until that many hours after the last
// successful run of any source that reported it, as a failed source's items are in live mode.
// now is a function returning a Date (like the Worker's clock), a Date, or epoch milliseconds.
export async function readNewsFromSupabase(env, { category = null, sourceType = null, limit = 20, offset = 0 } = {}, {
  fetchImpl = (...args) => fetch(...args), timeoutMs = 5000, staleMaxHours = DEFAULT_STALE_MAX_HOURS, now = () => new Date(),
} = {}) {
  if (!supabaseReadConfigured(env)) throw new SupabaseError('supabase_not_configured');
  if ((category && !CATEGORIES.has(category)) || (sourceType && !SOURCE_TYPES.has(sourceType))
    || !Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(offset) || offset < 0) {
    throw new SupabaseError('invalid_query');
  }
  const cutoff = staleCutoff(now, staleMaxHours);
  const filters = newsFilters({ category, sourceType, cutoff });
  const params = new URLSearchParams([
    ['select', NEWS_COLUMNS], ['order', NEWS_ORDER], ['limit', String(limit)], ['offset', String(offset)], ...filters,
  ]);
  const options = { fetchImpl, timeoutMs };
  const [news, statusRows] = await Promise.all([
    getRows(env, 'api_news_items', params, { ...options, count: true }),
    getStatusRows(env, options),
  ]);
  const total = parseContentRange(news.contentRange) ?? await countNews(env, filters, options);
  return {
    items: news.rows.map(mapNewsRow),
    total,
    sourceStatus: statusRows.map((row) => mapStatusRow(row, cutoff)),
    ...freshness(statusRows),
  };
}

export async function readSourcesFromSupabase(env, {
  fetchImpl = (...args) => fetch(...args), timeoutMs = 5000, staleMaxHours = DEFAULT_STALE_MAX_HOURS, now = () => new Date(),
} = {}) {
  if (!supabaseReadConfigured(env)) throw new SupabaseError('supabase_not_configured');
  const options = { fetchImpl, timeoutMs };
  const cutoff = staleCutoff(now, staleMaxHours);
  const [statusRows, lag] = await Promise.all([
    getStatusRows(env, options),
    getRows(env, 'api_source_lag', new URLSearchParams({ select: LAG_COLUMNS }), options),
  ]);
  return {
    status: Object.fromEntries(statusRows.map((row) => [row.id, mapStatusRow(row, cutoff)])),
    lag: Object.fromEntries(lag.rows.map((row) => [row.source_id, mapLagRow(row)])),
    ...freshness(statusRows),
  };
}
