// HTTP trigger for scheduled ingestion.
//
// On the Workers Free plan the Worker cannot afford a full ingestion (README "Hosting and CPU
// budget"), so a Supabase Edge Function (supabase/functions/ingest) runs this handler and an
// external scheduler (cron-job.org) calls it:
//
//   POST https://<project-ref>.supabase.co/functions/v1/ingest
//   x-ingest-token: <INGEST_TOKEN>
//
// It answers 202 at once and ingests in the background, because cron-job.org gives up on slow
// requests. With ?wait=1 it waits and returns the run summary instead, for a manual check.
// Each call fetches only the sources whose pollMinutes have passed since their last stored run,
// so the scheduler can call every 5 minutes while slower sources are fetched less often. Runs
// closer together than INGEST_MIN_INTERVAL_MINUTES (default 4) are refused with 429, so a
// misconfigured or repeated schedule cannot hammer the exam bodies' sites.
import { runIngestion as defaultRunIngestion } from './pipeline.js';
import {
  writeSnapshotToSupabase as defaultWriteSnapshot,
  lastAttemptsBySource as defaultLastAttempts,
  supabaseWriteConfigured,
} from './supabase.js';

const MIN_TOKEN_LENGTH = 32;
const DEFAULT_MIN_INTERVAL_MINUTES = 4;
const WRITE_TIMEOUT_MS = 30_000;
// A scheduler calling every N minutes arrives a few seconds early or late; without this slack a
// source polled every N minutes would be skipped on every other call.
const DUE_SLACK_MS = 90_000;
// Several exam sites (the RRB boards, IBPS) time out or refuse connections from outside India, so
// a call that lands in another Supabase region is forwarded once to this one.
export const PREFERRED_REGION = 'ap-south-1';
const FORWARD_TIMEOUT_MS = 140_000;

function respond(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

// Takes time that depends only on the length, so the token cannot be found one character at a time.
function sameToken(given, expected) {
  if (typeof given !== 'string' || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// Supabase injects SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY into Edge Functions. Projects that
// turned off the legacy JWT keys set INGEST_SERVICE_KEY (an sb_secret_ key) instead, because
// secret names starting with SUPABASE_ are reserved.
export function triggerWriteEnv(env) {
  return { SUPABASE_URL: env?.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: env?.INGEST_SERVICE_KEY || env?.SUPABASE_SERVICE_ROLE_KEY };
}

function minIntervalMs(env) {
  const minutes = Number(env?.INGEST_MIN_INTERVAL_MINUTES);
  return (Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? minutes : DEFAULT_MIN_INTERVAL_MINUTES) * 60_000;
}

export function createIngestTrigger({
  sources,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  log = () => {},
  runIngestion = defaultRunIngestion,
  writeSnapshot = defaultWriteSnapshot,
  lastAttempts = defaultLastAttempts,
}) {
  let running = null;

  // Sources whose pollMinutes have passed since their last stored run (all of them when the
  // run history is unknown).
  function dueSources(attempts, nowMs) {
    if (!attempts) return sources;
    return sources.filter((source) => {
      const last = Date.parse(attempts[source.id] ?? '');
      return !Number.isFinite(last) || nowMs - last >= (source.pollMinutes ?? 5) * 60_000 - DUE_SLACK_MS;
    });
  }

  async function ingestOnce(writeEnv, due, region) {
    const startedAt = new Date(now()).toISOString();
    const sourcesFailed = [];
    const snapshot = await runIngestion({
      sources: due,
      fetchImpl,
      now,
      log: (entry) => {
        if (entry?.event === 'ingest_source' && !entry.ok) sourcesFailed.push(`${entry.id}: ${entry.error}`);
      },
    });
    const result = await writeSnapshot(writeEnv, snapshot, { sources: due, fetchImpl, timeoutMs: WRITE_TIMEOUT_MS });
    return {
      event: 'ingest_trigger',
      startedAt,
      region,
      sourcesRun: due.map((source) => source.id),
      written: result.ok,
      error: result.ok ? null : result.error,
      sourcesFailed,
      itemsRejected: Number(result.summary?.items_rejected ?? 0),
    };
  }

  // Forwards an authorised call that landed outside PREFERRED_REGION (env.SB_REGION is the region
  // Supabase ran this invocation in) to the same function with the x-region header, once. Returns
  // null to run here: already in the region, region unknown, already forwarded, or forward failed.
  async function forwardToRegion(request, env, token) {
    const region = typeof env?.SB_REGION === 'string' ? env.SB_REGION : '';
    if (!region || region === PREFERRED_REGION || request.headers.has('x-ingest-forwarded-from')) return null;
    const base = typeof env?.SUPABASE_URL === 'string' ? env.SUPABASE_URL.replace(/\/+$/, '') : '';
    if (!/^https:\/\//.test(base)) return null;
    try {
      const response = await fetchImpl(`${base}/functions/v1/ingest${new URL(request.url).search}`, {
        method: 'POST',
        headers: { 'x-ingest-token': token, 'x-region': PREFERRED_REGION, 'x-ingest-forwarded-from': region },
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      return new Response(await response.text(), {
        status: response.status,
        headers: {
          'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-ingest-forwarded-from': region,
          ...(response.headers.has('retry-after') ? { 'retry-after': response.headers.get('retry-after') } : {}),
        },
      });
    } catch (error) {
      log({ event: 'ingest_forward_failed', from: region, error: String(error?.name ?? error) });
      return null;
    }
  }

  return async function handle(request, env, { waitUntil } = {}) {
    if (request.method !== 'POST') return respond(405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const token = typeof env?.INGEST_TOKEN === 'string' ? env.INGEST_TOKEN.trim() : '';
    if (token.length < MIN_TOKEN_LENGTH) return respond(503, { error: 'trigger_not_configured' });
    if (!sameToken(request.headers.get('x-ingest-token') ?? '', token)) return respond(401, { error: 'unauthorized' });
    const forwarded = await forwardToRegion(request, env, token);
    if (forwarded) return forwarded;
    const writeEnv = triggerWriteEnv(env);
    if (!supabaseWriteConfigured(writeEnv)) return respond(503, { error: 'supabase_not_configured' });
    if (running) return respond(409, { error: 'already_running' });

    let attempts = null;
    try {
      attempts = await lastAttempts(writeEnv, { fetchImpl });
    } catch {
      // Unknown: run every source; the write reports the real Supabase problem.
    }
    const times = Object.values(attempts ?? {}).map((iso) => Date.parse(iso)).filter(Number.isFinite);
    const lastStartedAt = times.length ? new Date(Math.max(...times)).toISOString() : null;
    const waitMs = lastStartedAt ? minIntervalMs(env) - (now() - Date.parse(lastStartedAt)) : 0;
    if (waitMs > 0) {
      return respond(429, { error: 'too_soon', lastRunStartedAt: lastStartedAt }, { 'retry-after': String(Math.ceil(waitMs / 1000)) });
    }

    const due = dueSources(attempts, now());
    if (due.length === 0) return respond(200, { skipped: true, reason: 'nothing_due' });

    running = ingestOnce(writeEnv, due, typeof env?.SB_REGION === 'string' ? env.SB_REGION : null)
      .catch(() => ({ event: 'ingest_trigger', written: false, error: 'ingest_failed' }))
      .then((summary) => {
        log(summary);
        return summary;
      })
      .finally(() => {
        running = null;
      });

    if (new URL(request.url).searchParams.get('wait') === '1' || typeof waitUntil !== 'function') {
      const summary = await running;
      return respond(summary.written ? 200 : 502, summary);
    }
    waitUntil(running);
    return respond(202, { accepted: true });
  };
}
