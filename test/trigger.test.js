import test from 'node:test';
import assert from 'node:assert/strict';
import { createIngestTrigger, triggerWriteEnv } from '../src/ingest/trigger.js';
import { latestRunStartedAt, lastAttemptsBySource } from '../src/ingest/supabase.js';

const TOKEN = 'tok_0123456789abcdef0123456789abcdef';
const NOW = Date.parse('2026-12-13T08:00:00Z');
const ENV = {
  INGEST_TOKEN: TOKEN,
  SUPABASE_URL: 'https://ref.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'eyJservice.role.key',
};
const SNAPSHOT = { version: 2, sources: {}, items: [] };

const SOURCES = [{ id: 'a', pollMinutes: 5 }, { id: 'b', pollMinutes: 15 }];

function setup({ last = null, attempts = undefined, lastThrows = false, write = { ok: true, summary: { items_rejected: 0 } }, hold = null } = {}) {
  const calls = { runs: 0, writes: [], latest: 0, logs: [], ran: [] };
  const handle = createIngestTrigger({
    sources: SOURCES,
    now: () => NOW,
    log: (entry) => calls.logs.push(entry),
    runIngestion: async ({ sources, log }) => {
      calls.runs += 1;
      calls.ran.push(sources.map((source) => source.id));
      log({ event: 'ingest_source', id: 'a', ok: false, error: 'http_403' });
      if (hold) await hold;
      return SNAPSHOT;
    },
    writeSnapshot: async (env, snapshot, opts) => {
      calls.writes.push({ env, snapshot, opts });
      return write;
    },
    lastAttempts: async () => {
      calls.latest += 1;
      if (lastThrows) throw new Error('down');
      return attempts ?? (last ? { a: last, b: last } : {});
    },
  });
  return { handle, calls };
}

const post = (path = '/ingest', token = TOKEN) => new Request(`https://ref.supabase.co/functions/v1${path}`, {
  method: 'POST',
  headers: token === null ? {} : { 'x-ingest-token': token },
});

test('only POST is accepted', async () => {
  const { handle, calls } = setup();
  const response = await handle(new Request('https://x/ingest'), ENV);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST');
  assert.equal(calls.runs, 0);
});

test('a missing or short INGEST_TOKEN disables the trigger', async () => {
  for (const env of [{ ...ENV, INGEST_TOKEN: undefined }, { ...ENV, INGEST_TOKEN: 'short' }]) {
    const { handle, calls } = setup();
    const response = await handle(post('/ingest', 'short'), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'trigger_not_configured' });
    assert.equal(calls.runs + calls.latest, 0);
  }
});

test('a wrong or missing token is refused before anything runs', async () => {
  for (const token of [null, '', TOKEN.slice(0, -1), `${TOKEN.slice(0, -1)}X`]) {
    const { handle, calls } = setup();
    const response = await handle(post('/ingest', token), ENV);
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.ok(!body.includes(TOKEN.slice(4, 20)));
    assert.equal(calls.runs + calls.latest, 0);
  }
});

test('missing Supabase write config is reported without running', async () => {
  const { handle, calls } = setup();
  const response = await handle(post(), { INGEST_TOKEN: TOKEN, SUPABASE_URL: 'http://ref.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'supabase_not_configured' });
  assert.equal(calls.runs, 0);
});

test('a run within the minimum interval of the last stored run is refused with Retry-After', async () => {
  const { handle, calls } = setup({ last: new Date(NOW - 2 * 60_000).toISOString() });
  const response = await handle(post(), ENV);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '120');
  assert.equal(calls.runs, 0);

  // A shorter interval lets the call through; source a (5 min, last run 6 min ago) is due.
  const custom = setup({ attempts: { a: new Date(NOW - 6 * 60_000).toISOString(), b: new Date(NOW - 2 * 60_000).toISOString() } });
  assert.equal((await custom.handle(post(), { ...ENV, INGEST_MIN_INTERVAL_MINUTES: '1' }, { waitUntil: () => {} })).status, 202);
});

test('accepts at once and ingests in the background through waitUntil', async () => {
  const { handle, calls } = setup({ last: new Date(NOW - 10 * 60_000).toISOString() });
  const pending = [];
  const response = await handle(post(), ENV, { waitUntil: (promise) => pending.push(promise) });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true });
  assert.equal(pending.length, 1);
  const summary = await pending[0];
  assert.equal(calls.runs, 1);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.writes[0].snapshot, SNAPSHOT);
  assert.deepEqual(calls.writes[0].env, { SUPABASE_URL: ENV.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: ENV.SUPABASE_SERVICE_ROLE_KEY });
  assert.equal(calls.writes[0].opts.timeoutMs, 30_000);
  assert.deepEqual(summary, {
    event: 'ingest_trigger', startedAt: '2026-12-13T08:00:00.000Z', region: null, sourcesRun: ['a'], written: true, error: null, sourcesFailed: ['a: http_403'], itemsRejected: 0,
  });
  assert.deepEqual(calls.logs, [summary]);
  assert.ok(!JSON.stringify(calls.logs).includes('eyJ'), 'no key in the log');
});

test('?wait=1 returns the summary; a failed write is a 502', async () => {
  const ok = setup();
  const response = await ok.handle(post('/ingest?wait=1'), ENV, { waitUntil: () => assert.fail('not used with wait=1') });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).written, true);

  const failed = setup({ write: { ok: false, error: 'supabase_http_401' } });
  const bad = await failed.handle(post('/ingest?wait=1'), ENV);
  assert.equal(bad.status, 502);
  assert.equal((await bad.json()).error, 'supabase_http_401');
});

test('an unknown last-run time does not block the run', async () => {
  const { handle, calls } = setup({ lastThrows: true });
  assert.equal((await handle(post('/ingest?wait=1'), ENV)).status, 200);
  assert.equal(calls.runs, 1);
});

test('a second trigger while a run is in progress gets 409', async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const { handle, calls } = setup({ hold });
  const pending = [];
  assert.equal((await handle(post(), ENV, { waitUntil: (p) => pending.push(p) })).status, 202);
  assert.equal((await handle(post(), ENV, { waitUntil: (p) => pending.push(p) })).status, 409);
  release();
  await pending[0];
  assert.equal(calls.runs, 1);
  assert.equal((await handle(post('/ingest?wait=1'), ENV)).status, 200, 'free again after the run');
});

test('INGEST_SERVICE_KEY replaces the injected service key', () => {
  assert.equal(triggerWriteEnv({ ...ENV, INGEST_SERVICE_KEY: 'sb_secret_abc' }).SUPABASE_SERVICE_ROLE_KEY, 'sb_secret_abc');
  assert.equal(triggerWriteEnv(ENV).SUPABASE_SERVICE_ROLE_KEY, ENV.SUPABASE_SERVICE_ROLE_KEY);
});

test('latestRunStartedAt reads the newest run with the service key', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(JSON.stringify(seen.length === 1 ? [{ started_at: '2026-12-13T07:50:00+00:00' }] : []), { status: 200 });
  };
  const env = { SUPABASE_URL: 'https://ref.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_xyz' };
  assert.equal(await latestRunStartedAt(env, { fetchImpl }), '2026-12-13T07:50:00+00:00');
  assert.equal(await latestRunStartedAt(env, { fetchImpl }), null);
  assert.equal(seen[0].url, 'https://ref.supabase.co/rest/v1/ingestion_runs?select=started_at&order=started_at.desc&limit=1');
  assert.equal(seen[0].headers.apikey, 'sb_secret_xyz');
  assert.equal(seen[0].headers.authorization, undefined, 'sb_secret_ keys are not JWTs');

  const failing = async () => new Response('{"code":"42501"}', { status: 403 });
  await assert.rejects(latestRunStartedAt(env, { fetchImpl: failing }), { code: 'supabase_http_403_42501' });
  await assert.rejects(latestRunStartedAt({ SUPABASE_URL: 'https://ref.supabase.co' }, { fetchImpl }), { code: 'supabase_not_configured' });
});

test('each call fetches only the sources whose pollMinutes have passed, with slack for scheduler jitter', async () => {
  const minutesAgo = (m) => new Date(NOW - m * 60_000).toISOString();
  const cases = [
    [{ a: minutesAgo(5), b: minutesAgo(5) }, ['a']],
    [{ a: minutesAgo(4.9), b: minutesAgo(14) }, ['a', 'b'], 'a few seconds early still counts as due'],
    [{ a: minutesAgo(5) }, ['a', 'b'], 'a source with no stored run is due'],
  ];
  for (const [attempts, expected, why] of cases) {
    const { handle, calls } = setup({ attempts });
    const response = await handle(post('/ingest?wait=1'), ENV);
    assert.equal(response.status, 200, why);
    assert.deepEqual(calls.ran, [expected], why);
    assert.deepEqual(calls.writes[0].opts.sources.map((source) => source.id), expected, 'the payload covers only the run sources');
    assert.deepEqual((await response.json()).sourcesRun, expected);
  }
});

test('nothing due answers 200 skipped without fetching', async () => {
  const handle = createIngestTrigger({
    sources: [{ id: 'slow', pollMinutes: 60 }],
    now: () => NOW,
    runIngestion: async () => assert.fail('must not run'),
    lastAttempts: async () => ({ slow: new Date(NOW - 10 * 60_000).toISOString() }),
  });
  const response = await handle(post(), ENV, { waitUntil: () => assert.fail('nothing to wait for') });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { skipped: true, reason: 'nothing_due' });
});

test('lastAttemptsBySource keeps the newest start per source', async () => {
  const rows = [
    { source_id: 'a', started_at: '2026-12-13T07:55:00Z' },
    { source_id: 'b', started_at: '2026-12-13T07:50:00Z' },
    { source_id: 'a', started_at: '2026-12-13T07:50:00Z' },
  ];
  let seenUrl;
  const fetchImpl = async (url) => { seenUrl = url; return new Response(JSON.stringify(rows), { status: 200 }); };
  const env = { SUPABASE_URL: 'https://ref.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_xyz' };
  assert.deepEqual(await lastAttemptsBySource(env, { fetchImpl }), { a: '2026-12-13T07:55:00Z', b: '2026-12-13T07:50:00Z' });
  assert.equal(seenUrl, 'https://ref.supabase.co/rest/v1/ingestion_runs?select=source_id,started_at&order=started_at.desc&limit=200');
  await assert.rejects(lastAttemptsBySource(env, { fetchImpl: async () => new Response('{}', { status: 200 }) }), { code: 'supabase_bad_response' });
});

test('an authorised call outside ap-south-1 is forwarded once to ap-south-1 and its answer returned', async () => {
  const forwards = [];
  const handle = createIngestTrigger({
    sources: SOURCES,
    now: () => NOW,
    runIngestion: async () => assert.fail('must not run outside the preferred region'),
    lastAttempts: async () => assert.fail('must not read before forwarding'),
    fetchImpl: async (url, init) => {
      forwards.push({ url, init });
      return new Response('{"accepted":true}', { status: 202, headers: { 'content-type': 'application/json' } });
    },
  });
  const env = { ...ENV, SB_REGION: 'eu-central-1' };
  const response = await handle(post('/ingest?wait=1'), env);
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('x-ingest-forwarded-from'), 'eu-central-1');
  assert.deepEqual(await response.json(), { accepted: true });
  assert.equal(forwards.length, 1);
  assert.equal(forwards[0].url, `${ENV.SUPABASE_URL}/functions/v1/ingest?wait=1`);
  assert.equal(forwards[0].init.headers['x-region'], 'ap-south-1');
  assert.equal(forwards[0].init.headers['x-ingest-token'], ENV.INGEST_TOKEN);

  const unauthorised = await handle(new Request('https://fn.example/ingest', { method: 'POST', headers: { 'x-ingest-token': 'wrong' } }), env);
  assert.equal(unauthorised.status, 401);
  assert.equal(forwards.length, 1, 'a call without the token is never forwarded');
});

test('a forwarded call, or one already in ap-south-1, runs locally', async () => {
  for (const [region, headers] of [['ap-south-1', {}], ['eu-central-1', { 'x-ingest-forwarded-from': 'us-east-1' }]]) {
    const { handle, calls } = setup();
    const request = new Request('https://fn.example/ingest?wait=1', { method: 'POST', headers: { 'x-ingest-token': ENV.INGEST_TOKEN, ...headers } });
    const response = await handle(request, { ...ENV, SB_REGION: region });
    assert.equal(response.status, 200, region);
    assert.equal(calls.runs, 1);
    assert.equal((await response.json()).region, region);
  }
});
