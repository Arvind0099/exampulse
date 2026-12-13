-- Exam news Worker: core tables.
-- Not applied to any Supabase project. Review before applying; see docs/supabase.md.
-- Source metadata is written by the ingest function from the Worker's registry (src/sources.js);
-- humans control terms_reviewed, verified, and active.
--
-- active = false:
-- - api_news_items hides the notices whose primary source it is, at once.
-- - The source is dropped from every notice's provenance. Its sightings ingested while it is
--   inactive keep no notice listed (they do not advance news_items.last_seen_at); sightings from
--   before still count until they are STALE_SOURCE_MAX_HOURS old.
-- - Other sources' reports folded into its notices are not hidden with them for long. From the next
--   ingest that carries them, each report with its own source item (a different canonical URL) is
--   stored as its own notice, and a discovery result is never redirected to its notices
--   (002_ingest_function.sql). A report of the same canonical URL stays with the notice.
-- - Ingestion, api_source_status and api_source_lag continue, so turning the source back on lists
--   its notices again at once (one not sighted by an active source within STALE_SOURCE_MAX_HOURS
--   returns at the source's next successful run). The Worker folds the split reports back on its
--   next run that carries both.

create table public.sources (
  id             text primary key check (id ~ '^[a-z0-9][a-z0-9-]*$'),
  name           text not null check (length(name) between 1 and 200),
  category       text not null check (category in ('ssc', 'rrb', 'banking', 'other')),
  type           text not null check (type in ('official', 'discovery')),
  format         text not null check (format in ('html', 'rss', 'json')),
  feed_url       text not null check (feed_url ~ '^https?://'),
  official_site  text not null check (official_site ~ '^https?://'),
  poll_minutes   integer not null default 15 check (poll_minutes between 1 and 1440),
  verified       boolean not null default false,
  terms_reviewed boolean not null default false,
  active         boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- One row per notice, keyed by the canonical URL of its primary source.
-- id = first 32 hex characters of SHA-256(canonical_url), the same value the API exposes as NewsItem.id.
create table public.news_items (
  id                  text primary key,
  canonical_url       text not null unique check (canonical_url ~ '^https?://'),
  url                 text not null check (url ~ '^https?://'),
  title               text not null check (length(title) between 1 and 2000),
  category            text not null check (category in ('ssc', 'rrb', 'banking', 'other')),
  primary_source_id   text not null references public.sources (id),
  published_at        timestamptz,
  published_precision text check (published_precision in ('datetime', 'date')),
  exam                text,
  notice_type         text,
  verified            boolean not null default false,
  first_seen_at       timestamptz not null,
  -- Latest sighting by a source that was active when it was ingested (the API's freshness filter).
  last_seen_at        timestamptz not null,
  status              text not null default 'active' check (status in ('active', 'merged', 'retracted')),
  duplicate_of        text references public.news_items (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint news_items_id_is_url_hash
    check (id = left(encode(sha256(convert_to(canonical_url, 'UTF8')), 'hex'), 32)),
  constraint news_items_precision_with_date check ((published_at is null) = (published_precision is null)),
  constraint news_items_seen_order check (last_seen_at >= first_seen_at),
  constraint news_items_duplicate_is_merged check (duplicate_of is null or (status = 'merged' and duplicate_of <> id))
);

create index news_items_category_published_idx on public.news_items (category, published_at desc nulls last);
create index news_items_published_idx on public.news_items (published_at desc nulls last, first_seen_at desc);
create index news_items_first_seen_idx on public.news_items (first_seen_at desc);
create index news_items_duplicate_of_idx on public.news_items (duplicate_of) where duplicate_of is not null;

-- Provenance: one row per source item (observation) that reported a notice, with that source's own
-- URL, title, and dates. source_item_id is the id of the source's own item (SHA-256 of its own
-- canonical URL), so a source can report one notice through several items (for example two news
-- articles folded into one official notice), and a (source_id, source_item_id) pair belongs to
-- exactly one notice.
create table public.item_sources (
  item_id             text not null references public.news_items (id) on delete cascade,
  source_id           text not null references public.sources (id),
  source_item_id      text not null check (source_item_id ~ '^[0-9a-f]{32}$'),
  url                 text not null check (url ~ '^https?://'),
  title               text not null check (length(title) between 1 and 2000),
  published_at        timestamptz,
  published_precision text check (published_precision in ('datetime', 'date')),
  first_seen_at       timestamptz not null,
  last_seen_at        timestamptz not null,
  -- true when the item was already listed when observation of the source began: it was listed in
  -- the source's first successful run, or it first appeared later but its own date is before that
  -- run (an earlier IST calendar day for date-only items), for example after an older notice moved
  -- into the adapter's item cap. Such items are excluded from delay statistics.
  is_baseline         boolean not null default false,
  raw                 jsonb not null default '{}'::jsonb,
  primary key (source_id, source_item_id),
  constraint item_sources_precision_with_date check ((published_at is null) = (published_precision is null)),
  constraint item_sources_seen_order check (last_seen_at >= first_seen_at)
);

create index item_sources_item_idx on public.item_sources (item_id);
-- The sticky-fold lookup in ingest_snapshot searches by source_item_id alone. It is the primary
-- key's second column, which only Postgres 18+ can seek on (skip scan).
create index item_sources_source_item_idx on public.item_sources (source_item_id);
create index item_sources_source_first_seen_idx on public.item_sources (source_id, first_seen_at desc);

-- One row per source per ingestion attempt. Errors are short codes only (timeout, http_503, ...).
-- The unique (source_id, started_at) constraint makes replaying a payload idempotent; its index
-- also serves "latest run per source" lookups (scanned backwards).
create table public.ingestion_runs (
  id            bigint generated always as identity primary key,
  source_id     text not null references public.sources (id),
  started_at    timestamptz not null,
  completed_at  timestamptz not null,
  success       boolean not null,
  not_modified  boolean not null default false,
  http_status   integer check (http_status between 100 and 599),
  duration_ms   integer check (duration_ms >= 0),
  error_code    text check (error_code ~ '^[a-z0-9_]{1,64}$'),
  items_found   integer not null default 0 check (items_found >= 0),
  items_new     integer not null default 0 check (items_new >= 0),
  items_updated integer not null default 0 check (items_updated >= 0),
  -- Items reported by this source that the database refused (a failed check, for example); the
  -- rest of the payload is still written. Should stay 0.
  items_rejected integer not null default 0 check (items_rejected >= 0),
  recorded_at   timestamptz not null default now(),
  constraint ingestion_runs_source_started_key unique (source_id, started_at),
  constraint ingestion_runs_completed_after_start check (completed_at >= started_at),
  constraint ingestion_runs_error_only_on_failure check (not success or error_code is null)
);

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger sources_touch_updated_at
  before update on public.sources
  for each row execute function public.touch_updated_at();

create trigger news_items_touch_updated_at
  before update on public.news_items
  for each row execute function public.touch_updated_at();
