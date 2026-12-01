-- =============================================================================
-- HAVENLY Telegram Ops Hardening — Phase D
-- DB-authoritative staff conflict detection + locking protocol + RPC idempotency
-- Idempotent. Do NOT run until approved. Does not delete order rows.
--
-- DEPLOYMENT ORDER:
--   1) safe_ops_panel_migration.sql (Phase A)
--   2) safe_ops_phase_b_migration.sql (Phase B)
--   3) safe_ops_phase_d_migration.sql (this file)
--   4) deploy ops app that calls the updated RPCs
-- ROLLBACK: CREATE OR REPLACE restores prior RPC bodies from Phase B if needed.
--
-- Re-apply safe: drops only pre-D (B) overloads + obsolete helper arity; CREATE OR
-- REPLACE current signatures; REVOKE/GRANT only existing Phase-D signatures.
-- =============================================================================

begin;

-- Drop pre-D overloads so PostgREST resolves a single signature.
drop function if exists public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text);
drop function if exists public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz);
-- Obsolete 2-arg dedupe helper (replaced by typed 4-arg reconcile).
drop function if exists public.projects1_ops_order_if_deduped(uuid, text);

-- -----------------------------------------------------------------------------
-- Duration (elapsed service minutes) — NOT billable person-hours.
-- Priority: massage totalSessionMinutes → cleaning estimatedVisitMinutes →
-- massage_minutes → legacy visit hours column → snapshot.hours (legacy only).
-- Never uses billablePersonMinutes / billableHours / hours*workers.
-- Returns NULL when unknown or unsafe → callers fail closed for the candidate.
-- -----------------------------------------------------------------------------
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
  -- Hard cap: 24h wall-clock window (prevents interval overflow / absurd locks).
  c_max_minutes constant integer := 24 * 60;
begin
  -- Cleaning v1: person-hour signals alone are not elapsed duration.
  if p_pricing_snapshot is not null
     and (
       p_pricing_snapshot ? 'billablePersonMinutes'
       or p_pricing_snapshot ? 'billableHours'
       or p_pricing_snapshot ? 'totalPersonMinutes'
     )
     and not (p_pricing_snapshot ? 'estimatedVisitMinutes')
     and not (p_pricing_snapshot ? 'totalSessionMinutes')
  then
    return null;
  end if;

  if p_pricing_snapshot is not null then
    begin
      v_snap_minutes := (p_pricing_snapshot->>'totalSessionMinutes')::numeric;
    exception when others then
      v_snap_minutes := null;
    end;
    if v_snap_minutes is not null
       and v_snap_minutes = v_snap_minutes  -- reject NaN
       and v_snap_minutes > 0
       and v_snap_minutes <= c_max_minutes
       and v_snap_minutes <> 'Infinity'::numeric
       and v_snap_minutes <> '-Infinity'::numeric
    then
      return round(v_snap_minutes)::integer;
    end if;

    begin
      v_visit_minutes := (p_pricing_snapshot->>'estimatedVisitMinutes')::numeric;
    exception when others then
      v_visit_minutes := null;
    end;
    if v_visit_minutes is not null
       and v_visit_minutes = v_visit_minutes
       and v_visit_minutes > 0
       and v_visit_minutes <= c_max_minutes
       and v_visit_minutes <> 'Infinity'::numeric
       and v_visit_minutes <> '-Infinity'::numeric
    then
      return round(v_visit_minutes)::integer;
    end if;
  end if;

  if p_massage_minutes is not null
     and p_massage_minutes > 0
     and p_massage_minutes <= c_max_minutes
  then
    return p_massage_minutes;
  end if;

  -- Legacy cleaning plan: `hours` is visit duration hours (not person-hours).
  if p_hours is not null
     and p_hours = p_hours
     and p_hours > 0
     and p_hours <> 'Infinity'::numeric
     and p_hours <> '-Infinity'::numeric
  then
    v_minutes := p_hours * 60;
    if v_minutes > 0 and v_minutes <= c_max_minutes then
      return round(v_minutes)::integer;
    end if;
    return null;
  end if;

  if p_pricing_snapshot is not null then
    -- Do not treat snapshot.hours as elapsed when Cleaning v1 person-hour fields exist.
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
       and v_snap_hours = v_snap_hours
       and v_snap_hours > 0
       and v_snap_hours <> 'Infinity'::numeric
       and v_snap_hours <> '-Infinity'::numeric
    then
      v_minutes := v_snap_hours * 60;
      if v_minutes > 0 and v_minutes <= c_max_minutes then
        return round(v_minutes)::integer;
      end if;
    end if;
  end if;

  return null;
end;
$$;

-- Local civil date+time in IANA zone → timestamptz (DST-safe round-trip).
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
  -- Strict HH:MM (00–23). Rejects 24:00 and loose [0-2][0-9] patterns.
  if p_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    return null;
  end if;
  -- Require a real IANA zone (Europe/Lisbon and others present in the catalog).
  if not exists (select 1 from pg_timezone_names where name = v_tz) then
    return null;
  end if;

  v_wall := (p_date::text || ' ' || p_time || ':00')::timestamp;

  begin
    v_ts := (v_wall AT TIME ZONE v_tz);
  exception when others then
    return null;
  end;

  -- Round-trip: spring-forward gaps must not silently shift.
  v_local := v_ts at time zone v_tz;
  if v_local::date is distinct from p_date then
    return null;
  end if;
  if to_char(v_local, 'HH24:MI') is distinct from p_time then
    return null;
  end if;

  -- Autumn fold ambiguity: resolve from anchors before/after the civil instant.
  -- If the two reconstructions disagree, the local wall time is ambiguous → reject.
  begin
    v_from_before := ((v_wall - interval '3 hours') AT TIME ZONE v_tz) + interval '3 hours';
    v_from_after := ((v_wall + interval '3 hours') AT TIME ZONE v_tz) - interval '3 hours';
  exception when others then
    return null;
  end;
  if v_from_before is distinct from v_from_after
     or v_ts is distinct from v_from_before
  then
    return null;
  end if;

  return v_ts;
end;
$$;

-- Deterministic advisory locks for a set of staff UUIDs (sorted ascending).
create or replace function public.projects1_ops_lock_staff_ids(p_staff_ids uuid[])
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  if p_staff_ids is null then
    return;
  end if;
  for v_id in
    select distinct x from unnest(p_staff_ids) as t(x)
    where x is not null
    order by 1
  loop
    perform pg_advisory_xact_lock(hashtext(v_id::text));
  end loop;
end;
$$;

-- True when two half-open windows [start, end) overlap.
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

-- Active (new|confirmed) peers with unknown duration/schedule → fail closed.
-- Proven overlaps → conflict. Cancelled and done never block.
create or replace function public.projects1_ops_assert_no_staff_overlap(
  p_staff_id uuid,
  p_exclude_order_id uuid,
  p_candidate_start timestamptz,
  p_candidate_end timestamptz,
  p_timezone text
)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  r record;
  v_dur integer;
  v_start timestamptz;
  v_end timestamptz;
  v_seen uuid[] := array[]::uuid[];
begin
  if p_candidate_start is null or p_candidate_end is null then
    raise exception 'schedule window required';
  end if;
  if p_candidate_end <= p_candidate_start then
    raise exception 'invalid schedule window';
  end if;

  for r in
    select o.*
    from public.projects1_orders o
    where o.assigned_staff_id = p_staff_id
      and o.status in ('new', 'confirmed')
      and o.id is distinct from p_exclude_order_id
  loop
    v_seen := array_append(v_seen, r.id);
    v_dur := public.projects1_ops_order_duration_minutes(
      r.hours, r.massage_minutes, r.pricing_snapshot
    );
    if v_dur is null then
      raise exception 'duration unknown for order %', r.id;
    end if;
    v_start := public.projects1_ops_local_to_tstz(
      r.service_date, r.preferred_time, p_timezone
    );
    if v_start is null then
      raise exception 'schedule incomplete for order %', r.id;
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(
      p_candidate_start, p_candidate_end, v_start, v_end
    ) then
      raise exception 'staff schedule conflict with order %', r.id;
    end if;
  end loop;

  for r in
    select o.*
    from public.projects1_order_assignments a
    join public.projects1_orders o on o.id = a.order_id
    where a.staff_id = p_staff_id
      and o.status in ('new', 'confirmed')
      and o.id is distinct from p_exclude_order_id
      and not (o.id = any (v_seen))
  loop
    v_dur := public.projects1_ops_order_duration_minutes(
      r.hours, r.massage_minutes, r.pricing_snapshot
    );
    if v_dur is null then
      raise exception 'duration unknown for order %', r.id;
    end if;
    v_start := public.projects1_ops_local_to_tstz(
      r.service_date, r.preferred_time, p_timezone
    );
    if v_start is null then
      raise exception 'schedule incomplete for order %', r.id;
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(
      p_candidate_start, p_candidate_end, v_start, v_end
    ) then
      raise exception 'staff schedule conflict with order %', r.id;
    end if;
  end loop;
end;
$$;

-- Idempotent reconcile: key must match order_id + event_type + payload fingerprint.
-- Returns order jsonb on hit; NULL if unused; raises on key reuse mismatch.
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
  v_key text;
begin
  if p_dedupe_key is null or length(trim(p_dedupe_key)) = 0 then
    return null;
  end if;
  if p_event_type is null or length(trim(p_event_type)) = 0 then
    raise exception 'dedupe event type required';
  end if;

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

  if p_payload_fingerprint is not null then
    for v_key in select jsonb_object_keys(p_payload_fingerprint)
    loop
      if (v_payload -> v_key) is distinct from (p_payload_fingerprint -> v_key) then
        raise exception 'dedupe key conflict';
      end if;
    end loop;
  end if;

  select * into v_row from public.projects1_orders where id = p_order_id;
  if not found then
    raise exception 'order not found';
  end if;
  return to_jsonb(v_row);
end;
$$;

-- Insert audit row; on dedupe conflict verify same order/type or roll back.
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
-- Status transition (idempotent on dedupe_key)
-- -----------------------------------------------------------------------------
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
  if p_expected_status is null or p_new_status is null then
    raise exception 'status required';
  end if;

  v_fingerprint := jsonb_build_object('from', p_expected_status, 'to', p_new_status);

  -- Lock first so concurrent retries serialize before dedupe/mutate.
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
    perform public.projects1_ops_insert_event_deduped(
      p_order_id,
      'status_change',
      p_actor_telegram_id,
      jsonb_build_object(
        'from', v_row.status, 'to', p_new_status, 'idempotent', true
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

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Reschedule with staff locks + DB conflict recheck + assignment scheduled_at
-- Validates new schedule even when no staff is assigned.
-- -----------------------------------------------------------------------------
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
begin
  v_tz := coalesce(nullif(trim(p_timezone), ''), 'Europe/Lisbon');
  v_fingerprint := jsonb_build_object(
    'toDate', p_new_date,
    'toTime', p_new_time
  );

  -- Always validate target civil time (including unassigned orders).
  v_start := public.projects1_ops_local_to_tstz(p_new_date, p_new_time, v_tz);
  if v_start is null then
    raise exception 'invalid schedule';
  end if;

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

  -- Staffed moves require a known elapsed duration for conflict windows.
  if v_staff_ids is not null and cardinality(v_staff_ids) > 0 then
    if v_dur is null then
      raise exception 'duration unknown';
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    foreach v_sid in array v_staff_ids loop
      perform public.projects1_ops_assert_no_staff_overlap(
        v_sid, p_order_id, v_start, v_end, v_tz
      );
    end loop;
  elsif v_dur is not null then
    -- Unassigned: still materialize end for assignment scheduled_at consistency.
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

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Quote set (dedupe reconcile + finite positive quote)
-- -----------------------------------------------------------------------------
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
begin
  -- Reject NULL, <=0, NaN, ±Infinity, and absurd magnitudes.
  if p_new_quote is null
     or p_new_quote <= 0
     or p_new_quote <> p_new_quote
     or p_new_quote = 'Infinity'::numeric
     or p_new_quote = '-Infinity'::numeric
     or p_new_quote > 1000000
  then
    raise exception 'invalid quote';
  end if;

  v_fingerprint := jsonb_build_object('quoteEuro', p_new_quote);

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
  set quote_euro = p_new_quote
  where id = p_order_id
  returning * into v_row;

  perform public.projects1_ops_insert_event_deduped(
    p_order_id,
    'quote_set',
    p_actor_telegram_id,
    jsonb_build_object('quoteEuro', p_new_quote, 'previous', p_expected_quote),
    p_dedupe_key
  );

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Assign staff — lock protocol + DB conflict recheck + lead reassignment cleanup
-- -----------------------------------------------------------------------------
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
begin
  if p_staff_id is null then
    raise exception 'staff required';
  end if;

  v_tz := coalesce(nullif(trim(p_timezone), ''), 'Europe/Lisbon');
  v_fingerprint := jsonb_build_object('staffId', p_staff_id);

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

  -- Lock target + any currently assigned staff (deterministic order).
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
  if p_expected_date is not null
     and v_row.service_date is distinct from p_expected_date then
    raise exception 'stale schedule';
  end if;
  if p_expected_time is not null
     and v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    v_row.hours, v_row.massage_minutes, v_row.pricing_snapshot
  );
  if v_dur is null then
    raise exception 'duration unknown';
  end if;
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
  v_end := v_start + make_interval(mins => v_dur);

  perform public.projects1_ops_assert_no_staff_overlap(
    p_staff_id, p_order_id, v_start, v_end, v_tz
  );

  update public.projects1_orders
  set assigned_staff_id = p_staff_id
  where id = p_order_id
  returning * into v_row;

  -- Drop stale previous lead rows; keep specialist/assistant multi-worker rows.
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

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Privileges: revoke PUBLIC defaults + browser roles; grant RPCs to service_role.
-- Do NOT revoke dropped B-arity signatures (already removed above).
-- -----------------------------------------------------------------------------
revoke all on function public.projects1_ops_order_duration_minutes(numeric, integer, jsonb)
  from public;
revoke all on function public.projects1_ops_order_duration_minutes(numeric, integer, jsonb)
  from anon, authenticated;

revoke all on function public.projects1_ops_local_to_tstz(date, text, text)
  from public;
revoke all on function public.projects1_ops_local_to_tstz(date, text, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_lock_staff_ids(uuid[])
  from public;
revoke all on function public.projects1_ops_lock_staff_ids(uuid[])
  from anon, authenticated;

revoke all on function public.projects1_ops_windows_overlap(timestamptz, timestamptz, timestamptz, timestamptz)
  from public;
revoke all on function public.projects1_ops_windows_overlap(timestamptz, timestamptz, timestamptz, timestamptz)
  from anon, authenticated;

revoke all on function public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz, text)
  from public;
revoke all on function public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_order_if_deduped(uuid, text, text, jsonb)
  from public;
revoke all on function public.projects1_ops_order_if_deduped(uuid, text, text, jsonb)
  from anon, authenticated;

revoke all on function public.projects1_ops_insert_event_deduped(uuid, text, text, jsonb, text)
  from public;
revoke all on function public.projects1_ops_insert_event_deduped(uuid, text, text, jsonb, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  from public;
revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  from public;
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  from public;
revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  from anon, authenticated;

revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text)
  from public;
revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text)
  from anon, authenticated;

grant execute on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  to service_role;
grant execute on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text)
  to service_role;

-- Helpers remain EXECUTE-revoked from PUBLIC/anon/authenticated (SECURITY DEFINER
-- RPCs run as owner and can call them). No GRANT to service_role on helpers.

commit;
