# Supabase runbook (manual, reviewed steps)

Nothing in this repository creates Supabase resources. Each step below is run by a person. Every step that creates or changes a resource (a Supabase project, its schema, a Worker, a Worker secret or variable, a deployment) starts with a **Review** gate: the person reads what will change and approves it before running the command. An agent may prepare a step and check its results, but does not pass a review gate for the owner. The Worker keeps working without Supabase: `DATA_BACKEND=live` (the default) serves the snapshot it keeps in isolate memory and the Cache API.

Keys are never committed. They go in Wrangler secrets, in a git-ignored `.dev.vars` for local use, or in the environment of the one shell session that needs them. They never go in `wrangler.jsonc` `vars`, `supabase/config.toml`, scripts, issues or chat.

## Choose the write path (review: hosting plan)

One full ingestion needs about 150 ms of CPU when warm and 350 ms when cold (README, "Hosting and CPU budget"). The Workers Free plan allows 10 ms per invocation.

| Plan | Who writes to Supabase | Worker secrets | Worker variables (`wrangler.jsonc`) |
| --- | --- | --- | --- |
| Workers Free (**chosen 2026-12-13**) | The `ingest` Edge Function, called every 5 minutes (sources due by `pollMinutes`), or `scripts/ingest.mjs` by hand. This project ships a Supabase Edge Function (`supabase/functions/ingest`) that cron-job.org calls; see README "Scheduled ingestion". The Worker only reads. | `SUPABASE_URL`, `SUPABASE_READ_KEY`. **Never set `SUPABASE_SERVICE_ROLE_KEY` on a Free-plan Worker**: it turns on cron ingestion, which exceeds the CPU limit. | `DATA_BACKEND=supabase` and **`LIVE_FALLBACK=false`**. With fallback on, any failed Supabase read (a 5xx, a timeout, a paused free project) runs a full live ingestion inside the request, far above the 10 ms CPU limit, and the request fails with error 1102 instead of returning 503 `storage_unavailable`. |
| Workers Paid | The Worker's cron (`*/5 * * * *`, sources due by `pollMinutes`), or the script. | Add `SUPABASE_SERVICE_ROLE_KEY` only for cron writes. | `DATA_BACKEND=supabase`. `LIVE_FALLBACK` may stay `true`. |

Choosing Workers Paid is a billing decision for the owner. Each variable change is a reviewed edit of `wrangler.jsonc` followed by a deployment (step 7).

## What gets stored

| Object | Purpose |
| --- | --- |
| `sources` | Registry metadata from `src/sources.js`, upserted on every ingest. People control `active`, `verified` and `terms_reviewed`; ingest never overwrites them. |
| `news_items` | One row per notice. `id` = first 32 hex chars of SHA-256(`canonical_url`), the same id the API returns. `status` is `active`, `merged` (folded into `duplicate_of`) or `retracted` (set by a person). |
| `item_sources` | Provenance: one row per source item that reported a notice, keyed by `(source_id, source_item_id)`, where `source_item_id` is that source item's own id. It holds the source's own URL, title, date and first/last seen times. `is_baseline` marks items already listed when observation of the source began; they are left out of delay statistics. |
| `ingestion_runs` | One row per source per attempt: timing, HTTP status, short error code, item counts, and `items_rejected`. Unique on `(source_id, started_at)`. |
| `ingest_snapshot(jsonb)` | The only write path. Only `service_role` may execute it. It runs in one transaction and can be replayed safely. It accepts payload version 2 only, so the Worker or script and the SQL must come from the same revision. |
| `api_news_items`, `api_source_status`, `api_source_lag` | Read views used by the Worker (`security_invoker`, so RLS applies to the caller). |

All rows are labelled `verified = false`.

## How stored data behaves

- **Duplicates.** The Worker folds a discovery result into an official notice when both come from the same run. In the database the discovery report then moves to the official notice, and the discovery notice becomes `merged`. Folds are sticky. A later payload may carry the discovery result on its own, for example because only the discovery feed was due, or because the official page dropped the notice. In that case the report stays with the official notice and keeps it listed. Two articles from one feed can fold into the same notice, and both stay in its provenance. A notice is split again only when a person retracts the official notice or sets its source inactive, or when another official item claims the report. A report folded in by title never supplies the notice's date, labels or first-seen time.
- **Freshness.** The Worker reads `api_news_items` with `last_seen_at >= now − STALE_SOURCE_MAX_HOURS` (72 hours by default). `last_seen_at` is the latest sighting by a source that was active when the sighting was ingested, so a notice stays listed until that long after the last successful run of any such source that reported it. A source that keeps failing therefore loses its notices after 72 hours, as in live mode. In `sourceStatus`, `stale` is true only while the source's last success is inside that window, and `itemCount` is 0 after it. One difference from live mode: a notice that a healthy source has just delisted stays listed for up to 72 hours, while live mode drops it at once. The Worker must pass its `STALE_SOURCE_MAX_HOURS` to `readNewsFromSupabase`/`readSourcesFromSupabase`; otherwise 72 is used.
- **Delay figures.** An item counts as baseline, and is left out of delay figures, in two cases. Either it was listed in its source's first successful run, or it appeared later but the source item's own date is before that run (an earlier IST calendar day for date-only items). The second case covers an older notice entering an adapter's item cap. Each source item is measured against its own date; undated items give no sample. The rule matches `publishedBeforeBaseline` in `src/ingest/lag.js`.
- **Undated observations.** An observation whose source item has no date of its own is baseline only when it was listed in its source's first successful run. The SQL never borrows the notice's `published_at` (for example the date an official source gave the same URL), and neither does the live pipeline, so the two backends agree: such an observation gets a `firstSeenAt` in provenance and gives no delay sample. A test in `test/supabase.test.js` pins this.
- **`active = false`** is set by a person on a `sources` row. It takes effect without a deployment:
  - The notices whose primary source it is are hidden at once.
  - The source is dropped from every other notice's provenance. Its sightings ingested while it is inactive keep no notice listed (see "Freshness"). Sightings ingested before it was turned off still count until they are `STALE_SOURCE_MAX_HOURS` old. Recomputing this at read time would make every API count scan all notices.
  - Reports by other sources that were folded into its notices are hidden with them only until the next ingest that carries them. From then on, each one that has its own source item (a different canonical URL, such as a Google News article folded into an official notice) is stored and listed as its own notice, and a discovery result arriving alone is never folded into a notice whose source is inactive. A report of exactly the same canonical URL stays with the notice and stays hidden.
  - Ingestion, `api_source_status` and `api_source_lag` continue for that source. Turning it back on lists its notices again at once. The exception is a notice not sighted by an active source within `STALE_SOURCE_MAX_HOURS`, which returns at the source's next successful run. The next run that carries both a notice and its split reports folds them back in.
  - To stop fetching a source, remove it from `src/sources.js` (a reviewed code change and deployment), or set `DISCOVERY_FEEDS=off` for the discovery feeds.
- **Bad items.** An item that fails a database check is skipped and the rest of the payload is still written. The RPC summary reports `items_rejected` and the SQLSTATE and constraint of up to 20 of them, and `ingestion_runs.items_rejected` counts them per source. Text is cleaned before sending: U+0000 is removed and unpaired surrogates become U+FFFD, because either would make Postgres reject the whole payload.
- **Paging.** Results are ordered by `published_at`, `first_seen_at`, `title`, then `id`, so pages neither repeat nor skip items. An `offset` past the end returns an empty page with the real `total`. (PostgREST answers that request with HTTP 416, and the Worker treats it as an empty page.)

## 1. Create projects (review: plan, region, billing)

1. Decide the plan before creating anything. The free plan pauses inactive projects. A paid plan is a billing decision for the owner, not for an agent.
2. Pick a region close to the Worker's users, for example `ap-south-1` (Mumbai) for Indian exam users.
3. Create a **staging** project first in the Supabase dashboard, and later a production project. Note each project URL `https://<ref>.supabase.co`.

## 2. Review the SQL (required)

Read all three files in `supabase/migrations/` before applying them:

- `001_schema.sql`: tables, check constraints, indexes, `updated_at` triggers.
- `002_ingest_function.sql`: `ingest_snapshot` and the rules above. Check the revoke/grant lines at the end.
- `003_api_views_rls.sql`: RLS, grants and views. Public roles get SELECT only; there are no write policies.

Points to confirm:

- The `news_items_id_is_url_hash` constraint must match `itemId()` in `src/ingest/normalize.js` (UTF-8 SHA-256, first 16 bytes as hex). If that function changes, every new item is rejected (and counted in `items_rejected`). Change both together.
- Retention: nothing deletes old rows. `ingestion_runs` grows by about one row per source every 5 to 30 minutes, which is about 105k rows a year for a 5-minute source. Decide on a retention job before enabling writes; see "Open decisions".
- `ingestion_runs.error_code` is readable by `anon`. Only short codes such as `timeout` or `http_503` are written there; never put response bodies or URLs with tokens in it.

The migrations and these rules are covered by tests in `test/supabase.test.js`. The tests run the SQL in PGlite 0.6.3 (PostgreSQL 19 compiled to WebAssembly), with stand-in `anon`, `authenticated` and `service_role` roles. PGlite is not a project dependency. To run those tests, install `@electric-sql/pglite` outside the project, then point `PGLITE_MODULE` at it:

```powershell
$env:PGLITE_MODULE = 'C:\path\to\node_modules\@electric-sql\pglite\dist\index.js'; node --test test/supabase.test.js
```

Without it, the SQL tests are skipped. This is not a Supabase project, and Supabase runs an older Postgres major version. Apply to the staging project first.

## 3. Apply the migrations (review: target project)

Confirm which project you are about to change: staging first. Then use either option.

- **SQL editor (recommended).** Paste `001`, then `002`, then `003`, and run each one once.
- **Supabase CLI.** Not run while writing this runbook. The repository has no `supabase/config.toml`, so run `supabase init` once. It writes `supabase/config.toml`, which holds no keys; review it before committing. Then run `supabase link --project-ref <ref>`. `supabase db push --dry-run` lists the migration files that would be applied. `supabase db push` applies them after asking you to confirm that list. It prints file names, not a diff, so the SQL review is step 2.

Afterwards, check:

```sql
select relname, relrowsecurity from pg_class where relname in ('sources','news_items','item_sources','ingestion_runs');
select has_function_privilege('anon', 'public.ingest_snapshot(jsonb)', 'execute');  -- expect false
select has_table_privilege('anon', 'public.news_items', 'insert');                -- expect false
```

## 4. A staging Worker (review: Wrangler configuration)

`wrangler.jsonc` defines an `env.staging` environment. Wrangler deploys it, with `--env staging` only, as a separate Worker named `exam-news-feed-staging`. Nothing exists until the owner deploys it. Review the block before the first deployment:

- `vars`: every top-level variable is repeated, because an environment does not inherit `vars`. The differences are `DATA_BACKEND=supabase` and `LIVE_FALLBACK=true`; the other values match the top level. When a top-level variable changes, change it here too.
- `"triggers": { "crons": [] }`: an environment inherits `triggers`, so the empty list turns the cron off. Staging never writes through its cron; `scripts/ingest.mjs` writes to the staging project (step 5).
- `LIVE_FALLBACK=true` lets step 6 check the fallback. On Workers Free, a fallback request runs a full live ingestion, far above the 10 ms CPU limit: a single check may get through as an occasional overrun or fail with error 1102. Do not leave staging reading with a broken key. Production on Workers Free uses `LIVE_FALLBACK=false` (step 7).

Deploying staging (`npx wrangler deploy --env staging`) is the owner's step, after reviewing `npm run dry-run` and the test results.

## 5. Staging keys and the first write (review: key type and target)

Find the keys under the staging project's API settings. Prefer the new keys:

| Secret | New key (preferred) | Legacy equivalent | Used for |
| --- | --- | --- | --- |
| `SUPABASE_READ_KEY` | `sb_publishable_...` | `anon` JWT | API reads through the views |
| `SUPABASE_SERVICE_ROLE_KEY` | `sb_secret_...` | `service_role` JWT | Writes through `ingest_snapshot` only |

The Worker always sends the key in the `apikey` header. It also sends `Authorization: Bearer` only for legacy keys, the ones starting with `eyJ`, because the new keys are not JWTs.

Every command here names the staging environment. `wrangler secret put` changes the named Worker at once: it deploys a new version carrying the secret, and if that Worker does not exist yet it offers to create it (answer no unless creating it was approved).

```powershell
npx wrangler secret put SUPABASE_URL --env staging
```

```powershell
npx wrangler secret put SUPABASE_READ_KEY --env staging
```

First write, with the script (any plan). Run a dry run first; it fetches and parses but writes nothing:

```powershell
node scripts/ingest.mjs --dry-run
```

Review its summary, then write to the staging project. The key is read into this shell session only, so it stays out of the command history:

```powershell
$env:SUPABASE_URL = 'https://<staging-ref>.supabase.co'
$env:SUPABASE_SERVICE_ROLE_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'Service key')).Password
node scripts/ingest.mjs
Remove-Item Env:SUPABASE_SERVICE_ROLE_KEY
```

Staging normally stays script-written. Cron writes on staging are possible on Workers Paid only. They need a reviewed change that gives `env.staging.triggers.crons` a schedule, plus `npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY --env staging`, and they start at the next cron tick.

Check what landed:

```sql
select source_id, started_at, success, error_code, items_found, items_new, items_rejected from public.ingestion_runs order by started_at desc limit 20;
select * from public.api_source_status;
```

`items_rejected` should be 0. Any other value means the Worker and the SQL disagree; the RPC summary names the constraint.

## 6. Staging read checks

With staging deployed by the owner (`DATA_BACKEND=supabase`, `LIVE_FALLBACK=true`):

1. `GET /health`: `backend` and `configuredBackend` are both `supabase`. If `backend` is `live`, the read configuration is incomplete (see 6.7).
2. `GET /api/v1/news?limit=5`: `meta.backend` is `supabase`; items have `provenance`; `meta.lastSuccessfulIngestAt` is recent.
3. `GET /api/v1/news?category=rrb&sourceType=official` returns the filtered results, with `meta.total` from the database count.
4. `GET /api/v1/news?offset=1000` returns 200 with `data: []`, the real `meta.total` and `meta.backend: "supabase"`.
5. `GET /api/v1/sources`: each source has a status and a lag block. Lag stays `precision: null` until non-baseline items arrive.
6. `GET /rss.xml` is still valid RSS with the same item links.
7. The fallback check, on staging only. Each `wrangler secret` command below deploys a new staging version, so it needs the same approval as step 5. Watch the logs with `npx wrangler tail --env staging`. Each Worker instance caches a Supabase read for up to `min(60, CACHE_TTL_SECONDS)` seconds (60 s with the shipped settings), and on a custom domain the Cache API holds it for as long, so allow about a minute before judging a result.
   - **Missing key or URL.** `npx wrangler secret delete SUPABASE_READ_KEY --env staging`, or a `SUPABASE_URL` that is not `https://`. `/health` reports `backend: "live"` with `configuredBackend: "supabase"`. The API answers from live data (`meta.backend: "live"`), and every news, RSS or sources request logs the event `supabase_read_not_configured`, which carries no values.
   - **Wrong key.** `npx wrangler secret put SUPABASE_READ_KEY --env staging` with a wrong non-empty value. `/health` still reports `backend: "supabase"`, because the configuration is complete. The API answers from live data, and the log shows `supabase_read_failed` with error `supabase_http_401`, possibly followed by a PostgREST code (for example `supabase_http_401_pgrst301`).
   - Neither the responses nor the log lines contain the key or the URL.
   - With `LIVE_FALLBACK=false` (production on Workers Free), the same failures return 503 `{"error":"storage_unavailable"}` with `Retry-After: 60` instead of live data.
   - Restore the key (and the URL, if you changed it) with `npx wrangler secret put ... --env staging`, then repeat check 1.

## 7. Production (review: owner approval)

Only after the staging checks pass, and with the owner's explicit approval for each item:

1. Apply the reviewed migrations to the production project (step 3).
2. Set `SUPABASE_URL` and `SUPABASE_READ_KEY` on the production Worker: the same commands without `--env`, which target `exam-news-feed`.
3. Writes: either schedule `scripts/ingest.mjs` against production (deploy the `ingest` Edge Function to the production project and point a cron-job.org job at it; README "Scheduled ingestion"), or, on Workers Paid only, set `SUPABASE_SERVICE_ROLE_KEY` on the production Worker. Setting that secret deploys a new version, and the production cron starts writing at its next tick (within 5 minutes).
4. The top-level `vars` of `wrangler.jsonc` already ship `DATA_BACKEND=supabase` and `LIVE_FALLBACK=false`, with no cron (the Free-plan decision of 2026-12-13). Confirm that nothing changed them, then deploy; deploying is the owner's step. A deploy before steps 1 to 3 is safe, but every API request returns 503 `storage_unavailable`. Afterwards `/health` reports `backend: "supabase"` and `configuredBackend: "supabase"`.

## Rollback

- On Workers Paid: set `DATA_BACKEND=live` and deploy. Reads stop using Supabase.
- On Workers Free, live mode exceeds the CPU limit (README, "Hosting and CPU budget"), so do not switch back to it there. While Supabase is unavailable the API returns 503 `storage_unavailable` (`LIVE_FALLBACK=false`). Fix the Supabase side, or move to Workers Paid first.
- To stop cron writes, delete the secret with `npx wrangler secret delete SUPABASE_SERVICE_ROLE_KEY` (add `--env staging` for staging). Stop the scheduler that runs `scripts/ingest.mjs`.
- To hide one source's notices at once, set `active = false` on its `sources` row. Other sources' reports folded into those notices are listed on their own from the next ingest (see "How stored data behaves").
- The data stays in Supabase. No down-migration is provided. Dropping tables is a separate, deliberate decision.

## Open decisions (owner)

- **Retention**: suggested starting point is to keep `ingestion_runs` for 90 days, keep `news_items`/`item_sources` indefinitely, and purge `merged` items after 180 days. This needs a scheduled job (pg_cron) or a manual cleanup. Not implemented. The baseline rule reads a source's earliest stored successful run, so deleting old runs only moves the baseline later, which leaves more items out of delay figures.
- **Key type**: new `sb_publishable_`/`sb_secret_` keys (preferred; they can be rotated individually) or legacy JWT keys.
- **Plan and region**: Supabase free-plan pausing versus a paid plan; Workers Free with an external ingestion schedule versus Workers Paid; region choice.
