-- =============================================================================
-- HAVENLY Telegram Ops Hardening — Phase D (Round 2)
-- DB-authoritative conflict detection, busy EXCLUDE, ACL allowlist, typed dedupe
-- Idempotent re-apply. Does not delete order rows.
--
-- DEPLOYMENT ORDER:
--   0) Deploy booking writer without explicit status (lib/orders.ts) BEFORE ACL revoke
--   1) safe_ops_panel_migration.sql (Phase A)
--   2) safe_ops_phase_b_migration.sql (Phase B)
--   3) This file (authorized role for CREATE EXTENSION)
--   4) Deploy ops app calling D RPC signatures
-- ROLLBACK: supabase/safe_ops_phase_d_rollback.sql (schema A / data B)
--
-- REDEPLOY AFTER SCHEMA ROLLBACK:
--   Baseline marker remains while busy is dropped. Re-running this migration
--   FAIL-CLOSES (marker without busy). Do not invent a new baseline or delete
--   the archive. Use a separate coordinated redeploy procedure.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0) btree_gist preflight (before business txn mutations)
-- -----------------------------------------------------------------------------
create extension if not exists btree_gist with schema public;

do $$
begin
  if not exists (select 1 from pg_extension where extname = 'btree_gist') then
    raise exception 'btree_gist extension missing after CREATE EXTENSION';
  end if;
  -- EXCLUDE (uuid WITH =, tstzrange WITH &&) requires a GiST opclass for uuid.
  if not exists (
    select 1
    from pg_opclass oc
    join pg_am am on am.oid = oc.opcmethod
    join pg_type t on t.oid = oc.opcintype
    where am.amname = 'gist'
      and t.typname = 'uuid'
  ) then
    raise exception 'btree_gist UUID GiST opclass missing — abort before business DDL';
  end if;
  if not has_table_privilege(current_user, 'pg_catalog.pg_extension', 'select') then
    raise exception 'migration role cannot verify extensions';
  end if;
end;
$$;

begin;

set local lock_timeout = '5s';
set local search_path = public, pg_temp;

-- Drop pre-D overloads so PostgREST resolves a single signature.
drop function if exists public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text);
drop function if exists public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz);
drop function if exists public.projects1_ops_order_if_deduped(uuid, text);
-- Round-2 signature change: overlap no longer takes timezone
drop function if exists public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz, text);

-- Table locks before diagnose / reconcile / backfill (advisory alone is insufficient).
-- Order is stable across first-apply and reapply: core ops tables, then busy if present.
lock table public.projects1_orders in share row exclusive mode;
lock table public.projects1_order_assignments in share row exclusive mode;
lock table public.projects1_order_events in share row exclusive mode;
lock table public.projects1_staff in share row exclusive mode;
lock table public.projects1_ops_settings in share row exclusive mode;

-- Reapply path: lock existing busy before archive/invariant so concurrent writers
-- cannot race the full busy-range check. Same mode as the post-CREATE lock below.
do $busy_lock$
begin
  if to_regclass('public.projects1_ops_staff_busy') is not null then
    lock table public.projects1_ops_staff_busy in share row exclusive mode;
  end if;
end;
$busy_lock$;

-- -----------------------------------------------------------------------------
-- Archive + staging for data rollback
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_ops_phase_d_row_archive (
  id bigserial primary key,
  archived_at timestamptz not null default now(),
  migration_label text not null default 'phase_d_r2_baseline',
  source_table text not null,
  source_pk uuid,
  row_json jsonb not null
);

-- Immutable baseline: completed marker (including empty) — never use row counts alone.
do $$
declare
  v_reapply boolean;
  v_assign_n int;
  v_event_ids jsonb;
  v_order_states jsonb;
  v_order_ids uuid[];
  v_active_tz text;
begin
  v_reapply := exists (
    select 1
    from public.projects1_ops_phase_d_row_archive
    where migration_label = 'phase_d_r2_baseline'
      and source_table = '__baseline_complete__'
      and coalesce((row_json->>'complete')::boolean, false) is true
  );

  perform set_config('phase_d.is_reapply', case when v_reapply then '1' else '0' end, true);

  -- Product TZ gate (Algarve): refuse non-Lisbon active settings before any writes.
  -- Do not auto-rewrite payload timezone.
  select nullif(trim(s.payload->>'timezone'), '')
  into v_active_tz
  from public.projects1_ops_settings s
  where s.status = 'active'
  order by s.version desc
  limit 1;
  if v_active_tz is not null and v_active_tz is distinct from 'Europe/Lisbon' then
    raise exception
      'phase_d abort: active ops timezone must be Europe/Lisbon (got %), refuse auto-rewrite',
      v_active_tz;
  end if;

  if v_reapply then
    -- Keep baseline untouched. Corrupt assignment rows → fail-closed.
    if exists (
      select 1
      from public.projects1_ops_phase_d_row_archive
      where migration_label = 'phase_d_r2_baseline'
        and source_table = 'projects1_order_assignments'
        and (source_pk is null or row_json is null or row_json->>'id' is null)
    ) then
      raise exception 'phase_d archive baseline corrupt — refuse reapply';
    end if;

    -- Fail-closed: marker without busy means schema was rolled back. Do not
    -- recreate a half-deployed D, invent a new baseline, or touch archive.
    -- Redeploy after schema rollback needs a separate coordinated procedure.
    if to_regclass('public.projects1_ops_staff_busy') is null then
      raise exception
        'phase_d reapply abort: baseline marker present but projects1_ops_staff_busy missing — refuse after schema rollback';
    end if;

    -- Ordinary D→D: busy must exactly match authoritative schedule+duration.
    -- Missing, mismatched, or extra intervals → fail-closed (no auto-repair).
    if exists (
      select 1
      from public.projects1_order_assignments a
      join public.projects1_orders o on o.id = a.order_id
      where o.status in ('new', 'confirmed')
        and a.role in ('lead', 'specialist', 'assistant')
        and (
          a.scheduled_at is null
          or public.projects1_ops_order_duration_minutes(
               o.hours, o.massage_minutes, o.pricing_snapshot
             ) is null
          or not exists (
            select 1
            from public.projects1_ops_staff_busy b
            where b.order_id = a.order_id
              and b.staff_id = a.staff_id
              and b.during = public.projects1_ops_make_busy_range(
                a.scheduled_at,
                a.scheduled_at + make_interval(
                  mins => public.projects1_ops_order_duration_minutes(
                    o.hours, o.massage_minutes, o.pricing_snapshot
                  )
                )
              )
          )
        )
    ) then
      raise exception
        'phase_d reapply abort: incomplete or mismatched busy invariant for active assignees';
    end if;

    if exists (
      select 1
      from public.projects1_ops_staff_busy b
      where not exists (
        select 1
        from public.projects1_order_assignments a
        join public.projects1_orders o on o.id = a.order_id
        where a.order_id = b.order_id
          and a.staff_id = b.staff_id
          and o.status in ('new', 'confirmed')
          and a.role in ('lead', 'specialist', 'assistant')
          and a.scheduled_at is not null
          and public.projects1_ops_order_duration_minutes(
                o.hours, o.massage_minutes, o.pricing_snapshot
              ) is not null
          and b.during = public.projects1_ops_make_busy_range(
            a.scheduled_at,
            a.scheduled_at + make_interval(
              mins => public.projects1_ops_order_duration_minutes(
                o.hours, o.massage_minutes, o.pricing_snapshot
              )
            )
          )
      )
    ) then
      raise exception
        'phase_d reapply abort: extra or mismatched busy rows vs authoritative schedule';
    end if;

    raise notice 'phase_d reapply: skipping archive seed and historical backfill';
    return;
  end if;

  -- First apply only: snapshot current assignments (may be zero rows).
  insert into public.projects1_ops_phase_d_row_archive (
    migration_label, source_table, source_pk, row_json
  )
  select
    'phase_d_r2_baseline',
    'projects1_order_assignments',
    a.id,
    to_jsonb(a)
  from public.projects1_order_assignments a;

  select coalesce(array_agg(distinct (row_json->>'order_id')::uuid), array[]::uuid[])
  into v_order_ids
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments'
    and row_json ? 'order_id';

  select count(*) into v_assign_n
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments';

  -- Freeze event identity set (UUIDs), not created_at — survives long-txn now().
  select coalesce(jsonb_agg(e.id::text order by e.id::text), '[]'::jsonb)
  into v_event_ids
  from public.projects1_order_events e
  where cardinality(v_order_ids) > 0
    and e.order_id = any (v_order_ids);

  select coalesce(
    jsonb_object_agg(
      o.id::text,
      jsonb_build_object(
        'status', o.status,
        'assigned_staff_id', o.assigned_staff_id
      )
    ),
    '{}'::jsonb
  )
  into v_order_states
  from public.projects1_orders o
  where cardinality(v_order_ids) > 0
    and o.id = any (v_order_ids);

  insert into public.projects1_ops_phase_d_row_archive (
    migration_label, source_table, source_pk, row_json
  ) values (
    'phase_d_r2_baseline',
    '__baseline_complete__',
    null,
    jsonb_build_object(
      'complete', true,
      'captured_at', clock_timestamp(),
      'assignment_count', v_assign_n,
      'order_ids', to_jsonb(v_order_ids),
      'event_ids', coalesce(v_event_ids, '[]'::jsonb),
      'order_states', coalesce(v_order_states, '{}'::jsonb)
    )
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- Historical reconcile: first apply only (never on reapply)
-- -----------------------------------------------------------------------------
do $$
declare
  r record;
  v_match int;
  v_leads int;
begin
  if current_setting('phase_d.is_reapply', true) = '1' then
    return;
  end if;

  for r in
    select o.id as order_id, o.assigned_staff_id, o.status
    from public.projects1_orders o
    where exists (
      select 1 from public.projects1_order_assignments a
      where a.order_id = o.id and a.role = 'lead'
      group by a.order_id having count(*) > 1
    )
  loop
    select count(*) into v_leads
    from public.projects1_order_assignments a
    where a.order_id = r.order_id and a.role = 'lead';

    if r.assigned_staff_id is null then
      raise exception 'phase_d reconcile abort: order % has % leads but assigned_staff_id is null',
        r.order_id, v_leads;
    end if;

    select count(*) into v_match
    from public.projects1_order_assignments a
    where a.order_id = r.order_id
      and a.role = 'lead'
      and a.staff_id = r.assigned_staff_id;

    if v_match is distinct from 1 then
      raise exception 'phase_d reconcile abort: order % ambiguous lead vs assigned_staff_id % (matches=%)',
        r.order_id, r.assigned_staff_id, v_match;
    end if;

    delete from public.projects1_order_assignments a
    where a.order_id = r.order_id
      and a.role = 'lead'
      and a.staff_id is distinct from r.assigned_staff_id;
  end loop;
end;
$$;

create unique index if not exists projects1_order_assignments_one_lead_uidx
  on public.projects1_order_assignments (order_id)
  where role = 'lead';

-- -----------------------------------------------------------------------------
-- Busy table (finite half-open ranges + EXCLUDE)
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_ops_staff_busy (
  order_id uuid not null references public.projects1_orders (id) on delete cascade,
  staff_id uuid not null references public.projects1_staff (id),
  during tstzrange not null,
  constraint projects1_ops_staff_busy_pkey primary key (order_id, staff_id),
  constraint projects1_ops_staff_busy_during_finite check (
    not isempty(during)
    and not lower_inf(during)
    and not upper_inf(during)
    and isfinite(lower(during))
    and isfinite(upper(during))
    and lower_inc(during)
    and not upper_inc(during)
  ),
  constraint projects1_ops_staff_busy_no_overlap
    exclude using gist (
      staff_id with =,
      during with &&
    )
);

lock table public.projects1_ops_staff_busy in share row exclusive mode;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
create or replace function public.projects1_ops_require_read_committed()
returns void
language plpgsql
stable
set search_path = public, pg_temp
as $$
begin
  if current_setting('transaction_isolation', true) is distinct from 'read committed' then
    raise exception 'unsupported transaction isolation: % (require read committed)',
      current_setting('transaction_isolation', true);
  end if;
end;
$$;

create or replace function public.projects1_ops_uuid_lock_keys(p_id uuid, out k1 integer, out k2 integer)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_hex text;
begin
  if p_id is null then
    k1 := 0; k2 := 0; return;
  end if;
  v_hex := replace(p_id::text, '-', '');
  k1 := (('x' || substr(v_hex, 1, 8))::bit(32)::int);
  k2 := (('x' || substr(v_hex, 9, 8))::bit(32)::int);
end;
$$;

create or replace function public.projects1_ops_lock_staff_ids(p_staff_ids uuid[])
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  if p_staff_ids is null then
    return;
  end if;
  for r in
    select distinct on (k.k1, k.k2) k.k1, k.k2
    from unnest(p_staff_ids) as t(x)
    cross join lateral public.projects1_ops_uuid_lock_keys(t.x) as k
    where t.x is not null
    order by k.k1, k.k2
  loop
    perform pg_advisory_xact_lock(r.k1, r.k2);
  end loop;
end;
$$;

create or replace function public.projects1_ops_order_duration_minutes(
  p_hours numeric,
  p_massage_minutes integer,
  p_pricing_snapshot jsonb
)
returns integer
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_snap_minutes numeric;
  v_visit_minutes numeric;
  v_snap_hours numeric;
  v_minutes numeric;
  v_rounded integer;
  c_max_minutes constant integer := 24 * 60;
  -- Round into [1, max] only when numeric is in [0.5, max+0.5).
  -- Check numeric bounds BEFORE ::integer to avoid overflow on huge finites.
begin
  -- Parse visit signals first. JSON null for estimatedVisitMinutes must NOT
  -- count as a present visit duration (P2.2).
  if p_pricing_snapshot is not null then
    begin
      v_snap_minutes := (p_pricing_snapshot->>'totalSessionMinutes')::numeric;
    exception when others then
      v_snap_minutes := null;
    end;
    begin
      v_visit_minutes := (p_pricing_snapshot->>'estimatedVisitMinutes')::numeric;
    exception when others then
      v_visit_minutes := null;
    end;
  end if;

  -- PG numeric: NaN = NaN and NaN > 0 are TRUE — exclude NaN explicitly
  -- so non-finite signals fall through like JS Number.isFinite.
  if p_pricing_snapshot is not null
     and (
       p_pricing_snapshot ? 'billablePersonMinutes'
       or p_pricing_snapshot ? 'billableHours'
       or p_pricing_snapshot ? 'totalPersonMinutes'
     )
     and not (
       v_visit_minutes is not null
       and v_visit_minutes is distinct from 'NaN'::numeric
       and v_visit_minutes > 0
       and v_visit_minutes <> 'Infinity'::numeric
       and v_visit_minutes <> '-Infinity'::numeric
     )
     and not (
       v_snap_minutes is not null
       and v_snap_minutes is distinct from 'NaN'::numeric
       and v_snap_minutes > 0
       and v_snap_minutes <> 'Infinity'::numeric
       and v_snap_minutes <> '-Infinity'::numeric
     )
  then
    return null;
  end if;

  -- Round first (parity with Math.round), refuse out-of-range without fallback.
  if v_snap_minutes is not null
     and v_snap_minutes is distinct from 'NaN'::numeric
     and v_snap_minutes > 0
     and v_snap_minutes <> 'Infinity'::numeric
     and v_snap_minutes <> '-Infinity'::numeric
  then
    if v_snap_minutes < 0.5 or v_snap_minutes >= (c_max_minutes + 0.5) then
      return null;
    end if;
    v_rounded := round(v_snap_minutes)::integer;
    return v_rounded;
  end if;

  if v_visit_minutes is not null
     and v_visit_minutes is distinct from 'NaN'::numeric
     and v_visit_minutes > 0
     and v_visit_minutes <> 'Infinity'::numeric
     and v_visit_minutes <> '-Infinity'::numeric
  then
    if v_visit_minutes < 0.5 or v_visit_minutes >= (c_max_minutes + 0.5) then
      return null;
    end if;
    v_rounded := round(v_visit_minutes)::integer;
    return v_rounded;
  end if;

  -- Present massage_minutes out of range must NOT fall through to hours
  -- (parity with lib/ops-schedule.ts).
  if p_massage_minutes is not null and p_massage_minutes > 0 then
    if p_massage_minutes > c_max_minutes then
      return null;
    end if;
    return p_massage_minutes;
  end if;

  if p_hours is not null
     and p_hours is distinct from 'NaN'::numeric
     and p_hours > 0
     and p_hours <> 'Infinity'::numeric
     and p_hours <> '-Infinity'::numeric
  then
    -- Block hours fallback when Cleaning v1 person-hour signals are present
    -- even if visit keys exist as JSON null.
    if p_pricing_snapshot is not null
       and (
         p_pricing_snapshot ? 'billablePersonMinutes'
         or p_pricing_snapshot ? 'billableHours'
         or p_pricing_snapshot ? 'totalPersonMinutes'
       )
    then
      return null;
    end if;
    -- Upper bound before multiply (overflow-safe). After round, require 1..max
    -- so float/jsonb imprecision around 0.5/60 cannot yield 0 minutes.
    if p_hours >= ((c_max_minutes + 0.5) / 60.0) then
      return null;
    end if;
    v_minutes := p_hours * 60;
    if v_minutes < 0.5 or v_minutes >= (c_max_minutes + 0.5) then
      return null;
    end if;
    v_rounded := round(v_minutes)::integer;
    if v_rounded < 1 or v_rounded > c_max_minutes then
      return null;
    end if;
    return v_rounded;
  end if;

  if p_pricing_snapshot is not null then
    if p_pricing_snapshot ? 'billablePersonMinutes'
       or p_pricing_snapshot ? 'billableHours'
       or p_pricing_snapshot ? 'totalPersonMinutes'
    then
      return null;
    end if;
    begin
      v_snap_hours := (p_pricing_snapshot->>'hours')::numeric;
    exception when others then
      v_snap_hours := null;
    end;
    if v_snap_hours is not null
       and v_snap_hours is distinct from 'NaN'::numeric
       and v_snap_hours > 0
       and v_snap_hours <> 'Infinity'::numeric
       and v_snap_hours <> '-Infinity'::numeric
    then
      if v_snap_hours >= ((c_max_minutes + 0.5) / 60.0) then
        return null;
      end if;
      v_minutes := v_snap_hours * 60;
      if v_minutes < 0.5 or v_minutes >= (c_max_minutes + 0.5) then
        return null;
      end if;
      v_rounded := round(v_minutes)::integer;
      if v_rounded < 1 or v_rounded > c_max_minutes then
        return null;
      end if;
      return v_rounded;
    end if;
  end if;

  return null;
end;
$$;

create or replace function public.projects1_ops_normalize_quote(p_quote numeric)
returns numeric
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_rounded numeric;
begin
  if p_quote is null
     or p_quote <> p_quote
     or p_quote = 'Infinity'::numeric
     or p_quote = '-Infinity'::numeric
     or p_quote <= 0
     or p_quote > 1000000
  then
    return null;
  end if;
  v_rounded := round(p_quote, 2);
  if v_rounded <= 0 or v_rounded > 1000000 then
    return null;
  end if;
  return v_rounded;
end;
$$;

create or replace function public.projects1_ops_local_to_tstz(
  p_date date,
  p_time text,
  p_timezone text
)
returns timestamptz
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_tz text;
  v_ts timestamptz;
  v_local timestamp;
  v_wall timestamp;
  v_from_before timestamptz;
  v_from_after timestamptz;
begin
  if p_date is null or p_time is null or p_timezone is null then
    return null;
  end if;
  v_tz := trim(p_timezone);
  if length(v_tz) = 0 then
    return null;
  end if;
  if p_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    return null;
  end if;
  if not exists (select 1 from pg_timezone_names where name = v_tz) then
    return null;
  end if;

  v_wall := (p_date::text || ' ' || p_time || ':00')::timestamp;
  begin
    v_ts := (v_wall AT TIME ZONE v_tz);
  exception when others then
    return null;
  end;

  -- Round-trip civil components (rejects spring gap shifts).
  v_local := v_ts at time zone v_tz;
  if v_local::date is distinct from p_date then
    return null;
  end if;
  if to_char(v_local, 'HH24:MI') is distinct from p_time then
    return null;
  end if;

  -- Autumn fold: if ts±1h formats to the same civil wall time, ambiguous.
  -- Matches lib/ops-schedule.ts zonedLocalToUtcMs.
  begin
    v_from_before := v_ts - interval '1 hour';
    v_from_after := v_ts + interval '1 hour';
  exception when others then
    return null;
  end;
  if to_char(v_from_before at time zone v_tz, 'YYYY-MM-DD HH24:MI')
       = to_char(v_wall, 'YYYY-MM-DD HH24:MI')
     or to_char(v_from_after at time zone v_tz, 'YYYY-MM-DD HH24:MI')
       = to_char(v_wall, 'YYYY-MM-DD HH24:MI')
  then
    return null;
  end if;

  return v_ts;
end;
$$;

create or replace function public.projects1_ops_windows_overlap(
  p_a_start timestamptz,
  p_a_end timestamptz,
  p_b_start timestamptz,
  p_b_end timestamptz
)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_a_start < p_b_end and p_b_start < p_a_end;
$$;

create or replace function public.projects1_ops_make_busy_range(
  p_start timestamptz,
  p_end timestamptz
)
returns tstzrange
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_range tstzrange;
begin
  if p_start is null or p_end is null or p_end <= p_start then
    raise exception 'invalid schedule window';
  end if;
  if not isfinite(p_start) or not isfinite(p_end) then
    raise exception 'non-finite schedule window';
  end if;
  v_range := tstzrange(p_start, p_end, '[)');
  if isempty(v_range) or lower_inf(v_range) or upper_inf(v_range)
     or not isfinite(lower(v_range)) or not isfinite(upper(v_range))
     or not lower_inc(v_range) or upper_inc(v_range)
  then
    raise exception 'invalid busy range';
  end if;
  return v_range;
end;
$$;

-- Overlap via absolute busy / assignment scheduled_at (never caller TZ reinterpret).
create or replace function public.projects1_ops_assert_no_staff_overlap(
  p_staff_id uuid,
  p_exclude_order_id uuid,
  p_candidate_start timestamptz,
  p_candidate_end timestamptz
)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r record;
  v_dur integer;
  v_end timestamptz;
  v_range tstzrange;
begin
  v_range := public.projects1_ops_make_busy_range(p_candidate_start, p_candidate_end);

  if exists (
    select 1
    from public.projects1_ops_staff_busy b
    where b.staff_id = p_staff_id
      and b.order_id is distinct from p_exclude_order_id
      and b.during && v_range
  ) then
    raise exception 'staff schedule conflict';
  end if;

  -- Fail-closed: assigned_staff_id peers without a usable assignee window.
  if exists (
    select 1
    from public.projects1_orders o
    where o.assigned_staff_id = p_staff_id
      and o.status in ('new', 'confirmed')
      and o.id is distinct from p_exclude_order_id
      and not exists (
        select 1
        from public.projects1_order_assignments a
        where a.order_id = o.id
          and a.staff_id = p_staff_id
          and a.role in ('lead', 'specialist', 'assistant')
          and a.scheduled_at is not null
      )
  ) then
    raise exception 'schedule incomplete for assigned peer of staff %', p_staff_id;
  end if;

  -- Fail-closed peers with assignment abs start but missing/invalid duration.
  for r in
    select a.order_id, a.scheduled_at, o.hours, o.massage_minutes, o.pricing_snapshot, o.status
    from public.projects1_order_assignments a
    join public.projects1_orders o on o.id = a.order_id
    where a.staff_id = p_staff_id
      and o.status in ('new', 'confirmed')
      and o.id is distinct from p_exclude_order_id
  loop
    if r.scheduled_at is null then
      raise exception 'schedule incomplete for order %', r.order_id;
    end if;
    v_dur := public.projects1_ops_order_duration_minutes(
      r.hours, r.massage_minutes, r.pricing_snapshot
    );
    if v_dur is null then
      raise exception 'duration unknown for order %', r.order_id;
    end if;
    v_end := r.scheduled_at + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(
      p_candidate_start, p_candidate_end, r.scheduled_at, v_end
    ) then
      raise exception 'staff schedule conflict with order %', r.order_id;
    end if;
  end loop;
end;
$$;

create or replace function public.projects1_ops_sync_staff_busy(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.projects1_orders%rowtype;
  r record;
  v_dur integer;
  v_start timestamptz;
  v_end timestamptz;
begin
  select * into v_order from public.projects1_orders where id = p_order_id;
  if not found then
    raise exception 'order not found';
  end if;

  delete from public.projects1_ops_staff_busy where order_id = p_order_id;

  if v_order.status not in ('new', 'confirmed') then
    return;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    v_order.hours, v_order.massage_minutes, v_order.pricing_snapshot
  );

  for r in
    select a.staff_id, a.scheduled_at, a.role
    from public.projects1_order_assignments a
    where a.order_id = p_order_id
      and a.role in ('lead', 'specialist', 'assistant')
  loop
    if r.scheduled_at is null then
      raise exception 'schedule incomplete for order % staff %', p_order_id, r.staff_id;
    end if;
    if v_dur is null then
      raise exception 'duration unknown for order %', p_order_id;
    end if;
    v_start := r.scheduled_at;
    v_end := v_start + make_interval(mins => v_dur);
    insert into public.projects1_ops_staff_busy (order_id, staff_id, during)
    values (
      p_order_id,
      r.staff_id,
      public.projects1_ops_make_busy_range(v_start, v_end)
    )
    on conflict (order_id, staff_id) do update
    set during = excluded.during;
  end loop;
end;
$$;

-- JSON identity helpers (Phase B payload compatibility + Implementation Notes)
create or replace function public.projects1_ops_json_identity_text(p_val jsonb)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
begin
  if p_val is null or p_val = 'null'::jsonb then
    return null;
  end if;
  if jsonb_typeof(p_val) = 'string' then
    return trim(both '"' from p_val::text);
  end if;
  if jsonb_typeof(p_val) = 'number' then
    return p_val::text;
  end if;
  return p_val::text;
end;
$$;

create or replace function public.projects1_ops_json_identity_numeric(p_val jsonb)
returns numeric
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v text;
  v_num numeric;
begin
  v := public.projects1_ops_json_identity_text(p_val);
  if v is null then
    return null;
  end if;
  begin
    v_num := v::numeric;
  exception when others then
    return null;
  end;
  return public.projects1_ops_normalize_quote(v_num);
end;
$$;

create or replace function public.projects1_ops_order_if_deduped(
  p_order_id uuid,
  p_dedupe_key text,
  p_event_type text,
  p_payload_fingerprint jsonb
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_event_order uuid;
  v_event_type text;
  v_payload jsonb;
  v_req jsonb;
  v_required text[];
  v_key text;
  v_stored jsonb;
  v_req_val jsonb;
begin
  if p_dedupe_key is null or length(trim(p_dedupe_key)) = 0 then
    return null;
  end if;
  if p_event_type is null or length(trim(p_event_type)) = 0 then
    raise exception 'dedupe event type required';
  end if;

  v_req := coalesce(p_payload_fingerprint, '{}'::jsonb);
  if v_req = '{}'::jsonb or jsonb_typeof(v_req) is distinct from 'object' then
    raise exception 'dedupe key conflict';
  end if;

  -- All original operation identity fields are required (key must exist;
  -- JSON null is a valid explicit value for previousStaffId etc.).
  v_required := case p_event_type
    when 'assign' then array['staffId', 'previousStaffId']
    when 'quote_set' then array['quoteEuro']
    when 'reschedule' then array['toDate', 'toTime', 'fromDate', 'fromTime']
    when 'status_change' then array['from', 'to']
    else array[]::text[]
  end;
  if cardinality(v_required) = 0 then
    raise exception 'dedupe event type required';
  end if;

  foreach v_key in array v_required loop
    if not (v_req ? v_key) then
      raise exception 'dedupe key conflict';
    end if;
  end loop;

  select e.order_id, e.event_type, e.payload
  into v_event_order, v_event_type, v_payload
  from public.projects1_order_events e
  where e.dedupe_key = p_dedupe_key;

  if not found then
    return null;
  end if;

  if v_event_order is distinct from p_order_id
     or v_event_type is distinct from p_event_type
  then
    raise exception 'dedupe key conflict';
  end if;

  v_payload := coalesce(v_payload, '{}'::jsonb);

  foreach v_key in array v_required loop
    if not (v_payload ? v_key) then
      raise exception 'dedupe key conflict';
    end if;
    v_stored := v_payload -> v_key;
    v_req_val := v_req -> v_key;
    if v_key = 'quoteEuro' then
      if public.projects1_ops_json_identity_numeric(v_stored)
         is distinct from public.projects1_ops_json_identity_numeric(v_req_val)
      then
        raise exception 'dedupe key conflict';
      end if;
    elsif v_key in ('staffId', 'previousStaffId') then
      -- Distinguish missing key (already rejected) from explicit JSON null.
      if (v_stored = 'null'::jsonb) is distinct from (v_req_val = 'null'::jsonb) then
        raise exception 'dedupe key conflict';
      end if;
      if v_stored is distinct from 'null'::jsonb
         and lower(coalesce(public.projects1_ops_json_identity_text(v_stored), ''))
             is distinct from lower(coalesce(public.projects1_ops_json_identity_text(v_req_val), ''))
      then
        raise exception 'dedupe key conflict';
      end if;
    elsif v_key in ('fromDate', 'fromTime', 'toDate', 'toTime') then
      if (v_stored = 'null'::jsonb) is distinct from (v_req_val = 'null'::jsonb) then
        raise exception 'dedupe key conflict';
      end if;
      if v_stored is distinct from 'null'::jsonb
         and public.projects1_ops_json_identity_text(v_stored)
             is distinct from public.projects1_ops_json_identity_text(v_req_val)
      then
        raise exception 'dedupe key conflict';
      end if;
    else
      if public.projects1_ops_json_identity_text(v_stored)
         is distinct from public.projects1_ops_json_identity_text(v_req_val)
      then
        raise exception 'dedupe key conflict';
      end if;
    end if;
  end loop;

  select * into v_row from public.projects1_orders where id = p_order_id;
  if not found then
    raise exception 'order not found';
  end if;
  return to_jsonb(v_row);
end;
$$;

create or replace function public.projects1_ops_insert_event_deduped(
  p_order_id uuid,
  p_event_type text,
  p_actor_telegram_id text,
  p_payload jsonb,
  p_dedupe_key text
)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_existing_order uuid;
  v_existing_type text;
begin
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id, p_event_type, p_actor_telegram_id, coalesce(p_payload, '{}'::jsonb), p_dedupe_key
  )
  on conflict (dedupe_key) do nothing
  returning id into v_id;

  if p_dedupe_key is null or v_id is not null then
    return;
  end if;

  select e.order_id, e.event_type
  into v_existing_order, v_existing_type
  from public.projects1_order_events e
  where e.dedupe_key = p_dedupe_key;

  if v_existing_order is distinct from p_order_id
     or v_existing_type is distinct from p_event_type
  then
    raise exception 'dedupe key conflict';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- Mutating RPCs
-- -----------------------------------------------------------------------------
-- Phase A activate RPC: Lisbon gate inside publish txn (effective on D apply
-- without re-running panel migration on remote TEST).
create or replace function public.projects1_activate_ops_settings(p_id uuid)
returns public.projects1_ops_settings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_ops_settings%rowtype;
  v_old_version integer;
  v_tz text;
begin
  select * into v_row
  from public.projects1_ops_settings
  where id = p_id
  for update;

  if not found then
    raise exception 'ops settings revision not found';
  end if;
  if v_row.status <> 'draft' then
    raise exception 'Only draft revisions can be published (status=%)', v_row.status;
  end if;

  -- Before archive/activate — refuse non-Lisbon draft (no silent publish).
  v_tz := nullif(trim(v_row.payload->>'timezone'), '');
  if v_tz is distinct from 'Europe/Lisbon' then
    raise exception
      'ops settings timezone must be Europe/Lisbon (got %)',
      coalesce(v_tz, '<missing>');
  end if;

  select version into v_old_version
  from public.projects1_ops_settings
  where status = 'active'
  for update;

  update public.projects1_ops_settings
  set status = 'archived', archived_at = now()
  where status = 'active';

  update public.projects1_ops_settings
  set status = 'active', activated_at = now(), archived_at = null
  where id = p_id
  returning * into v_row;

  insert into public.projects1_ops_settings_events (
    action, actor, from_version, to_version, diff_summary
  ) values (
    'activate',
    v_row.created_by,
    v_old_version,
    v_row.version,
    coalesce(v_row.note, 'activated')
  );

  return v_row;
end;
$$;

revoke all on function public.projects1_activate_ops_settings(uuid)
  from public;
revoke all on function public.projects1_activate_ops_settings(uuid)
  from anon;
revoke all on function public.projects1_activate_ops_settings(uuid)
  from authenticated;
grant execute on function public.projects1_activate_ops_settings(uuid)
  to service_role;

create or replace function public.projects1_ops_transition_status(
  p_order_id uuid,
  p_expected_status text,
  p_new_status text,
  p_actor_telegram_id text,
  p_dedupe_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_allowed boolean := false;
  v_prior jsonb;
  v_fingerprint jsonb;
begin
  perform public.projects1_ops_require_read_committed();

  if p_expected_status is null or p_new_status is null then
    raise exception 'status required';
  end if;

  v_fingerprint := jsonb_build_object('from', p_expected_status, 'to', p_new_status);

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
  end if;

  v_prior := public.projects1_ops_order_if_deduped(
    p_order_id, p_dedupe_key, 'status_change', v_fingerprint
  );
  if v_prior is not null then
    return v_prior;
  end if;

  if v_row.status = p_new_status then
    if v_row.status is distinct from p_expected_status
       and p_expected_status is distinct from p_new_status
    then
      raise exception 'stale status: have % expected %', v_row.status, p_expected_status;
    end if;
    perform public.projects1_ops_insert_event_deduped(
      p_order_id,
      'status_change',
      p_actor_telegram_id,
      jsonb_build_object(
        'from', p_expected_status, 'to', p_new_status, 'idempotent', true
      ),
      p_dedupe_key
    );
    return to_jsonb(v_row);
  end if;

  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status: have % expected %', v_row.status, p_expected_status;
  end if;

  if p_expected_status = 'new' and p_new_status in ('confirmed', 'cancelled') then
    v_allowed := true;
  elsif p_expected_status = 'confirmed' and p_new_status in ('done', 'cancelled') then
    v_allowed := true;
  end if;

  if not v_allowed then
    raise exception 'illegal transition % → %', p_expected_status, p_new_status;
  end if;

  update public.projects1_orders
  set
    status = p_new_status,
    confirmed_at = case
      when p_new_status = 'confirmed' then coalesce(confirmed_at, now())
      else confirmed_at
    end
  where id = p_order_id
  returning * into v_row;

  perform public.projects1_ops_insert_event_deduped(
    p_order_id,
    'status_change',
    p_actor_telegram_id,
    v_fingerprint,
    p_dedupe_key
  );

  perform public.projects1_ops_sync_staff_busy(p_order_id);

  return to_jsonb(v_row);
end;
$$;

create or replace function public.projects1_ops_reschedule(
  p_order_id uuid,
  p_expected_status text,
  p_expected_date date,
  p_expected_time text,
  p_new_date date,
  p_new_time text,
  p_actor_telegram_id text,
  p_dedupe_key text,
  p_timezone text default 'Europe/Lisbon'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_prior jsonb;
  v_staff_ids uuid[];
  v_dur integer;
  v_start timestamptz;
  v_end timestamptz;
  v_sid uuid;
  v_fingerprint jsonb;
  v_tz text;
  v_payload jsonb;
  v_wh_start text;
  v_wh_end text;
begin
  perform public.projects1_ops_require_read_committed();

  -- HAVENLY Algarve: Europe/Lisbon only. Refuse other TZ (no silent reinterpret).
  v_tz := coalesce(nullif(trim(p_timezone), ''), 'Europe/Lisbon');
  if v_tz is distinct from 'Europe/Lisbon' then
    raise exception
      'unsupported business timezone % (HAVENLY uses Europe/Lisbon only)',
      v_tz;
  end if;
  v_fingerprint := jsonb_build_object(
    'toDate', p_new_date,
    'toTime', p_new_time,
    'fromDate', p_expected_date,
    'fromTime', p_expected_time
  );

  -- Order lock + dedupe BEFORE mutable schedule validation (P1.6 replay).
  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
  end if;

  v_prior := public.projects1_ops_order_if_deduped(
    p_order_id, p_dedupe_key, 'reschedule', v_fingerprint
  );
  if v_prior is not null then
    return v_prior;
  end if;

  -- Immutable civil validity first (e.g. 24:00 → invalid schedule).
  v_start := public.projects1_ops_local_to_tstz(p_new_date, p_new_time, v_tz);
  if v_start is null then
    raise exception 'invalid schedule';
  end if;

  -- New key: authoritative working-hours from active settings (not wrapper).
  select s.payload into v_payload
  from public.projects1_ops_settings s
  where s.status = 'active'
  order by s.version desc
  limit 1;
  v_wh_start := coalesce(nullif(trim(v_payload->'workingHours'->>'start'), ''), '09:00');
  v_wh_end := coalesce(nullif(trim(v_payload->'workingHours'->>'end'), ''), '19:00');
  if p_new_time < v_wh_start or p_new_time > v_wh_end then
    raise exception 'outside working hours %-%', v_wh_start, v_wh_end;
  end if;

  if v_row.status in ('cancelled', 'done') then
    raise exception 'order not mutable';
  end if;
  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status';
  end if;
  if v_row.service_date is distinct from p_expected_date
     or v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;

  select coalesce(array_agg(distinct sid), array[]::uuid[])
  into v_staff_ids
  from (
    select v_row.assigned_staff_id as sid
    where v_row.assigned_staff_id is not null
    union
    select a.staff_id
    from public.projects1_order_assignments a
    where a.order_id = p_order_id
  ) s;

  perform public.projects1_ops_lock_staff_ids(v_staff_ids);

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status';
  end if;
  if v_row.service_date is distinct from p_expected_date
     or v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    v_row.hours, v_row.massage_minutes, v_row.pricing_snapshot
  );

  if v_staff_ids is not null and cardinality(v_staff_ids) > 0 then
    if v_dur is null then
      raise exception 'duration unknown';
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    foreach v_sid in array v_staff_ids loop
      perform public.projects1_ops_assert_no_staff_overlap(
        v_sid, p_order_id, v_start, v_end
      );
    end loop;
  elsif v_dur is not null then
    v_end := v_start + make_interval(mins => v_dur);
  end if;

  update public.projects1_orders
  set service_date = p_new_date, preferred_time = p_new_time
  where id = p_order_id
  returning * into v_row;

  update public.projects1_order_assignments
  set scheduled_at = v_start
  where order_id = p_order_id;

  perform public.projects1_ops_insert_event_deduped(
    p_order_id,
    'reschedule',
    p_actor_telegram_id,
    jsonb_build_object(
      'fromDate', p_expected_date,
      'fromTime', p_expected_time,
      'toDate', p_new_date,
      'toTime', p_new_time
    ),
    p_dedupe_key
  );

  perform public.projects1_ops_sync_staff_busy(p_order_id);

  return to_jsonb(v_row);
end;
$$;

create or replace function public.projects1_ops_set_quote(
  p_order_id uuid,
  p_expected_status text,
  p_expected_quote numeric,
  p_new_quote numeric,
  p_actor_telegram_id text,
  p_dedupe_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_prior jsonb;
  v_fingerprint jsonb;
  v_quote numeric;
begin
  perform public.projects1_ops_require_read_committed();

  v_quote := public.projects1_ops_normalize_quote(p_new_quote);
  if v_quote is null then
    raise exception 'invalid quote';
  end if;

  v_fingerprint := jsonb_build_object('quoteEuro', v_quote);

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
  end if;

  v_prior := public.projects1_ops_order_if_deduped(
    p_order_id, p_dedupe_key, 'quote_set', v_fingerprint
  );
  if v_prior is not null then
    return v_prior;
  end if;

  if v_row.status in ('cancelled', 'done') then
    raise exception 'order not mutable';
  end if;
  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status';
  end if;
  if v_row.quote_euro is distinct from p_expected_quote then
    raise exception 'stale quote';
  end if;

  update public.projects1_orders
  set quote_euro = v_quote
  where id = p_order_id
  returning * into v_row;

  perform public.projects1_ops_insert_event_deduped(
    p_order_id,
    'quote_set',
    p_actor_telegram_id,
    jsonb_build_object('quoteEuro', v_quote, 'previous', p_expected_quote),
    p_dedupe_key
  );

  return to_jsonb(v_row);
end;
$$;

create or replace function public.projects1_ops_assign_staff(
  p_order_id uuid,
  p_staff_id uuid,
  p_expected_status text,
  p_expected_assigned uuid,
  p_actor_telegram_id text,
  p_dedupe_key text,
  p_scheduled_at timestamptz,
  p_timezone text default 'Europe/Lisbon',
  p_expected_date date default null,
  p_expected_time text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_prior jsonb;
  v_staff_name text;
  v_staff_active boolean;
  v_staff_ids uuid[];
  v_dur integer;
  v_start timestamptz;
  v_end timestamptz;
  v_fingerprint jsonb;
  v_tz text;
  v_prev_start timestamptz;
begin
  perform public.projects1_ops_require_read_committed();

  if p_staff_id is null then
    raise exception 'staff required';
  end if;

  -- HAVENLY Algarve: Europe/Lisbon only. Refuse other TZ (no silent reinterpret).
  v_tz := coalesce(nullif(trim(p_timezone), ''), 'Europe/Lisbon');
  if v_tz is distinct from 'Europe/Lisbon' then
    raise exception
      'unsupported business timezone % (HAVENLY uses Europe/Lisbon only)',
      v_tz;
  end if;
  v_fingerprint := jsonb_build_object(
    'staffId', p_staff_id,
    'previousStaffId', p_expected_assigned
  );

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
  end if;

  v_prior := public.projects1_ops_order_if_deduped(
    p_order_id, p_dedupe_key, 'assign', v_fingerprint
  );
  if v_prior is not null then
    return v_prior;
  end if;

  select coalesce(array_agg(distinct sid), array[p_staff_id]::uuid[])
  into v_staff_ids
  from (
    select p_staff_id as sid
    union
    select v_row.assigned_staff_id
    where v_row.assigned_staff_id is not null
    union
    select a.staff_id
    from public.projects1_order_assignments a
    where a.order_id = p_order_id
  ) s;

  perform public.projects1_ops_lock_staff_ids(v_staff_ids);

  select full_name, active into v_staff_name, v_staff_active
  from public.projects1_staff
  where id = p_staff_id;
  if v_staff_name is null or v_staff_active is not true then
    raise exception 'staff not found';
  end if;

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if v_row.status in ('cancelled', 'done') then
    raise exception 'order not mutable';
  end if;
  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status';
  end if;
  if v_row.assigned_staff_id is distinct from p_expected_assigned then
    raise exception 'stale assignment';
  end if;
  -- Always compare expected schedule (null means expect null).
  if v_row.service_date is distinct from p_expected_date then
    raise exception 'stale schedule';
  end if;
  if v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    v_row.hours, v_row.massage_minutes, v_row.pricing_snapshot
  );
  if v_dur is null then
    raise exception 'duration unknown';
  end if;

  -- Pure reassign: keep previously stored absolute start.
  select a.scheduled_at into v_prev_start
  from public.projects1_order_assignments a
  where a.order_id = p_order_id
    and a.role = 'lead'
    and a.scheduled_at is not null
  order by case when a.staff_id is not distinct from v_row.assigned_staff_id then 0 else 1 end,
           a.created_at desc nulls last
  limit 1;

  if v_prev_start is not null and v_row.assigned_staff_id is not null then
    -- Pure reassign: keep absolute start; do not compare client TZ recomputation.
    v_start := v_prev_start;
  else
    v_start := public.projects1_ops_local_to_tstz(
      v_row.service_date, v_row.preferred_time, v_tz
    );
    if v_start is null then
      raise exception 'schedule incomplete';
    end if;
    if p_scheduled_at is not null
       and abs(extract(epoch from (p_scheduled_at - v_start))) > 120 then
      raise exception 'stale schedule';
    end if;
  end if;

  if v_start is null then
    raise exception 'schedule incomplete';
  end if;
  v_end := v_start + make_interval(mins => v_dur);

  perform public.projects1_ops_assert_no_staff_overlap(
    p_staff_id, p_order_id, v_start, v_end
  );

  update public.projects1_orders
  set assigned_staff_id = p_staff_id
  where id = p_order_id
  returning * into v_row;

  delete from public.projects1_order_assignments
  where order_id = p_order_id
    and role = 'lead'
    and staff_id is distinct from p_staff_id;

  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by
  ) values (
    p_order_id, p_staff_id, 'lead', v_start, p_actor_telegram_id
  )
  on conflict (order_id, staff_id) do update
  set scheduled_at = excluded.scheduled_at,
      role = 'lead',
      created_by = excluded.created_by;

  perform public.projects1_ops_insert_event_deduped(
    p_order_id,
    'assign',
    p_actor_telegram_id,
    jsonb_build_object(
      'staffId', p_staff_id,
      'staffName', v_staff_name,
      'previousStaffId', p_expected_assigned,
      'scheduledAt', v_start
    ),
    p_dedupe_key
  );

  perform public.projects1_ops_sync_staff_busy(p_order_id);

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Busy backfill: first apply only. Never reinterpret abs scheduled_at on reapply.
-- Algarve / Europe/Lisbon only — no multi-TZ historical reconstruction.
-- Empty active assignments → no-op (still succeeds).
-- Never mutates existing assignment/order rows; only inserts busy windows.
-- -----------------------------------------------------------------------------
do $$
declare
  r record;
  v_dur integer;
  v_start timestamptz;
  v_end timestamptz;
  v_civil timestamptz;
  v_ev_payload jsonb;
  v_ev_sched timestamptz;
  v_proven timestamptz;
  v_latest_at timestamptz;
  v_tie_n integer;
  c_biz_tz constant text := 'Europe/Lisbon';
begin
  if current_setting('phase_d.is_reapply', true) = '1' then
    return;
  end if;

  -- assigned_staff_id must have a matching lead row before we claim success.
  if exists (
    select 1
    from public.projects1_orders o
    where o.status in ('new', 'confirmed')
      and o.assigned_staff_id is not null
      and not exists (
        select 1
        from public.projects1_order_assignments a
        where a.order_id = o.id
          and a.role = 'lead'
          and a.staff_id = o.assigned_staff_id
      )
  ) then
    raise exception
      'phase_d backfill abort: assigned_staff_id without matching lead assignment';
  end if;

  for r in
    select a.id as assignment_id, a.order_id, a.staff_id, a.scheduled_at, a.role,
           o.status, o.hours, o.massage_minutes, o.pricing_snapshot,
           o.service_date, o.preferred_time
    from public.projects1_order_assignments a
    join public.projects1_orders o on o.id = a.order_id
    where o.status in ('new', 'confirmed')
      and a.role in ('lead', 'specialist', 'assistant')
  loop
    v_dur := public.projects1_ops_order_duration_minutes(
      r.hours, r.massage_minutes, r.pricing_snapshot
    );
    if v_dur is null then
      raise exception 'phase_d backfill abort: duration unknown order=% staff=%',
        r.order_id, r.staff_id;
    end if;

    -- Civil absolute under product TZ only (not settings payload — may be wrong).
    v_civil := public.projects1_ops_local_to_tstz(
      r.service_date, r.preferred_time, c_biz_tz
    );

    -- Latest schedule-changing op (assign/reschedule), including civil-only
    -- Phase B events. Must NOT skip a later civil reschedule in favour of an
    -- earlier event that happens to carry scheduledAt.
    -- Tied created_at → fail-closed (UUID must not invent chronology).
    v_ev_payload := null;
    v_latest_at := null;
    v_tie_n := 0;

    select max(e.created_at)
    into v_latest_at
    from public.projects1_order_events e
    where e.order_id = r.order_id
      and e.event_type in ('reschedule', 'assign');

    if v_latest_at is not null then
      select count(*)
      into v_tie_n
      from public.projects1_order_events e
      where e.order_id = r.order_id
        and e.event_type in ('reschedule', 'assign')
        and e.created_at = v_latest_at;
      if v_tie_n > 1 then
        raise exception
          'phase_d backfill abort: ambiguous schedule event order (tied created_at) order=% staff=% created_at=% ties=%',
          r.order_id, r.staff_id, v_latest_at, v_tie_n;
      end if;

      select e.payload
      into v_ev_payload
      from public.projects1_order_events e
      where e.order_id = r.order_id
        and e.event_type in ('reschedule', 'assign')
        and e.created_at = v_latest_at;
    end if;

    v_proven := null;
    v_ev_sched := null;

    if v_ev_payload is not null
       and nullif(trim(v_ev_payload->>'scheduledAt'), '') is not null
    then
      begin
        v_ev_sched := (v_ev_payload->>'scheduledAt')::timestamptz;
      exception when others then
        raise exception
          'phase_d backfill abort: unreadable event scheduledAt order=% staff=%',
          r.order_id, r.staff_id;
      end;

      if r.scheduled_at is null then
        raise exception
          'phase_d backfill abort: missing assignment scheduled_at with event scheduledAt order=% staff=% event=%',
          r.order_id, r.staff_id, v_ev_sched;
      end if;
      -- Exact match only — no 120s tolerance as “no reschedule” proof.
      if r.scheduled_at is distinct from v_ev_sched then
        raise exception
          'phase_d backfill abort: assignment abs disagrees with latest event scheduledAt order=% staff=% scheduled_at=% event=%',
          r.order_id, r.staff_id, r.scheduled_at, v_ev_sched;
      end if;
      -- Absolute event must still agree with *current* Europe/Lisbon civil slot.
      -- A lone assign scheduledAt must not prove a later civil-only move.
      if v_civil is null or r.scheduled_at is distinct from v_civil then
        raise exception
          'phase_d backfill abort: absolute scheduledAt contradicts current Europe/Lisbon civil order=% staff=% role=% scheduled_at=% civil_lisbon=%',
          r.order_id, r.staff_id, r.role, r.scheduled_at, v_civil;
      end if;
      v_proven := r.scheduled_at;
    elsif v_ev_payload is not null then
      -- Latest op is civil-only (Phase B shape). Abs must equal Lisbon civil
      -- of the *current* order civil fields exactly. Coincidence under a wrong
      -- settings TZ is irrelevant — product TZ is Europe/Lisbon.
      if r.scheduled_at is null or v_civil is null then
        raise exception
          'phase_d backfill abort: unproven schedule after civil-only reschedule order=% staff=% role=% scheduled_at=% civil=%',
          r.order_id, r.staff_id, r.role, r.scheduled_at, v_civil;
      end if;
      if r.scheduled_at is distinct from v_civil then
        raise exception
          'phase_d backfill abort: stale abs after civil-only schedule change order=% staff=% role=% scheduled_at=% civil_lisbon=%',
          r.order_id, r.staff_id, r.role, r.scheduled_at, v_civil;
      end if;
      v_proven := r.scheduled_at;
    else
      -- No schedule events: require assignment abs exact-equal Lisbon civil.
      if r.scheduled_at is null or v_civil is null then
        raise exception
          'phase_d backfill abort: unproven schedule (need absolute scheduled_at matching Europe/Lisbon civil) order=% staff=% role=% scheduled_at=% civil=%',
          r.order_id, r.staff_id, r.role, r.scheduled_at, v_civil;
      end if;
      if r.scheduled_at is distinct from v_civil then
        raise exception
          'phase_d backfill abort: unproven schedule (abs ≠ Europe/Lisbon civil, no schedule event) order=% staff=% role=% scheduled_at=% civil=%',
          r.order_id, r.staff_id, r.role, r.scheduled_at, v_civil;
      end if;
      v_proven := r.scheduled_at;
    end if;

    v_start := v_proven;
    v_end := v_start + make_interval(mins => v_dur);
    begin
      insert into public.projects1_ops_staff_busy (order_id, staff_id, during)
      values (
        r.order_id,
        r.staff_id,
        public.projects1_ops_make_busy_range(v_start, v_end)
      )
      on conflict (order_id, staff_id) do update set during = excluded.during;
    exception when exclusion_violation then
      raise exception 'phase_d backfill abort: busy overlap order=% staff=%',
        r.order_id, r.staff_id;
    end;
  end loop;

  -- Every active assignee role must have its own busy window (not just any per order).
  if exists (
    select 1
    from public.projects1_order_assignments a
    join public.projects1_orders o on o.id = a.order_id
    where o.status in ('new', 'confirmed')
      and a.role in ('lead', 'specialist', 'assistant')
      and not exists (
        select 1
        from public.projects1_ops_staff_busy b
        where b.order_id = a.order_id
          and b.staff_id = a.staff_id
      )
  ) then
    raise exception 'phase_d backfill abort: missing busy window for an active assignee';
  end if;

  -- Lead busy required for every assigned_staff_id on active orders.
  if exists (
    select 1
    from public.projects1_orders o
    where o.status in ('new', 'confirmed')
      and o.assigned_staff_id is not null
      and not exists (
        select 1
        from public.projects1_ops_staff_busy b
        where b.order_id = o.id
          and b.staff_id = o.assigned_staff_id
      )
  ) then
    raise exception 'phase_d backfill abort: missing busy window for assigned_staff_id';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- Notify RPC (limited path — no forged assign/quote events via service_role)
-- -----------------------------------------------------------------------------
create or replace function public.projects1_ops_mark_telegram_notified(
  p_order_id uuid
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_key text;
begin
  if p_order_id is null then
    raise exception 'order required';
  end if;
  update public.projects1_orders
  set telegram_notified_at = v_now
  where id = p_order_id;
  if not found then
    raise exception 'order not found';
  end if;
  -- Dedupe key scoped to notify minute — cannot collide with ops assign/quote keys.
  v_key := 'telegram_notified:' || p_order_id::text || ':' || to_char(v_now, 'YYYY-MM-DD"T"HH24:MI');
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id,
    'telegram_notified',
    null,
    jsonb_build_object('at', v_now),
    v_key
  )
  on conflict (dedupe_key) do nothing;
end;
$$;

-- Client-notify audit only — fixed event_type; generated dedupe key cannot forge ops keys.
create or replace function public.projects1_ops_record_client_notify(
  p_order_id uuid,
  p_actor_telegram_id text,
  p_payload jsonb
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key text;
begin
  if p_order_id is null then
    raise exception 'order required';
  end if;
  if not exists (select 1 from public.projects1_orders where id = p_order_id) then
    raise exception 'order not found';
  end if;
  v_key := 'notify_client:' || p_order_id::text || ':' || gen_random_uuid()::text;
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id,
    'notify_client',
    p_actor_telegram_id,
    coalesce(p_payload, '{}'::jsonb),
    v_key
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- ACL allowlist (service_role) — effective rights / fail-closed (P1.5)
-- -----------------------------------------------------------------------------
revoke all on table public.projects1_order_assignments from public, anon, authenticated, service_role;
revoke all on table public.projects1_ops_staff_busy from public, anon, authenticated, service_role;
revoke all on table public.projects1_order_events from public, anon, authenticated, service_role;
revoke all on table public.projects1_ops_phase_d_row_archive from public, anon, authenticated, service_role;

grant select on table public.projects1_order_assignments to service_role;
grant select on table public.projects1_ops_staff_busy to service_role;
grant select on table public.projects1_order_events to service_role;
-- No direct INSERT on events — notify paths go through SECURITY DEFINER RPCs only.

-- Phase A contract (safe_ops_panel_migration.sql): re-assert after remote TEST
-- historically granted full table privileges (incl. TRUNCATE/REFERENCES/TRIGGER/MAINTAIN).
-- staff / ops_settings: SELECT, INSERT, UPDATE, DELETE only.
-- ops_settings_events: SELECT, INSERT only (append-only audit).
revoke all on table public.projects1_staff from public, anon, authenticated, service_role;
revoke all on table public.projects1_ops_settings from public, anon, authenticated, service_role;
revoke all on table public.projects1_ops_settings_events from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.projects1_staff to service_role;
grant select, insert, update, delete on table public.projects1_ops_settings to service_role;
grant select, insert on table public.projects1_ops_settings_events to service_role;

-- Schema-level default privileges for the current role in schema public only.
-- This does NOT cancel global (database-wide) ALTER DEFAULT PRIVILEGES entries
-- for other roles, nor Supabase platform defaults. Do not alter global ACL here.
-- Remote TEST pg_default_acl was not captured in the current metadata packet —
-- treat as a preflight gap before remote TEST D (see runbook).
-- PG17 table privileges include MAINTAIN (VACUUM/ANALYZE/CLUSTER/REINDEX/…).
alter default privileges in schema public
  revoke insert, update, delete, truncate, references, trigger, maintain
  on tables from public, anon, authenticated, service_role;
alter default privileges in schema public
  revoke execute on functions from public, anon, authenticated, service_role;

-- Orders: strip broad DML + REFERENCES/TRIGGER/MAINTAIN then grant narrow privileges.
-- Fail-closed gate rejects effective DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN;
-- remote TEST grants full table privileges incl. MAINTAIN (PG17) to service_role /
-- anon / authenticated — those must be revoked here or CREATE OR REPLACE aborts.
revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.projects1_orders
  from public, anon, authenticated;
revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.projects1_orders
  from service_role;
grant select on table public.projects1_orders to service_role;

-- Column-level booking insert (no status / assigned_staff_id). Dynamic to existing cols.
do $$
declare
  v_cols text;
  v_allowed text[] := array[
    'id', 'name', 'phone', 'service', 'price_euro', 'pricing_mode', 'service_date',
    'preferred_time', 'street_address', 'city', 'apartment_floor', 'access_instructions',
    'details', 'rooms', 'hours', 'workers', 'massage_minutes', 'massage_category',
    'problem_description', 'repair_photo_paths', 'order_ref', 'pricing_config_id',
    'pricing_version', 'hourly_rate_snapshot', 'pricing_snapshot', 'idempotency_key',
    'request_fingerprint', 'created_at', 'quote_euro', 'internal_notes'
  ];
begin
  select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position)
  into v_cols
  from information_schema.columns c
  where c.table_schema = 'public'
    and c.table_name = 'projects1_orders'
    and c.column_name = any (v_allowed)
    and c.column_name not in ('status', 'assigned_staff_id', 'telegram_notified_at', 'confirmed_at');

  if v_cols is null or length(v_cols) = 0 then
    raise exception 'phase_d ACL abort: no booking insert columns found';
  end if;

  execute format(
    'grant insert (%s) on table public.projects1_orders to service_role',
    v_cols
  );
end;
$$;

-- Direct order UPDATEs revoked; notify path is SECURITY DEFINER.
-- Allowlist permits only UPDATE(telegram_notified_at) if ever granted.
revoke update on table public.projects1_orders from service_role;

-- Fail-closed: effective table + column privileges vs approved allowlist
-- Roles: service_role + browser (anon, authenticated). Includes inherited grants.
do $$
declare
  v_rel text;
  v_role text;
  v_owner text;
  v_att record;
  v_reg text;
  v_browser text[] := array['anon', 'authenticated'];
  v_booking_insert text[] := array[
    'id', 'name', 'phone', 'service', 'price_euro', 'pricing_mode', 'service_date',
    'preferred_time', 'street_address', 'city', 'apartment_floor', 'access_instructions',
    'details', 'rooms', 'hours', 'workers', 'massage_minutes', 'massage_category',
    'problem_description', 'repair_photo_paths', 'order_ref', 'pricing_config_id',
    'pricing_version', 'hourly_rate_snapshot', 'pricing_snapshot', 'idempotency_key',
    'request_fingerprint', 'created_at', 'quote_euro', 'internal_notes'
  ];
  v_order_update_allow text[] := array['telegram_notified_at'];
begin
  -- Protected ops tables.
  -- service_role: SELECT ok on busy/assignments/events; archive none; no DML/REFERENCES/TRIGGER/MAINTAIN.
  -- anon/authenticated: no privileges (incl. SELECT) — especially busy + archive.
  -- REVOKE ALL above clears direct grants; gate still rejects inherited MAINTAIN/etc.
  foreach v_rel in array array[
    'projects1_ops_staff_busy',
    'projects1_ops_phase_d_row_archive',
    'projects1_order_assignments',
    'projects1_order_events'
  ]
  loop
    v_reg := format('public.%I', v_rel);

    select r.rolname into v_owner
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_roles r on r.oid = c.relowner
    where n.nspname = 'public' and c.relname = v_rel;

    if v_owner in ('service_role', 'anon', 'authenticated') then
      raise exception 'phase_d ACL abort: % owns %', v_owner, v_rel;
    end if;

    if has_table_privilege('public', v_reg, 'INSERT')
       or has_table_privilege('public', v_reg, 'UPDATE')
       or has_table_privilege('public', v_reg, 'DELETE')
       or has_table_privilege('public', v_reg, 'TRUNCATE')
       or has_table_privilege('public', v_reg, 'REFERENCES')
       or has_table_privilege('public', v_reg, 'TRIGGER')
       or has_table_privilege('public', v_reg, 'MAINTAIN')
       or (
         v_rel = 'projects1_ops_phase_d_row_archive'
         and has_table_privilege('public', v_reg, 'SELECT')
       )
       or (
         v_rel = 'projects1_ops_staff_busy'
         and has_table_privilege('public', v_reg, 'SELECT')
       )
    then
      raise exception 'phase_d ACL abort: PUBLIC privilege on %', v_rel;
    end if;

    if has_table_privilege('service_role', v_reg, 'INSERT')
       or has_table_privilege('service_role', v_reg, 'UPDATE')
       or has_table_privilege('service_role', v_reg, 'DELETE')
       or has_table_privilege('service_role', v_reg, 'TRUNCATE')
       or has_table_privilege('service_role', v_reg, 'REFERENCES')
       or has_table_privilege('service_role', v_reg, 'TRIGGER')
       or has_table_privilege('service_role', v_reg, 'MAINTAIN')
    then
      raise exception 'phase_d ACL abort: effective table DML/REFERENCES/TRIGGER/MAINTAIN on %', v_rel;
    end if;

    if v_rel = 'projects1_ops_phase_d_row_archive'
       and has_table_privilege('service_role', v_reg, 'SELECT')
    then
      raise exception 'phase_d ACL abort: effective SELECT on archive';
    end if;

    for v_att in
      select a.attname
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = v_rel
        and a.attnum > 0
        and not a.attisdropped
    loop
      if has_column_privilege('service_role', v_reg, v_att.attname, 'INSERT')
         or has_column_privilege('service_role', v_reg, v_att.attname, 'UPDATE')
         or has_column_privilege('service_role', v_reg, v_att.attname, 'REFERENCES')
         or (
           v_rel = 'projects1_ops_phase_d_row_archive'
           and has_column_privilege('service_role', v_reg, v_att.attname, 'SELECT')
         )
      then
        raise exception
          'phase_d ACL abort: effective column privilege on %.%',
          v_rel, v_att.attname;
      end if;
    end loop;

    foreach v_role in array v_browser
    loop
      if not exists (select 1 from pg_roles where rolname = v_role) then
        continue;
      end if;

      if has_table_privilege(v_role, v_reg, 'INSERT')
         or has_table_privilege(v_role, v_reg, 'UPDATE')
         or has_table_privilege(v_role, v_reg, 'DELETE')
         or has_table_privilege(v_role, v_reg, 'TRUNCATE')
         or has_table_privilege(v_role, v_reg, 'REFERENCES')
         or has_table_privilege(v_role, v_reg, 'TRIGGER')
         or has_table_privilege(v_role, v_reg, 'MAINTAIN')
         or has_table_privilege(v_role, v_reg, 'SELECT')
      then
        raise exception
          'phase_d ACL abort: browser role % table privilege on %',
          v_role, v_rel;
      end if;

      for v_att in
        select a.attname
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = v_rel
          and a.attnum > 0
          and not a.attisdropped
      loop
        if has_column_privilege(v_role, v_reg, v_att.attname, 'INSERT')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'UPDATE')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'REFERENCES')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'SELECT')
        then
          raise exception
            'phase_d ACL abort: browser role % column privilege on %.%',
            v_role, v_rel, v_att.attname;
        end if;
      end loop;
    end loop;
  end loop;

  -- Phase A tables: exact service_role allowlist + no browser/PUBLIC privileges.
  -- Forbidden on all three: TRUNCATE, REFERENCES, TRIGGER, MAINTAIN (direct or inherited).
  -- settings_events additionally forbids UPDATE/DELETE (append-only).
  foreach v_rel in array array[
    'projects1_staff',
    'projects1_ops_settings',
    'projects1_ops_settings_events'
  ]
  loop
    v_reg := format('public.%I', v_rel);

    select r.rolname into v_owner
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_roles r on r.oid = c.relowner
    where n.nspname = 'public' and c.relname = v_rel;

    if v_owner in ('service_role', 'anon', 'authenticated') then
      raise exception 'phase_d ACL abort: % owns %', v_owner, v_rel;
    end if;

    if has_table_privilege('public', v_reg, 'SELECT')
       or has_table_privilege('public', v_reg, 'INSERT')
       or has_table_privilege('public', v_reg, 'UPDATE')
       or has_table_privilege('public', v_reg, 'DELETE')
       or has_table_privilege('public', v_reg, 'TRUNCATE')
       or has_table_privilege('public', v_reg, 'REFERENCES')
       or has_table_privilege('public', v_reg, 'TRIGGER')
       or has_table_privilege('public', v_reg, 'MAINTAIN')
    then
      raise exception 'phase_d ACL abort: PUBLIC privilege on %', v_rel;
    end if;

    if not has_table_privilege('service_role', v_reg, 'SELECT')
       or not has_table_privilege('service_role', v_reg, 'INSERT')
    then
      raise exception 'phase_d ACL abort: service_role missing SELECT/INSERT on %', v_rel;
    end if;

    if v_rel in ('projects1_staff', 'projects1_ops_settings') then
      if not has_table_privilege('service_role', v_reg, 'UPDATE')
         or not has_table_privilege('service_role', v_reg, 'DELETE')
      then
        raise exception 'phase_d ACL abort: service_role missing UPDATE/DELETE on %', v_rel;
      end if;
    else
      if has_table_privilege('service_role', v_reg, 'UPDATE')
         or has_table_privilege('service_role', v_reg, 'DELETE')
      then
        raise exception 'phase_d ACL abort: service_role UPDATE/DELETE on append-only %', v_rel;
      end if;
    end if;

    if has_table_privilege('service_role', v_reg, 'TRUNCATE')
       or has_table_privilege('service_role', v_reg, 'REFERENCES')
       or has_table_privilege('service_role', v_reg, 'TRIGGER')
       or has_table_privilege('service_role', v_reg, 'MAINTAIN')
    then
      raise exception
        'phase_d ACL abort: effective TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on %',
        v_rel;
    end if;

    for v_att in
      select a.attname
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = v_rel
        and a.attnum > 0
        and not a.attisdropped
    loop
      if has_column_privilege('service_role', v_reg, v_att.attname, 'REFERENCES') then
        raise exception
          'phase_d ACL abort: effective REFERENCES(%) on %',
          v_att.attname, v_rel;
      end if;
      if v_rel = 'projects1_ops_settings_events'
         and has_column_privilege('service_role', v_reg, v_att.attname, 'UPDATE')
      then
        raise exception
          'phase_d ACL abort: effective UPDATE(%) on append-only %',
          v_att.attname, v_rel;
      end if;
    end loop;

    foreach v_role in array v_browser
    loop
      if not exists (select 1 from pg_roles where rolname = v_role) then
        continue;
      end if;

      if has_table_privilege(v_role, v_reg, 'SELECT')
         or has_table_privilege(v_role, v_reg, 'INSERT')
         or has_table_privilege(v_role, v_reg, 'UPDATE')
         or has_table_privilege(v_role, v_reg, 'DELETE')
         or has_table_privilege(v_role, v_reg, 'TRUNCATE')
         or has_table_privilege(v_role, v_reg, 'REFERENCES')
         or has_table_privilege(v_role, v_reg, 'TRIGGER')
         or has_table_privilege(v_role, v_reg, 'MAINTAIN')
      then
        raise exception
          'phase_d ACL abort: browser role % table privilege on %',
          v_role, v_rel;
      end if;

      for v_att in
        select a.attname
        from pg_attribute a
        join pg_class c on c.oid = a.attrelid
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relname = v_rel
          and a.attnum > 0
          and not a.attisdropped
      loop
        if has_column_privilege(v_role, v_reg, v_att.attname, 'SELECT')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'INSERT')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'UPDATE')
           or has_column_privilege(v_role, v_reg, v_att.attname, 'REFERENCES')
        then
          raise exception
            'phase_d ACL abort: browser role % column privilege on %.%',
            v_role, v_rel, v_att.attname;
        end if;
      end loop;
    end loop;
  end loop;

  -- Orders: service_role SELECT ok; INSERT ⊆ booking allowlist; UPDATE ⊆ {telegram_notified_at}.
  -- Browser roles: no DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN; INSERT/UPDATE within allowlists if granted.
  select r.rolname into v_owner
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  join pg_roles r on r.oid = c.relowner
  where n.nspname = 'public' and c.relname = 'projects1_orders';
  if v_owner in ('service_role', 'anon', 'authenticated') then
    raise exception 'phase_d ACL abort: % owns projects1_orders', v_owner;
  end if;

  if has_table_privilege('public', 'public.projects1_orders', 'DELETE')
     or has_table_privilege('public', 'public.projects1_orders', 'TRUNCATE')
     or has_table_privilege('public', 'public.projects1_orders', 'UPDATE')
     or has_table_privilege('public', 'public.projects1_orders', 'MAINTAIN')
  then
    raise exception 'phase_d ACL abort: PUBLIC DML/MAINTAIN on projects1_orders';
  end if;

  if has_table_privilege('service_role', 'public.projects1_orders', 'DELETE')
     or has_table_privilege('service_role', 'public.projects1_orders', 'TRUNCATE')
     or has_table_privilege('service_role', 'public.projects1_orders', 'REFERENCES')
     or has_table_privilege('service_role', 'public.projects1_orders', 'TRIGGER')
     or has_table_privilege('service_role', 'public.projects1_orders', 'MAINTAIN')
  then
    raise exception 'phase_d ACL abort: effective DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on projects1_orders';
  end if;

  for v_att in
    select a.attname
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = 'projects1_orders'
      and a.attnum > 0
      and not a.attisdropped
  loop
    if has_column_privilege('service_role', 'public.projects1_orders', v_att.attname, 'INSERT')
       and not (v_att.attname = any (v_booking_insert))
    then
      raise exception
        'phase_d ACL abort: effective INSERT(%) outside booking allowlist',
        v_att.attname;
    end if;
    if has_column_privilege('service_role', 'public.projects1_orders', v_att.attname, 'UPDATE')
       and not (v_att.attname = any (v_order_update_allow))
    then
      raise exception
        'phase_d ACL abort: effective UPDATE(%) outside orders allowlist',
        v_att.attname;
    end if;
    if has_column_privilege('service_role', 'public.projects1_orders', v_att.attname, 'REFERENCES')
    then
      raise exception
        'phase_d ACL abort: effective REFERENCES(%) on projects1_orders',
        v_att.attname;
    end if;
  end loop;

  foreach v_role in array v_browser
  loop
    if not exists (select 1 from pg_roles where rolname = v_role) then
      continue;
    end if;

    if has_table_privilege(v_role, 'public.projects1_orders', 'DELETE')
       or has_table_privilege(v_role, 'public.projects1_orders', 'TRUNCATE')
       or has_table_privilege(v_role, 'public.projects1_orders', 'REFERENCES')
       or has_table_privilege(v_role, 'public.projects1_orders', 'TRIGGER')
       or has_table_privilege(v_role, 'public.projects1_orders', 'MAINTAIN')
    then
      raise exception
        'phase_d ACL abort: browser role % DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on projects1_orders',
        v_role;
    end if;

    for v_att in
      select a.attname
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = 'projects1_orders'
        and a.attnum > 0
        and not a.attisdropped
    loop
      if has_column_privilege(v_role, 'public.projects1_orders', v_att.attname, 'INSERT')
         and not (v_att.attname = any (v_booking_insert))
      then
        raise exception
          'phase_d ACL abort: browser role % INSERT(%) outside booking allowlist',
          v_role, v_att.attname;
      end if;
      if has_column_privilege(v_role, 'public.projects1_orders', v_att.attname, 'UPDATE')
         and not (v_att.attname = any (v_order_update_allow))
      then
        raise exception
          'phase_d ACL abort: browser role % UPDATE(%) outside orders allowlist',
          v_role, v_att.attname;
      end if;
      if has_column_privilege(v_role, 'public.projects1_orders', v_att.attname, 'REFERENCES')
      then
        raise exception
          'phase_d ACL abort: browser role % REFERENCES(%) on projects1_orders',
          v_role, v_att.attname;
      end if;
    end loop;
  end loop;
end;
$$;

-- RPC privileges: helpers have NO EXECUTE for PUBLIC/service_role
revoke all on function public.projects1_ops_order_duration_minutes(numeric, integer, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_local_to_tstz(date, text, text) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_lock_staff_ids(uuid[]) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_uuid_lock_keys(uuid) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_windows_overlap(timestamptz, timestamptz, timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_order_if_deduped(uuid, text, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_insert_event_deduped(uuid, text, text, jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_sync_staff_busy(uuid) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_require_read_committed() from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_normalize_quote(numeric) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_make_busy_range(timestamptz, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_json_identity_text(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.projects1_ops_json_identity_numeric(jsonb) from public, anon, authenticated, service_role;

revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text) from public, anon, authenticated;
revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text) from public, anon, authenticated;
revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text) from public, anon, authenticated;
revoke all on function public.projects1_ops_mark_telegram_notified(uuid) from public, anon, authenticated;
revoke all on function public.projects1_ops_record_client_notify(uuid, text, jsonb) from public, anon, authenticated;

grant execute on function public.projects1_ops_transition_status(uuid, text, text, text, text) to service_role;
grant execute on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text) to service_role;
grant execute on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text) to service_role;
grant execute on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text) to service_role;
grant execute on function public.projects1_ops_mark_telegram_notified(uuid) to service_role;
grant execute on function public.projects1_ops_record_client_notify(uuid, text, jsonb) to service_role;

-- Fail-closed: effective EXECUTE (incl. inherited) for helpers + closed admin RPCs.
-- CREATE OR REPLACE preserves prior ACLs; revoke alone is not enough.
do $$
declare
  r record;
  v_role text;
  v_helpers text[] := array[
    'projects1_ops_order_duration_minutes',
    'projects1_ops_local_to_tstz',
    'projects1_ops_lock_staff_ids',
    'projects1_ops_uuid_lock_keys',
    'projects1_ops_windows_overlap',
    'projects1_ops_assert_no_staff_overlap',
    'projects1_ops_order_if_deduped',
    'projects1_ops_insert_event_deduped',
    'projects1_ops_sync_staff_busy',
    'projects1_ops_require_read_committed',
    'projects1_ops_normalize_quote',
    'projects1_ops_make_busy_range',
    'projects1_ops_json_identity_text',
    'projects1_ops_json_identity_numeric'
  ];
  v_admin_rpcs text[] := array[
    'projects1_ops_transition_status',
    'projects1_ops_reschedule',
    'projects1_ops_set_quote',
    'projects1_ops_assign_staff',
    'projects1_ops_mark_telegram_notified',
    'projects1_ops_record_client_notify',
    'projects1_activate_ops_settings'
  ];
  v_browser text[] := array['anon', 'authenticated'];
begin
  for r in
    select p.proname, 'service_role'::text as who
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = any (v_helpers)
      and has_function_privilege('service_role', p.oid, 'EXECUTE')
    union all
    select p.proname, 'public'::text as who
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname = any (v_helpers)
      and has_function_privilege('public', p.oid, 'EXECUTE')
  loop
    raise exception 'phase_d ACL abort: % EXECUTE on helper %', r.who, r.proname;
  end loop;

  foreach v_role in array v_browser
  loop
    if not exists (select 1 from pg_roles where rolname = v_role) then
      continue;
    end if;

    for r in
      select p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = any (v_helpers)
        and has_function_privilege(v_role, p.oid, 'EXECUTE')
    loop
      raise exception 'phase_d ACL abort: browser role % EXECUTE on helper %',
        v_role, r.proname;
    end loop;

    for r in
      select p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = any (v_admin_rpcs)
        and has_function_privilege(v_role, p.oid, 'EXECUTE')
    loop
      raise exception 'phase_d ACL abort: browser role % EXECUTE on admin RPC %',
        v_role, r.proname;
    end loop;
  end loop;

  -- service_role must retain EXECUTE on closed admin RPCs (booking stays INSERT-only).
  for r in
    select unnest(v_admin_rpcs) as proname
  loop
    if not exists (
      select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = r.proname
        and has_function_privilege('service_role', p.oid, 'EXECUTE')
    ) then
      raise exception 'phase_d ACL abort: service_role missing EXECUTE on admin RPC %',
        r.proname;
    end if;
  end loop;
end;
$$;

commit;
