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
-- =============================================================================

begin;

-- Drop pre-D overloads so PostgREST resolves a single signature.
drop function if exists public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text);
drop function if exists public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz);

-- -----------------------------------------------------------------------------
-- Duration (minutes) from known order columns / pricing_snapshot only.
-- Returns NULL when unknown → callers must fail closed.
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
  v_snap_hours numeric;
begin
  if p_pricing_snapshot is not null then
    begin
      v_snap_minutes := (p_pricing_snapshot->>'totalSessionMinutes')::numeric;
    exception when others then
      v_snap_minutes := null;
    end;
    if v_snap_minutes is not null and v_snap_minutes > 0 then
      return round(v_snap_minutes)::integer;
    end if;
  end if;

  if p_massage_minutes is not null and p_massage_minutes > 0 then
    return p_massage_minutes;
  end if;

  if p_hours is not null and p_hours > 0 then
    return round(p_hours * 60)::integer;
  end if;

  if p_pricing_snapshot is not null then
    begin
      v_snap_hours := (p_pricing_snapshot->>'hours')::numeric;
    exception when others then
      v_snap_hours := null;
    end;
    if v_snap_hours is not null and v_snap_hours > 0 then
      return round(v_snap_hours * 60)::integer;
    end if;
  end if;

  return null;
end;
$$;

-- Local civil date+time in IANA zone → timestamptz
create or replace function public.projects1_ops_local_to_tstz(
  p_date date,
  p_time text,
  p_timezone text
)
returns timestamptz
language plpgsql
immutable
set search_path = public, pg_temp
as $$
begin
  if p_date is null or p_time is null or p_timezone is null or length(trim(p_timezone)) = 0 then
    return null;
  end if;
  if p_time !~ '^[0-2][0-9]:[0-5][0-9]$' then
    return null;
  end if;
  return ((p_date::text || ' ' || p_time || ':00')::timestamp AT TIME ZONE p_timezone);
exception when others then
  return null;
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

-- Raise if staff has an overlapping non-cancelled assignment/order.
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
      and o.status is distinct from 'cancelled'
      and o.id is distinct from p_exclude_order_id
  loop
    v_seen := array_append(v_seen, r.id);
    v_dur := public.projects1_ops_order_duration_minutes(r.hours, r.massage_minutes, r.pricing_snapshot);
    if v_dur is null then
      raise exception 'duration unknown for order %', r.id;
    end if;
    v_start := public.projects1_ops_local_to_tstz(r.service_date, r.preferred_time, p_timezone);
    if v_start is null then
      raise exception 'schedule incomplete for order %', r.id;
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(p_candidate_start, p_candidate_end, v_start, v_end) then
      raise exception 'staff schedule conflict with order %', r.id;
    end if;
  end loop;

  for r in
    select o.*
    from public.projects1_order_assignments a
    join public.projects1_orders o on o.id = a.order_id
    where a.staff_id = p_staff_id
      and o.status is distinct from 'cancelled'
      and o.id is distinct from p_exclude_order_id
      and not (o.id = any (v_seen))
  loop
    v_dur := public.projects1_ops_order_duration_minutes(r.hours, r.massage_minutes, r.pricing_snapshot);
    if v_dur is null then
      raise exception 'duration unknown for order %', r.id;
    end if;
    v_start := public.projects1_ops_local_to_tstz(r.service_date, r.preferred_time, p_timezone);
    if v_start is null then
      raise exception 'schedule incomplete for order %', r.id;
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(p_candidate_start, p_candidate_end, v_start, v_end) then
      raise exception 'staff schedule conflict with order %', r.id;
    end if;
  end loop;
end;
$$;

-- If dedupe_key already recorded, return current order (retry reconciliation).
create or replace function public.projects1_ops_order_if_deduped(
  p_order_id uuid,
  p_dedupe_key text
)
returns jsonb
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
begin
  if p_dedupe_key is null then
    return null;
  end if;
  if exists (
    select 1 from public.projects1_order_events e
    where e.dedupe_key = p_dedupe_key
  ) then
    select * into v_row from public.projects1_orders where id = p_order_id;
    if not found then
      raise exception 'order not found';
    end if;
    return to_jsonb(v_row);
  end if;
  return null;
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then
    return v_prior;
  end if;

  if p_expected_status is null or p_new_status is null then
    raise exception 'status required';
  end if;

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
  end if;

  if v_row.status = p_new_status then
    if p_dedupe_key is not null then
      insert into public.projects1_order_events (
        order_id, event_type, actor_telegram_id, payload, dedupe_key
      ) values (
        p_order_id,
        'status_change',
        p_actor_telegram_id,
        jsonb_build_object('from', v_row.status, 'to', p_new_status, 'idempotent', true),
        p_dedupe_key
      )
      on conflict (dedupe_key) do nothing;
    end if;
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

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id,
    'status_change',
    p_actor_telegram_id,
    jsonb_build_object('from', p_expected_status, 'to', p_new_status),
    p_dedupe_key
  )
  on conflict (dedupe_key) do nothing;

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Reschedule with staff locks + DB conflict recheck + assignment scheduled_at
-- Signature adds p_timezone (Phase D).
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then
    return v_prior;
  end if;

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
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

  -- Re-read after locks (order already locked).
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
    v_start := public.projects1_ops_local_to_tstz(p_new_date, p_new_time, p_timezone);
    if v_start is null then
      raise exception 'invalid schedule';
    end if;
    v_end := v_start + make_interval(mins => v_dur);
    foreach v_sid in array v_staff_ids loop
      perform public.projects1_ops_assert_no_staff_overlap(
        v_sid, p_order_id, v_start, v_end, p_timezone
      );
    end loop;
  end if;

  update public.projects1_orders
  set service_date = p_new_date, preferred_time = p_new_time
  where id = p_order_id
  returning * into v_row;

  if v_start is not null then
    update public.projects1_order_assignments
    set scheduled_at = v_start
    where order_id = p_order_id;
  end if;

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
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
  )
  on conflict (dedupe_key) do nothing;

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Quote set (dedupe reconcile)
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then
    return v_prior;
  end if;

  if p_new_quote is null or p_new_quote <= 0 then
    raise exception 'invalid quote';
  end if;

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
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

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id,
    'quote_set',
    p_actor_telegram_id,
    jsonb_build_object('quoteEuro', p_new_quote, 'previous', p_expected_quote),
    p_dedupe_key
  )
  on conflict (dedupe_key) do nothing;

  return to_jsonb(v_row);
end;
$$;

-- -----------------------------------------------------------------------------
-- Assign staff — lock protocol + DB conflict recheck
-- Adds p_timezone; p_scheduled_at kept for callers / audit consistency.
-- Also validates expected schedule snapshot when provided (non-null).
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
  v_sid uuid;
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then
    return v_prior;
  end if;

  select * into v_row
  from public.projects1_orders
  where id = p_order_id
  for update;

  if not found then
    raise exception 'order not found';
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
    v_row.service_date, v_row.preferred_time, p_timezone
  );
  if v_start is null then
    raise exception 'schedule incomplete';
  end if;
  -- Prefer DB-computed start; allow caller scheduled_at only as soft hint.
  if p_scheduled_at is not null
     and abs(extract(epoch from (p_scheduled_at - v_start))) > 120 then
    raise exception 'stale schedule';
  end if;
  v_end := v_start + make_interval(mins => v_dur);

  foreach v_sid in array v_staff_ids loop
    -- Overlap check is for the staff who will hold the slot after assign.
    -- Existing staff other than target still locked to serialize unassign races.
    null;
  end loop;
  perform public.projects1_ops_assert_no_staff_overlap(
    p_staff_id, p_order_id, v_start, v_end, p_timezone
  );

  update public.projects1_orders
  set assigned_staff_id = p_staff_id
  where id = p_order_id
  returning * into v_row;

  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by
  ) values (
    p_order_id, p_staff_id, 'lead', v_start, p_actor_telegram_id
  )
  on conflict (order_id, staff_id) do update
  set scheduled_at = excluded.scheduled_at,
      role = excluded.role,
      created_by = excluded.created_by;

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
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
  )
  on conflict (dedupe_key) do nothing;

  return to_jsonb(v_row);
end;
$$;

-- Privileges
revoke all on function public.projects1_ops_order_duration_minutes(numeric, integer, jsonb)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_local_to_tstz(date, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_lock_staff_ids(uuid[])
  from public, anon, authenticated;
revoke all on function public.projects1_ops_windows_overlap(timestamptz, timestamptz, timestamptz, timestamptz)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_order_if_deduped(uuid, text)
  from public, anon, authenticated;

revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  from public, anon, authenticated;
-- Drop old 8-arg reschedule grants if present; new signature includes timezone.
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text)
  from public, anon, authenticated;

grant execute on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  to service_role;
grant execute on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text)
  to service_role;

-- Helpers are internal; service_role may call via main RPCs only — no grant needed.
-- Keep search_path secure on helpers (already set).

commit;
