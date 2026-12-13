-- Exam news Worker: row-level security, grants, and read views for the public API.
-- The Worker reads with SUPABASE_READ_KEY (publishable/anon key) and writes only through
-- ingest_snapshot with SUPABASE_SERVICE_ROLE_KEY (a Wrangler secret, never sent to browsers).

alter table public.sources        enable row level security;
alter table public.news_items     enable row level security;
alter table public.item_sources   enable row level security;
alter table public.ingestion_runs enable row level security;

-- Read-only public access. No column here is sensitive: run errors are short codes such as
-- "timeout" or "http_503". There are no write policies; the service role bypasses RLS.
create policy sources_public_read        on public.sources        for select to anon, authenticated using (true);
create policy news_items_public_read     on public.news_items     for select to anon, authenticated using (true);
create policy item_sources_public_read   on public.item_sources   for select to anon, authenticated using (true);
create policy ingestion_runs_public_read on public.ingestion_runs for select to anon, authenticated using (true);

-- Supabase grants every role all privileges on new public tables by default; narrow that.
revoke all on public.sources, public.news_items, public.item_sources, public.ingestion_runs from anon, authenticated;
grant select on public.sources, public.news_items, public.item_sources, public.ingestion_runs to anon, authenticated;
grant select, insert, update, delete on public.sources, public.news_items, public.item_sources, public.ingestion_runs to service_role;
grant usage, select on sequence public.ingestion_runs_id_seq to service_role;

-- API-shaped notices: active items that are not duplicates and whose primary source is active, with
-- provenance from every active source. first_seen_at matches NewsItem.firstSeenAt in the live
-- backend: it comes from the notice's own source items (source_item_id = id), not from reports
-- folded in by title, and is null when any of them was already listed when observation of its
-- source began (is_baseline). The Worker applies STALE_SOURCE_MAX_HOURS with a last_seen_at
-- filter: a notice is listed until that many hours after the last successful run of any source
-- that reported it while active (ingest_snapshot advances news_items.last_seen_at only for active
-- sources, so the filter needs no aggregate here).
create view public.api_news_items
with (security_invoker = true)
as
select
  n.id,
  n.title,
  n.url,
  n.canonical_url,
  n.category,
  s.name as source,
  n.primary_source_id as source_id,
  s.type as source_type,
  s.official_site,
  n.verified,
  n.published_at,
  n.published_precision,
  p.first_seen_at,
  n.exam,
  n.notice_type,
  coalesce(p.provenance, '[]'::jsonb) as provenance,
  n.last_seen_at
from public.news_items n
join public.sources s on s.id = n.primary_source_id
left join lateral (
  select
    case when bool_or(i.is_baseline) filter (where i.source_item_id = n.id) then null
      else min(i.first_seen_at) filter (where i.source_item_id = n.id) end as first_seen_at,
    jsonb_agg(
      jsonb_build_object(
        'sourceId', i.source_id,
        'sourceType', si.type,
        'url', i.url,
        'firstSeenAt', case when i.is_baseline then null else i.first_seen_at end
      )
      order by (i.source_id = n.primary_source_id) desc, (si.type = 'official') desc, i.first_seen_at, i.source_id, i.url
    ) as provenance
  from public.item_sources i
  join public.sources si on si.id = i.source_id
  where i.item_id = n.id and si.active
) p on true
where n.status = 'active' and n.duplicate_of is null and s.active;

-- Latest attempt and latest success per source, including inactive sources (their runs are still
-- recorded). "stale" means the latest attempt failed and an earlier success exists; the Worker
-- clears it once that success is older than STALE_SOURCE_MAX_HOURS, when the items stop being listed.
create view public.api_source_status
with (security_invoker = true)
as
select
  s.id,
  s.name,
  s.category,
  s.type,
  s.official_site,
  s.poll_minutes,
  s.active,
  coalesce(latest.success, false) as ok,
  coalesce(not latest.success and last_ok.completed_at is not null, false) as stale,
  case when latest.id is null then 'not_attempted' when latest.success then null else coalesce(latest.error_code, 'unknown') end as error,
  coalesce(last_ok.items_found, 0) as item_count,
  latest.started_at as last_attempt_at,
  latest.completed_at as last_completed_at,
  last_ok.completed_at as last_success_at,
  latest.duration_ms,
  latest.http_status,
  coalesce(latest.not_modified, false) as not_modified
from public.sources s
left join lateral (
  select r.id, r.success, r.error_code, r.started_at, r.completed_at, r.duration_ms, r.http_status, r.not_modified
  from public.ingestion_runs r
  where r.source_id = s.id
  order by r.started_at desc
  limit 1
) latest on true
left join lateral (
  select r.completed_at, r.items_found
  from public.ingestion_runs r
  where r.source_id = s.id and r.success
  order by r.started_at desc
  limit 1
) last_ok on true;

-- Publication-to-listing delay per source over the last 30 days: first_seen_at minus the date the
-- source item itself gives (undated items are left out, as in src/ingest/lag.js), one sample per
-- source item. Baseline items are excluded. Sources with timed publications report minutes;
-- date-only sources report whole days between IST calendar dates (IST is UTC+05:30, no daylight
-- saving). Percentiles are nearest-rank (percentile_disc).
create view public.api_source_lag
with (security_invoker = true)
as
with samples as (
  select i.source_id, i.published_precision as precision, i.published_at, i.first_seen_at
  from public.item_sources i
  where not i.is_baseline
    and i.first_seen_at >= now() - interval '30 days'
    and i.published_at is not null
),
minutes as (
  select
    source_id,
    count(*) as sample_size,
    percentile_disc(0.5) within group (order by greatest(0, extract(epoch from first_seen_at - published_at) / 60)) as p50,
    percentile_disc(0.95) within group (order by greatest(0, extract(epoch from first_seen_at - published_at) / 60)) as p95
  from samples
  where precision = 'datetime'
  group by source_id
),
days as (
  select
    source_id,
    count(*) as sample_size,
    percentile_disc(0.5) within group (order by greatest(0,
      ((first_seen_at at time zone 'UTC') + interval '5 hours 30 minutes')::date
      - ((published_at at time zone 'UTC') + interval '5 hours 30 minutes')::date)) as p50,
    percentile_disc(0.95) within group (order by greatest(0,
      ((first_seen_at at time zone 'UTC') + interval '5 hours 30 minutes')::date
      - ((published_at at time zone 'UTC') + interval '5 hours 30 minutes')::date)) as p95
  from samples
  where precision = 'date'
  group by source_id
)
select
  s.id as source_id,
  case when m.sample_size > 0 then 'datetime' when d.sample_size > 0 then 'date' end as precision,
  coalesce(m.sample_size, d.sample_size, 0) as sample_size,
  round(m.p50)::integer as p50_minutes,
  round(m.p95)::integer as p95_minutes,
  case when m.sample_size > 0 then null else d.p50 end as p50_days,
  case when m.sample_size > 0 then null else d.p95 end as p95_days,
  30 as window_days
from public.sources s
left join minutes m on m.source_id = s.id
left join days d on d.source_id = s.id;

grant select on public.api_news_items, public.api_source_status, public.api_source_lag to anon, authenticated, service_role;
