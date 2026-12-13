// Runs one ingestion of every registered source in Node and writes it to Supabase.
//
// Why: a full ingestion of every source costs roughly 150-350 ms of CPU (measured 2026-12-12; see
// README "Hosting and CPU budget"). The Workers Free plan allows 10 ms per request and per Cron
// Trigger, so on that plan ingestion has to run outside the Worker and the Worker only reads
// Supabase (DATA_BACKEND=supabase). The scheduled path is the Supabase Edge Function in
// supabase/functions/ingest (called by cron-job.org; README "Scheduled ingestion"); this script
// is for manual runs and dry runs from any machine. DISCOVERY_FEEDS=off in the environment skips
// the Google News discovery feeds, as in the Worker.
//
// Usage:
//   node scripts/ingest.mjs --dry-run      fetch and parse, print what would be written, write nothing
//   node scripts/ingest.mjs                write to Supabase; needs SUPABASE_URL and
//                                          SUPABASE_SERVICE_ROLE_KEY in the environment
//   --state <file>                         optional: keep the previous run's snapshot in <file> so
//                                          the next run sends conditional requests (ETag /
//                                          Last-Modified) and keeps a failing source's recent items.
//                                          Saved only after a successful write. Contains public
//                                          notice data only, no keys.
// Keys are read from the environment only. Never pass them as arguments or commit them.
import { readFile, writeFile } from 'node:fs/promises';
import { activeSources } from '../src/sources.js';
import { runIngestion, writeSnapshotToSupabase, supabaseWriteConfigured, hasUsableData } from '../src/ingest/index.js';
import { buildIngestPayload } from '../src/ingest/supabase.js';

const sources = activeSources(process.env);
const dryRun = process.argv.includes('--dry-run');
const stateFlag = process.argv.indexOf('--state');
const statePath = stateFlag > 0 ? process.argv[stateFlag + 1] : null;
if (stateFlag > 0 && (!statePath || statePath.startsWith('--'))) {
  console.error('--state needs a file path.');
  process.exit(2);
}

async function loadState() {
  if (!statePath) return null;
  try {
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    return state?.version === 2 && state.sources ? state : null;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Ignoring unreadable state file (${error.code ?? error.name}).`);
    return null;
  }
}
const env = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
};
if (!dryRun && !supabaseWriteConfigured(env)) {
  console.error('Set SUPABASE_URL (https) and SUPABASE_SERVICE_ROLE_KEY in the environment, or use --dry-run.');
  process.exit(2);
}

const failures = [];
const previous = await loadState();
const snapshot = await runIngestion({
  sources,
  previous,
  log: (entry) => {
    if (entry.event === 'ingest_source' && !entry.ok) failures.push(`${entry.id}: ${entry.error}`);
  },
});
const payload = buildIngestPayload(snapshot, { sources });
const summary = {
  startedAt: snapshot.startedAt,
  sourcesOk: payload.runs.filter((run) => run.success).length,
  sourcesFailed: failures,
  itemsToWrite: payload.items.length,
  observations: payload.items.reduce((sum, item) => sum + item.observations.length, 0),
  payloadKB: Math.round(JSON.stringify(payload).length / 1024),
};

if (dryRun) {
  console.log(JSON.stringify({ dryRun: true, ...summary }, null, 2));
  process.exit(0);
}
const result = await writeSnapshotToSupabase(env, snapshot, { sources, timeoutMs: 30000 });
if (result.ok && statePath && hasUsableData(snapshot)) await writeFile(statePath, JSON.stringify(snapshot));
// The database refuses individual rows that fail its checks and still commits the rest; report
// those as a failure so a scheduler notices, without printing their contents twice.
const rejected = Number(result.summary?.items_rejected ?? 0);
console.log(JSON.stringify({ ...summary, usedState: Boolean(previous), written: result.ok, itemsRejected: rejected, error: result.ok ? null : result.error, database: result.summary ?? null }, null, 2));
process.exit(result.ok && rejected === 0 ? 0 : 1);
