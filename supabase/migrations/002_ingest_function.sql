-- Exam news Worker: idempotent ingest RPC, called with the service role key by the Worker's cron or
-- by scripts/ingest.mjs.
--
-- Payload (built by src/ingest/supabase.js buildIngestPayload):
-- {
--   "version": 2, "run_started_at": iso, "run_completed_at": iso,
--   "sources": [{id, name, category, type, format, feed_url, official_site, poll_minutes}],
--   "runs":    [{source_id, started_at, completed_at, success, not_modified, http_status,
--                duration_ms, error_code, items_found}],
--   "items":   [{id, canonical_url, url, title, category, primary_source_id, published_at,
--                published_precision, exam, notice_type,
--                observations: [{source_id, source_item_id, url, title, published_at,
--                                published_precision, fetched_at, raw}]}]
-- }
--
-- Runs in one transaction (a PostgREST RPC call). Replaying the same payload changes no row counts:
-- items and observations are upserts, and runs are keyed by (source_id, started_at).
--
-- Rules:
-- - An observation is one source's own item, keyed by (source_id, source_item_id). It is attached
--   to the notice the payload reports it under. If it was attached to another notice, it moves
--   there together with the other sources' reports of the same source item, and a notice left
--   with no observations becomes a merged duplicate of the new one.
-- - Folds are sticky. The Worker folds a discovery result into an official notice only when both
--   are in the same run, so a partial cron run (only the discovery feed due) or an official page
--   that no longer lists the notice sends the discovery result on its own. Such an item, whose
--   primary source is a discovery feed, is not stored as its own notice when its source item is
--   already attached to an active notice whose primary source is official and active, or when its
--   own row is merged into one: its observations go to that notice. Unfolding still happens when
--   that notice is retracted, when its source is set inactive, or when an official item claims the
--   observation.
-- - Inactive primary source (sources.active = false; see 001_schema.sql). Such a notice is hidden,
--   so the reports of other source items folded into it are split off first: each becomes an item
--   of its own (id = its source_item_id, from its own URL, title, date and labels) and is processed
--   like any other item. A report whose raw.canonicalUrl does not hash to its source_item_id stays
--   with the notice.
-- - Freshness: news_items.last_seen_at advances only with sightings by sources that are active when
--   the payload is ingested. It is stored rather than computed in the view so that the API's
--   last_seen_at filter and its exact count do not have to aggregate every notice's observations.
-- - Baseline: see item_sources.is_baseline in 001_schema.sql. Only the observation's own date
--   counts, never the notice's: an undated observation is baseline only in its source's first
--   successful run, as in the Worker's pipeline (src/ingest/pipeline.js).
-- - An item that fails a check (a data or constraint error) is skipped and counted in the summary
--   and in ingestion_runs.items_rejected; the rest of the payload is still written.

create or replace function public.ingest_snapshot(p_payload jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_source            jsonb;
  v_run               jsonb;
  v_item              jsonb;
  v_items             jsonb := '[]'::jsonb;
  v_kept              jsonb;
  v_obs               jsonb;
  v_src               text;
  v_src_item          text;
  v_item_id           text;
  v_target            text;
  v_redirect          boolean;
  v_existing          public.news_items%rowtype;
  v_existing_found    boolean;
  v_new_type          text;
  v_existing_type     text;
  v_promote           boolean;
  v_take_date         boolean;
  v_first             timestamptz;
  v_last              timestamptz;
  v_fetched           timestamptz;
  v_published         timestamptz;
  v_precision         text;
  v_obs_published     timestamptz;
  v_obs_precision     text;
  v_since             timestamptz;
  v_is_baseline       boolean;
  v_old_item          text;
  v_moved             boolean;
  v_inserted          boolean;
  v_run_id            bigint;
  -- source id -> start of its first successful run before this payload's run (json null: none,
  -- so this run is the source's baseline run).
  v_baseline_at       jsonb := '{}'::jsonb;
  v_counts            jsonb := '{}'::jsonb;
  v_saved_counts      jsonb;
  v_saved_new         integer;
  v_saved_merged      integer;
  v_items_new         integer := 0;
  v_items_merged      integer := 0;
  v_items_received    integer := 0;
  v_items_rejected    integer := 0;
  v_rejected          jsonb := '[]'::jsonb;
  v_err_state         text;
  v_err_constraint    text;
  v_summary_sources   jsonb := '[]'::jsonb;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'ingest_snapshot: payload must be a JSON object' using errcode = '22023';
  end if;
  if p_payload->'version' is distinct from '2'::jsonb then
    raise exception 'ingest_snapshot: unsupported payload version' using errcode = '22023';
  end if;

  -- 1. Source metadata from the Worker registry. Human-controlled columns are never overwritten.
  for v_source in select value from jsonb_array_elements(coalesce(p_payload->'sources', '[]'::jsonb)) loop
    insert into public.sources as s (id, name, category, type, format, feed_url, official_site, poll_minutes)
    values (
      v_source->>'id', v_source->>'name', v_source->>'category', v_source->>'type', v_source->>'format',
      v_source->>'feed_url', v_source->>'official_site', coalesce((v_source->>'poll_minutes')::integer, 15)
    )
    on conflict (id) do update set
      name = excluded.name,
      category = excluded.category,
      type = excluded.type,
      format = excluded.format,
      feed_url = excluded.feed_url,
      official_site = excluded.official_site,
      poll_minutes = excluded.poll_minutes
    where (s.name, s.category, s.type, s.format, s.feed_url, s.official_site, s.poll_minutes)
      is distinct from
      (excluded.name, excluded.category, excluded.type, excluded.format, excluded.feed_url, excluded.official_site, excluded.poll_minutes);
  end loop;

  -- 2. Baseline times, read before this payload's runs are recorded.
  for v_run in select value from jsonb_array_elements(coalesce(p_payload->'runs', '[]'::jsonb)) loop
    v_src := v_run->>'source_id';
    select min(r.started_at) into v_since
      from public.ingestion_runs r
      where r.source_id = v_src and r.success and r.started_at < (v_run->>'started_at')::timestamptz;
    v_baseline_at := v_baseline_at || jsonb_build_object(v_src, v_since);
    v_counts := v_counts || jsonb_build_object(v_src, jsonb_build_object('new', 0, 'updated', 0, 'rejected', 0));
  end loop;

  -- 3. Split reports off notices whose primary source is inactive (see the header).
  for v_item in select value from jsonb_array_elements(coalesce(p_payload->'items', '[]'::jsonb)) loop
    v_items_received := v_items_received + 1;
    if jsonb_typeof(v_item->'observations') = 'array'
      and exists (select 1 from public.sources s where s.id = v_item->>'primary_source_id' and not s.active) then
      v_kept := '[]'::jsonb;
      for v_obs in select value from jsonb_array_elements(v_item->'observations') loop
        if jsonb_typeof(v_obs) = 'object'
          and v_obs->>'source_item_id' is distinct from v_item->>'id'
          and left(encode(sha256(convert_to(v_obs->'raw'->>'canonicalUrl', 'UTF8')), 'hex'), 32) = v_obs->>'source_item_id' then
          v_items := v_items || jsonb_build_array(jsonb_build_object(
            'id', v_obs->'source_item_id',
            'canonical_url', v_obs->'raw'->'canonicalUrl',
            'url', v_obs->'url',
            'title', v_obs->'title',
            'category', v_item->'category',
            'primary_source_id', v_obs->'source_id',
            'published_at', v_obs->'published_at',
            'published_precision', v_obs->'published_precision',
            'exam', v_obs->'raw'->'exam',
            'notice_type', v_obs->'raw'->'noticeType',
            'observations', jsonb_build_array(v_obs)
          ));
        else
          v_kept := v_kept || jsonb_build_array(v_obs);
        end if;
      end loop;
      if jsonb_array_length(v_kept) > 0 then
        v_items := v_items || jsonb_build_array(jsonb_set(v_item, '{observations}', v_kept));
      end if;
    else
      v_items := v_items || jsonb_build_array(v_item);
    end if;
  end loop;

  -- 4. Items and their per-source observations. Each item runs in its own subtransaction.
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_item_id := v_item->>'id';
    v_saved_counts := v_counts;
    v_saved_new := v_items_new;
    v_saved_merged := v_items_merged;
    begin
      -- v_last is the latest sighting by an active source, null if none: only those advance
      -- news_items.last_seen_at, which the API's freshness filter reads.
      select min((o->>'fetched_at')::timestamptz), max((o->>'fetched_at')::timestamptz) filter (where s.active)
        into v_first, v_last
        from jsonb_array_elements(v_item->'observations') o
        left join public.sources s on s.id = o->>'source_id';
      if v_first is null then
        raise exception 'ingest_snapshot: item has no observations' using errcode = '22023';
      end if;

      v_published := (v_item->>'published_at')::timestamptz;
      v_precision := case when v_published is null then null else coalesce(v_item->>'published_precision', 'datetime') end;
      select type into v_new_type from public.sources where id = v_item->>'primary_source_id';

      select * into v_existing from public.news_items where id = v_item_id for update;
      v_existing_found := found;

      -- Sticky folds (see the header).
      v_target := null;
      if v_new_type = 'discovery' then
        select i.item_id into v_target
          from public.item_sources i
          join public.news_items t on t.id = i.item_id
          join public.sources ts on ts.id = t.primary_source_id
          where i.item_id <> v_item_id
            and t.status = 'active' and ts.type = 'official' and ts.active
            and i.source_item_id in (
              select o->>'source_item_id' from jsonb_array_elements(v_item->'observations') o
              union all select v_item_id
            )
          order by i.first_seen_at, i.item_id
          limit 1;
        if v_target is null and v_existing_found and v_existing.status = 'merged' then
          select t.id into v_target
            from public.news_items t
            join public.sources ts on ts.id = t.primary_source_id
            where t.id = v_existing.duplicate_of and t.status = 'active' and ts.type = 'official' and ts.active;
        end if;
      end if;
      v_redirect := v_target is not null;

      if v_redirect then
        -- As in the Worker's merge, a member folded in by title never supplies the notice's date,
        -- labels or first-seen time. Its report only keeps the notice listed.
        update public.news_items n set last_seen_at = v_last
          where n.id = v_target and v_last > n.last_seen_at;
      elsif not v_existing_found then
        insert into public.news_items (
          id, canonical_url, url, title, category, primary_source_id, published_at, published_precision,
          exam, notice_type, first_seen_at, last_seen_at
        ) values (
          v_item_id, v_item->>'canonical_url', v_item->>'url', v_item->>'title', v_item->>'category',
          v_item->>'primary_source_id', v_published, v_precision,
          nullif(v_item->>'exam', ''), nullif(v_item->>'notice_type', ''), v_first, coalesce(v_last, v_first)
        );
        v_items_new := v_items_new + 1;
      else
        select type into v_existing_type from public.sources where id = v_existing.primary_source_id;
        -- The primary source's own report wins; an official source replaces a discovery primary.
        v_promote := v_existing.primary_source_id = v_item->>'primary_source_id'
          or (v_existing_type = 'discovery' and v_new_type = 'official');
        -- Keep the known publication date unless the new one is strictly more precise.
        v_take_date := v_published is not null and (
          v_existing.published_at is null
          or (v_precision = 'datetime' and v_existing.published_precision = 'date')
        );

        update public.news_items n set
          url = case when v_promote then v_item->>'url' else n.url end,
          title = case when v_promote then v_item->>'title' else n.title end,
          category = case when v_promote then v_item->>'category' else n.category end,
          primary_source_id = case when v_promote then v_item->>'primary_source_id' else n.primary_source_id end,
          published_at = case when v_take_date then v_published else n.published_at end,
          published_precision = case when v_take_date then v_precision else n.published_precision end,
          exam = coalesce(n.exam, nullif(v_item->>'exam', '')),
          notice_type = coalesce(n.notice_type, nullif(v_item->>'notice_type', '')),
          last_seen_at = greatest(n.last_seen_at, v_last),
          first_seen_at = least(n.first_seen_at, v_first),
          status = case when n.status = 'retracted' then 'retracted' else 'active' end,
          duplicate_of = case when n.status = 'retracted' then n.duplicate_of else null end
        where n.id = v_item_id
          and (
            (case when v_promote then v_item->>'url' else n.url end) is distinct from n.url
            or (case when v_promote then v_item->>'title' else n.title end) is distinct from n.title
            or (case when v_promote then v_item->>'category' else n.category end) is distinct from n.category
            or (case when v_promote then v_item->>'primary_source_id' else n.primary_source_id end) is distinct from n.primary_source_id
            or v_take_date
            or (n.exam is null and nullif(v_item->>'exam', '') is not null)
            or (n.notice_type is null and nullif(v_item->>'notice_type', '') is not null)
            or v_last > n.last_seen_at
            or v_first < n.first_seen_at
            or (n.status = 'merged')
          );
      end if;
      if not v_redirect then
        v_target := v_item_id;
      end if;

      for v_obs in select value from jsonb_array_elements(v_item->'observations') loop
        v_src := v_obs->>'source_id';
        v_src_item := v_obs->>'source_item_id';
        v_fetched := (v_obs->>'fetched_at')::timestamptz;
        if not (v_baseline_at ? v_src) then
          select min(r.started_at) into v_since from public.ingestion_runs r where r.source_id = v_src and r.success;
          v_baseline_at := v_baseline_at || jsonb_build_object(v_src, v_since);
        end if;
        if not (v_counts ? v_src) then
          v_counts := v_counts || jsonb_build_object(v_src, jsonb_build_object('new', 0, 'updated', 0, 'rejected', 0));
        end if;

        -- A new observation is baseline when this is the source's first successful run, or when the
        -- source item's own date is before that run (an earlier IST calendar day for date-only
        -- items), as publishedBeforeBaseline in src/ingest/lag.js. Undated items are not.
        v_since := (v_baseline_at->>v_src)::timestamptz;
        v_obs_published := (v_obs->>'published_at')::timestamptz;
        v_obs_precision := case when v_obs_published is null then null else coalesce(v_obs->>'published_precision', 'datetime') end;
        v_is_baseline := v_since is null or coalesce(
          case
            when v_obs_precision = 'date' then
              ((v_obs_published at time zone 'UTC') + interval '5 hours 30 minutes')::date
                < ((v_since at time zone 'UTC') + interval '5 hours 30 minutes')::date
            else v_obs_published < v_since
          end, false);

        v_old_item := null;
        v_moved := false;
        select i.item_id into v_old_item
          from public.item_sources i
          where i.source_id = v_src and i.source_item_id = v_src_item
          for update;
        if v_old_item is not null and v_old_item <> v_target then
          -- It keeps its first-seen time and baseline flag.
          update public.item_sources set item_id = v_target
            where item_id = v_old_item and source_item_id = v_src_item;
          v_moved := true;
          if not exists (select 1 from public.item_sources where item_id = v_old_item) then
            update public.news_items
              set status = 'merged', duplicate_of = v_target
              where id = v_old_item and status <> 'retracted'
                and (status, duplicate_of) is distinct from ('merged', v_target);
            if found then
              v_items_merged := v_items_merged + 1;
            end if;
          end if;
        end if;

        insert into public.item_sources as i (
          item_id, source_id, source_item_id, url, title, published_at, published_precision,
          first_seen_at, last_seen_at, is_baseline, raw
        ) values (
          v_target, v_src, v_src_item, v_obs->>'url', v_obs->>'title', v_obs_published, v_obs_precision,
          v_fetched, v_fetched, v_is_baseline, coalesce(v_obs->'raw', '{}'::jsonb)
        )
        on conflict (source_id, source_item_id) do update set
          url = excluded.url,
          title = excluded.title,
          published_at = coalesce(excluded.published_at, i.published_at),
          published_precision = case when excluded.published_at is null then i.published_precision else excluded.published_precision end,
          first_seen_at = least(i.first_seen_at, excluded.first_seen_at),
          last_seen_at = greatest(i.last_seen_at, excluded.last_seen_at),
          raw = excluded.raw
        returning (xmax = 0) into v_inserted;

        if v_inserted and not v_moved then
          v_counts := jsonb_set(v_counts, array[v_src, 'new'], to_jsonb((v_counts->v_src->>'new')::integer + 1));
        else
          v_counts := jsonb_set(v_counts, array[v_src, 'updated'], to_jsonb((v_counts->v_src->>'updated')::integer + 1));
        end if;
      end loop;

      -- A redirected discovery item keeps no observations of its own.
      if v_redirect and v_existing_found and v_existing.status <> 'retracted' then
        update public.item_sources set item_id = v_target where item_id = v_item_id;
        update public.news_items
          set status = 'merged', duplicate_of = v_target
          where id = v_item_id and (status, duplicate_of) is distinct from ('merged', v_target);
        if found and v_existing.status = 'active' then
          v_items_merged := v_items_merged + 1;
        end if;
      end if;
    exception when data_exception or integrity_constraint_violation then
      -- Local variables are not rolled back with the subtransaction, so restore the counters.
      get stacked diagnostics v_err_state = returned_sqlstate, v_err_constraint = constraint_name;
      v_counts := v_saved_counts;
      v_items_new := v_saved_new;
      v_items_merged := v_saved_merged;
      v_items_rejected := v_items_rejected + 1;
      for v_src in
        select distinct o->>'source_id'
        from jsonb_array_elements(case when jsonb_typeof(v_item->'observations') = 'array' then v_item->'observations' else '[]'::jsonb end) o
        where jsonb_typeof(o) = 'object'
      loop
        if v_src is not null and v_counts ? v_src then
          v_counts := jsonb_set(v_counts, array[v_src, 'rejected'], to_jsonb((v_counts->v_src->>'rejected')::integer + 1));
        end if;
      end loop;
      if jsonb_array_length(v_rejected) < 20 then
        v_rejected := v_rejected || jsonb_build_array(jsonb_build_object(
          'id', left(coalesce(v_item_id, ''), 64),
          'sqlstate', v_err_state,
          'constraint', nullif(v_err_constraint, '')
        ));
      end if;
    end;
  end loop;

  -- 5. Runs. A replayed run (same source and start time) is left as first recorded.
  for v_run in select value from jsonb_array_elements(coalesce(p_payload->'runs', '[]'::jsonb)) loop
    v_src := v_run->>'source_id';
    v_run_id := null;
    insert into public.ingestion_runs (
      source_id, started_at, completed_at, success, not_modified, http_status, duration_ms, error_code,
      items_found, items_new, items_updated, items_rejected
    ) values (
      v_src,
      (v_run->>'started_at')::timestamptz,
      (v_run->>'completed_at')::timestamptz,
      (v_run->>'success')::boolean,
      coalesce((v_run->>'not_modified')::boolean, false),
      (v_run->>'http_status')::integer,
      (v_run->>'duration_ms')::integer,
      nullif(v_run->>'error_code', ''),
      coalesce((v_run->>'items_found')::integer, 0),
      coalesce((v_counts->v_src->>'new')::integer, 0),
      coalesce((v_counts->v_src->>'updated')::integer, 0),
      coalesce((v_counts->v_src->>'rejected')::integer, 0)
    )
    on conflict (source_id, started_at) do nothing
    returning id into v_run_id;

    v_summary_sources := v_summary_sources || jsonb_build_array(jsonb_build_object(
      'source_id', v_src,
      'run_id', coalesce(v_run_id, (
        select r.id from public.ingestion_runs r
        where r.source_id = v_src and r.started_at = (v_run->>'started_at')::timestamptz
      )),
      'recorded', v_run_id is not null,
      'baseline', (v_baseline_at->>v_src) is null,
      'items_new', coalesce((v_counts->v_src->>'new')::integer, 0),
      'items_updated', coalesce((v_counts->v_src->>'updated')::integer, 0),
      'items_rejected', coalesce((v_counts->v_src->>'rejected')::integer, 0)
    ));
  end loop;

  return jsonb_build_object(
    'items_received', v_items_received,
    'items_new', v_items_new,
    'items_merged', v_items_merged,
    'items_rejected', v_items_rejected,
    'rejected', v_rejected,
    'sources', v_summary_sources
  );
end;
$$;

revoke all on function public.ingest_snapshot(jsonb) from public, anon, authenticated;
grant execute on function public.ingest_snapshot(jsonb) to service_role;

revoke all on function public.touch_updated_at() from public, anon, authenticated;
