# ExamPulse

[![CI](https://github.com/Arvind0099/exampulse/actions/workflows/ci.yml/badge.svg)](https://github.com/Arvind0099/exampulse/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

Indian exam notices (SSC, Railway Recruitment Boards, IBPS, SBI, NTA and more) collected from the
exam bodies' own notice pages and served as a JSON API, RSS, JSON Feed and a small dashboard.
Every item links back to where it came from and says whether that source is official.

**Live:** https://examfeed.arvind.eu.org · **API guide:** https://examfeed.arvind.eu.org/docs/

![ExamPulse dashboard](docs/images/dashboard.png)

| Updates list | API guide |
|---|---|
| ![Updates list](docs/images/updates.png) | ![API guide](docs/images/api-guide.png) |

```bash
curl "https://examfeed.arvind.eu.org/api/v1/news?category=banking&sourceType=official&limit=5"
```

## How it works

```mermaid
flowchart LR
  Cron["cron-job.org<br/>every 5 min"] -- "POST + token" --> Edge
  subgraph Supabase
    Edge["Edge Function<br/>ingest"] --> DB[("Postgres<br/>notices, source status")]
  end
  Edge -- "fetch pages that are due" --> Sites["Official notice pages<br/>and RSS feeds"]
  subgraph Cloudflare
    W["Worker<br/>read-only API"]
  end
  W -- "read key, row-level security" --> DB
  Client["Apps, feed readers,<br/>dashboard"] --> W
```

- **One adapter per site** in `src/adapters/`. Each turns a notice page into the same item shape
  and is tested against a saved copy of the real page in `test/fixtures/`. When a site changes
  its layout the adapter reports `layout_changed` instead of returning wrong data.
- **Merging.** A national notice that appears on several regional boards becomes one item that
  lists every board. Item ids are a hash of the canonical URL, so they are stable across runs.
- **Honest labels.** Nothing is marked verified. Official items are parsed automatically and not
  reviewed by a person; items from aggregators and news searches are labelled `discovery`.
- **Polite fetching.** Conditional requests, a per-host concurrency limit, and per-source poll
  intervals. Sites behind bot protection, CAPTCHAs or a disallowing robots.txt are left out
  rather than worked around; the reasons are written down in `docs/sources/`.
- **The same ingestion code runs in three places:** the Worker (local live mode), a Node script
  for manual runs, and the Supabase Edge Function. `npm run edge:sync` copies it for the function
  and a test fails when the copy is out of date.

### Hosting and CPU budget

One full ingestion needs about 150 ms of CPU when warm and about 350 ms when cold. The Workers Free
plan allows 10 ms per request, so the deployed Worker never ingests. It only reads Supabase, and a
scheduled Edge Function does the fetching and writing. A new notice on an official page reaches
the API within about 5 to 7 minutes: up to 5 minutes until the next poll, plus up to 60 s of read
cache and 60 s of HTTP cache.

### Security notes

- The Worker holds a read-only key and reads through row-level security. The service-role key is
  used only by the ingester and is never sent to clients.
- The ingest endpoint checks its own token, refuses overlapping runs and rate-limits itself.
- Query parameters are validated and invalid values return 400 with an error code.
- The API is public and read-only, so it allows any origin; there are no cookies or sessions.

## Sources

| Id | Category | Page scraped | Poll | Notes |
| --- | --- | --- | --- | --- |
| `ssc-wr` | ssc | SSC Western Region, `sscwr.net` latest news | 5 min | Date only ("Posted Date"). |
| `ssc-mpr` | ssc | SSC Madhya Pradesh Region, `sscmpr.gov.in` | 5 min | Date only. |
| `rrb-prayagraj`, `rrb-patna`, `rrb-mumbai`, `rrb-kolkata`, `rrb-chennai` | rrb | Each board's announcements on `rrb.indianrailways.gov.in` | 5 min | National notices repeat on every board's page and are merged into one item that lists every board. Each dated update of a notice is its own item. |
| `ibps-crp-updates` | banking | `ibps.in` CRP updates | 5 min | Date only. |
| `ibps-ongoing-recruitments` | banking | `ibps.in` home page, ongoing recruitments | 5 min | The date shown is the registration start, used only when it is not in the future. It is a proxy, not a publication date. |
| `sbi-careers` | banking | `sbi.bank.in` current openings | 5 min | The time comes from the advertisement file's upload timestamp. |
| `upsc-advertisements` | other | `upsc.gov.in` RSS feed | disabled | HTTP 403 to automated requests. Not bypassed; remove `disabled` if UPSC grants access. |
| `nta-notices` | other | `nta.ac.in` latest notices | 5 min | The time comes from the notice file name, read as IST. |
| `ctet-notices` | other | CTET (CBSE) home page `ctet.nic.in`: Public Notices, News & Events, latest-news ticker | 10 min | PDFs dated from the upload date in the file name; ticker links to post pages are undated. |
| `kvs-recruitment` | other | KVS `kvs.gov.in/en/interview-notice/` | 10 min | Dated from the "Published On" column. `kvs-notices` (the Updates page) exists but is disabled: about half of it is office circulars. |
| `bpsc-notices` | other | BPSC `bpsc.bihar.gov.in/whats-new/` | 10 min | PDFs dated from the `_BPSC-YYYYMMDD-` upload stamp. The list includes some pinned older notices. |
| `tnpsc-notices` | other | TNPSC press releases `tnpsc.gov.in/English/press_releases.aspx` | 10 min | Dated. File names are reused, so each item gets a `#pr-NNN-YYYY` fragment and key. Results do not get press releases. |
| `cuet-ug-notices` | other | CUET (UG) portal `cuet.nta.nic.in`, Public Notice tab | 10 min | Direct PDFs. Dates come from the upload date in the PDF file name. Latest notices are from the 2026 cycle; 2027 notices should appear here. |
| `sarkari-result-feed`, `freejobalert-feed`, `sarkariexam-feed`, `rojgarresult-feed`, `govtjobsalert-feed` | per item | Each site's public RSS feed | 10 min | Aggregators: unverified, type `discovery`, linking to the aggregator's post. They cover bodies this project cannot scrape (UPSC, state PSCs, defence, universities). Each item's category is guessed from its title. robots.txt allows each feed (checked December 2026). |
| `ssc-google-news`, `rrb-google-news`, `banking-google-news` | discovery | Google News search RSS | 15 min | Unverified. Many results are old or generic. Google News' robots.txt disallows automated access to `news.google.com`; set `DISCOVERY_FEEDS=off` to drop these feeds. |

Not covered: the national SSC site (`ssc.gov.in`) renders its notices from an internal keyed API, which this project does not use. Seven SSC regional sites were checked and could not be used (unreachable, a Cloudflare challenge, links that change on every request, or a robots.txt that disallows all). Sixteen more RRB boards use the same scraper and can be enabled in `src/adapters/rrb.js`. Evidence and per-site notes are in [docs/sources/inventory.md](docs/sources/inventory.md) and [docs/sources/ssc-rrb.md](docs/sources/ssc-rrb.md).

## Run locally

Requirements: Node.js 20 and Wrangler 4.x (`npm install -g wrangler`). The project has no npm dependencies.

```bash
npm run check   # syntax check and every test, fixtures only, no network
npm run dev     # http://localhost:8787
```

Open `http://localhost:8787/` for the dashboard. `npm run dev` overrides the config to run **live mode** locally (`DATA_BACKEND=live`, `LIVE_FALLBACK=true`): the Worker fetches the sources itself, which is fine locally because the CPU limit does not apply. The first request after start-up waits for every source (several seconds). No credentials are needed. `npm run dev:supabase` runs with the deployed settings and reads Supabase using the secrets in `.dev.vars`. `compatibility_date` in `wrangler.jsonc` is set to `2026-05-03`, the newest date the installed Wrangler runtime supports. Raise it only after upgrading Wrangler.

Other scripts:

| Command | What it does |
| --- | --- |
| `npm run check` | Syntax check plus every Node test: adapters, ingestion, Supabase client, Worker routes and the dashboard script. It uses fixtures only, with no network. The SQL tests in `test/supabase.test.js` are skipped unless `PGLITE_MODULE` points at a local PGlite build; see [docs/supabase.md](docs/supabase.md). |
| `npm run smoke` | Fetches every source live once and prints a status table. Exits 1 if any source fails, so it currently exits 1 because of UPSC. |
| `npm run edge:sync` | Copies the ingestion code into `supabase/functions/_shared/exam-news/` for the Edge Function. Run it after changing `src/sources.js`, `src/adapters/` or `src/ingest/`, before deploying the function. `npm run check` fails while the copy is out of date. |
| `npm run dry-run` | `wrangler deploy --dry-run`: bundles the Worker without uploading. |
| `node scripts/ingest.mjs --dry-run` | Runs one full ingestion in Node and prints what it would write to Supabase. Without `--dry-run`, it writes, and needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment. Add `--state .ingest-state.json` to keep the previous run's snapshot, so repeat runs send conditional requests. The state file is git-ignored and holds no keys. |
| `npm run deploy` | Real deployment. Run it only after the review steps in [docs/supabase.md](docs/supabase.md). |

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/news` | Notices as JSON: `{data, meta}`. |
| `GET /rss.xml` | The same notices as RSS 2.0. |
| `GET /feed.json` | The same notices as [JSON Feed 1.1](https://jsonfeed.org/version/1.1), for feed readers that prefer JSON. |
| `GET /api/v1/sources` | Every configured source with its status and measured delay. |
| `GET /health` | Liveness. `backend` is the backend reads actually use; `configuredBackend` is the `DATA_BACKEND` setting. They differ when Supabase reads are configured but incomplete. |
| `GET /` | Dashboard (static files in `public/`). |
| `GET /docs/` | Public API guide for outside developers (`public/docs/`). |
| `GET /openapi.yaml` | The OpenAPI 3.1 spec. `public/openapi.yaml` is a copy of `docs/openapi.yaml`; a test fails when they differ (copy it after editing the spec). |

`/api/v1/news`, `/rss.xml` and `/feed.json` accept:
- `category=ssc|rrb|banking|other`
- `sourceType=official|discovery`
- `limit=1..100` (default 20)
- `offset=0..1000` (default 0)

Invalid values return 400 with an error code. For example, `/api/v1/news?category=banking&sourceType=official&limit=10`.

Each item also has two hints derived from its title and link, so treat them as guesses: `kind` (`recruitment`, `admit-card`, `result`, `answer-key`, `exam-date`, `syllabus` or `notice`) and `linkType` (`pdf` when the link is a PDF file, else `page`). The dashboard filters on both; JSON Feed lists PDFs as attachments.

`meta` reports:
- `total`, `limit`, `offset`, `categories`
- `sourceStatus`: one entry per source, with `ok`, `stale`, `error`, `itemCount`, `lastAttemptAt`, `lastSuccessAt` and `durationMs`
- `provisional: true`
- `ingestedAt`, `lastSuccessfulIngestAt`, `servedAt`
- `stale`: the newest successful ingest is older than `staleAfterSeconds` (twice the cache TTL)
- `partial`: at least one source is failing
- `staleSourceCount`
- `backend`: `live` or `supabase`

Responses carry a weak `ETag` and honour `If-None-Match` with a 304. Every response, errors included, allows any origin (`access-control-allow-origin: *`); the API is public and read-only.

A 503 (with `Retry-After: 60`) means there is no usable data:
- `upstream_unavailable`: every source failed and no earlier snapshot exists;
- `storage_unavailable`: `DATA_BACKEND=supabase` with `LIVE_FALLBACK=false`, and the Supabase read failed or its configuration is incomplete.

Freshness:
- **Live mode:** after the TTL, the previous snapshot is served while a refresh runs in the background. Only the first request with no snapshot at all waits for the sources: up to about 24 s if a site hangs, since requests are limited to 5 at once and 2 per host.
- **Supabase mode:** each Worker instance caches a read for up to `min(60, CACHE_TTL_SECONDS)` seconds, and a cache miss waits for the database.

The full contract is in [docs/openapi.yaml](docs/openapi.yaml). Item ids are the first 32 hex characters of SHA-256 of `canonicalUrl`. For sites whose links do not identify a single notice (the RRB boards), `canonicalUrl` is an identity URL of the form `<site>/#notice=<key>`; use `url` for links.

## Configuration

Plain variables are set in `wrangler.jsonc`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CACHE_TTL_SECONDS` | `600` | Snapshot lifetime, 60 to 3600. After it expires, the previous snapshot is served while a refresh runs. |
| `DATA_BACKEND` | `supabase` | `supabase`: the Worker reads stored notices from Supabase. `live`: the Worker fetches sources itself (local development, or Workers Paid only). The code default when unset is `live`. |
| `LIVE_FALLBACK` | `false` | In `supabase` mode, fall back to live fetching when Supabase is unavailable. With `false`, the API returns 503 instead. **Set `false` on the Workers Free plan**: a live fallback runs a full ingestion inside the request, far above the 10 ms CPU limit. |
| `STALE_SOURCE_MAX_HOURS` | `72` | How long a failing source's last good items stay listed (marked stale). In Supabase mode, a notice stays listed until this long after its last successful sighting by any active source. |
| `DISCOVERY_FEEDS` | `on` | `off` drops the three Google News discovery feeds. |
| `PUBLIC_ORIGIN` | unset | Optional. The Worker's public origin. When set, every hostname that reaches the Worker (for example `*.workers.dev` and a custom domain) shares one live snapshot and one Supabase read cache, and the cron names its own cache entry from it. When unset, each hostname keeps its own snapshot. |

The values above are the shipped `wrangler.jsonc` settings. `wrangler.jsonc` also defines a `staging` environment: Supabase reads with live fallback, and no cron. It is used only with `--env staging`, as described in docs/supabase.md.

Secrets are set with `wrangler secret put <NAME>`, or for local use in `.dev.vars` (git-ignored; see `.dev.vars.example`):

| Secret | Used for |
| --- | --- |
| `SUPABASE_URL` | Supabase project URL (`https://...`). |
| `SUPABASE_READ_KEY` | Publishable or anon key. Reads only, through row-level security. |
| `SUPABASE_SERVICE_ROLE_KEY` | Secret or service-role key. Used only by the cron writer or `scripts/ingest.mjs`, never sent to clients. |

There is no Cron Trigger in the shipped config (Free plan). The Worker's scheduled handler is still in the code for Workers Paid: with a cron and `SUPABASE_SERVICE_ROLE_KEY` set, it writes the sources due by `pollMinutes`.

## Scheduled ingestion (Free plan)

cron-job.org calls a Supabase Edge Function (`supabase/functions/ingest`). The function runs the same ingestion code as `scripts/ingest.mjs`, about 0.2 to 0.7 s of CPU against the Edge Functions limit of 2 s, and writes to the database. The Worker never ingests.

Every call also keeps the free Supabase project awake: free projects pause after 7 days without activity, and each call reads and writes the database.

Setup steps (each one changes your Supabase project, so do them after the review in docs/supabase.md):

1. **Apply the migrations.** In the Supabase dashboard, open the SQL editor and run `supabase/migrations/001_schema.sql`, `002_ingest_function.sql` and `003_api_views_rls.sql`, in that order.
2. **Deploy the function.** Run `npm run edge:sync` first; it refreshes the function's copy of the code. Then, from this folder:
   ```bash
   npx supabase login
   ```
   ```bash
   npx supabase functions deploy ingest --no-verify-jwt --project-ref <project-ref>
   ```
   JWT verification is off because the function checks its own token instead.
3. **Set the trigger token.** Generate a random token and store it as a function secret:
   ```bash
   $token = -join ((1..48) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) }); npx supabase secrets set INGEST_TOKEN=$token --project-ref <project-ref>; $token
   ```
   Supabase injects `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` automatically. If your project has the legacy JWT keys turned off, also set `INGEST_SERVICE_KEY` to an `sb_secret_` key. Optional secrets: `DISCOVERY_FEEDS=off`, and `INGEST_MIN_INTERVAL_MINUTES` (default 4).
4. **Create the cron-job.org job.**
   - URL: `https://<project-ref>.supabase.co/functions/v1/ingest`
   - Method: `POST`
   - Schedule: every 5 minutes. Each call fetches only the sources whose `pollMinutes` have passed (official pages every 5 minutes, discovery feeds every 15), so a faster schedule does not fetch slower sources more often.
   - Header `x-ingest-token`: the token from step 3
   - Header `x-region: ap-south-1`, so the function runs in Mumbai, close to the exam sites
   - Turn on failure notifications.

   The function answers `202` at once and ingests in the background. Other answers:
   - `401`: wrong token
   - `200 {"skipped":true}`: no source was due
   - `429`: called within 4 minutes of the last run
   - `409`: a run is already in progress
   - `503`: not configured
5. **Check a run by hand.** Add `?wait=1` to the URL to wait for the result (about 2 to 25 s). The response lists `sourcesRun`, `sourcesFailed` and `itemsRejected`. Function logs are in the Supabase dashboard under Edge Functions → ingest → Logs.
6. **Optional independent keep-alive.** A second cron-job.org job, daily, `GET https://<project-ref>.supabase.co/rest/v1/api_source_status?select=id&limit=1` with the header `apikey: <publishable key>`. This keeps the project awake even if the function breaks.

For a one-off manual run, `node scripts/ingest.mjs` still works from any machine, with `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment.

## Important limits

- **Not complete or authoritative.** Coverage is limited to the sources above. Regional SSC coverage is two regions; RRB coverage is five boards.
- **Scrapers break when sites change layout.** A changed page is reported as `layout_changed` in `sourceStatus` instead of returning wrong data.
- **Delay figures are measured, not promised.** `/api/v1/sources` reports `firstSeenAt − publishedAt` per source (p50/p95 over 30 days). The figures exclude notices that were already listed when monitoring began, or that were published before it began. Many sources give only a date, so their delay is in days. In live mode the figures live in an evictable edge cache and are indicative only. Display can add up to one cache TTL.
- **Durable history needs Supabase.** In live mode, data lives only in per-data-centre edge caches and isolate memory. On `*.workers.dev` the Cache API does nothing, so each isolate keeps its own copy.
- **Dates:** a date without a time is stored as 00:00 IST on that date (`publishedPrecision: "date"`). SBI times are upload times; IBPS "ongoing recruitment" dates are registration start dates.

See [docs/supabase.md](docs/supabase.md) for the storage runbook and [docs/sources/](docs/sources/) for the per-site notes.

## License

Copyright © 2026 Prashant Singh.

Released under the [GNU Affero General Public License v3.0](LICENSE). You can read, run and modify
the code. If you run a modified version as a service for other people, you must publish your changes
under the same licence.
