-- =============================================================================
-- HAVENLY Phase D Round 2 — Rollback
-- Schema A (always) restores Phase B RPC contract + ACL in one transaction.
-- Optional Data B restores assignment rows from immutable baseline archive.
-- Does NOT drop btree_gist.
--
-- USAGE:
--   1) Stop ops writers / D RPC usage first.
--   2) Run this script on the SAME isolated DB that applied Phase D.
--   3) For data restore: set v_perform_data_rollback := true only after review.
--
-- REDEPLOY AFTER SCHEMA ROLLBACK:
--   Baseline marker remains while busy is dropped. A naive second apply of
--   safe_ops_phase_d_migration.sql will FAIL CLOSED (marker without busy).
--   Do not delete the archive / invent a new baseline ad hoc. Use a separate
--   coordinated procedure agreed for that environment.
-- =============================================================================

begin;

set local lock_timeout = '5s';
set local search_path = public, pg_temp;

-- -----------------------------------------------------------------------------
-- A) Schema rollback — drop D objects, restore B RPCs before commit
-- -----------------------------------------------------------------------------

-- A.2 ALWAYS drop one-lead unique BEFORE multi-lead restore / B writers.
drop index if exists public.projects1_order_assignments_one_lead_uidx;

-- Drop D-only mutating RPC signatures (PostgREST must not see dual overloads).
drop function if exists public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz, text, date, text);
drop function if exists public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text);
drop function if exists public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text);
drop function if exists public.projects1_ops_transition_status(uuid, text, text, text, text);
drop function if exists public.projects1_ops_mark_telegram_notified(uuid);
drop function if exists public.projects1_ops_record_client_notify(uuid, text, jsonb);

drop function if exists public.projects1_ops_assert_no_staff_overlap(uuid, uuid, timestamptz, timestamptz);
drop function if exists public.projects1_ops_sync_staff_busy(uuid);
drop function if exists public.projects1_ops_make_busy_range(timestamptz, timestamptz);
drop function if exists public.projects1_ops_require_read_committed();
drop function if exists public.projects1_ops_normalize_quote(numeric);
drop function if exists public.projects1_ops_uuid_lock_keys(uuid);
drop function if exists public.projects1_ops_json_identity_text(jsonb);
drop function if exists public.projects1_ops_json_identity_numeric(jsonb);
drop function if exists public.projects1_ops_order_if_deduped(uuid, text, text, jsonb);
drop function if exists public.projects1_ops_insert_event_deduped(uuid, text, text, jsonb, text);
drop function if exists public.projects1_ops_lock_staff_ids(uuid[]);
drop function if exists public.projects1_ops_order_duration_minutes(numeric, integer, jsonb);
drop function if exists public.projects1_ops_local_to_tstz(date, text, text);
drop function if exists public.projects1_ops_windows_overlap(timestamptz, timestamptz, timestamptz, timestamptz);

drop table if exists public.projects1_ops_staff_busy;

-- Restore Phase B-style ACL for service_role (booking writer without status remains compatible).
grant select, insert, update, delete on table public.projects1_orders to service_role;
grant select, insert, update, delete on table public.projects1_order_assignments to service_role;
grant select, insert, delete on table public.projects1_order_events to service_role;

-- Recreate Phase B RPC bodies (from safe_ops_phase_b_migration.sql) inside this txn.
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
  v_event_id uuid;
begin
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
  on conflict (dedupe_key) do nothing
  returning id into v_event_id;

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
  p_dedupe_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
begin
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

  update public.projects1_orders
  set service_date = p_new_date, preferred_time = p_new_time
  where id = p_order_id
  returning * into v_row;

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
begin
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

create or replace function public.projects1_ops_assign_staff(
  p_order_id uuid,
  p_staff_id uuid,
  p_expected_status text,
  p_expected_assigned uuid,
  p_actor_telegram_id text,
  p_dedupe_key text,
  p_scheduled_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_orders%rowtype;
  v_staff_name text;
  v_staff_active boolean;
begin
  perform pg_advisory_xact_lock(hashtext(p_staff_id::text));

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

  if not found then
    raise exception 'order not found';
  end if;
  if v_row.status in ('cancelled', 'done') then
    raise exception 'order not mutable';
  end if;
  if v_row.status is distinct from p_expected_status then
    raise exception 'stale status';
  end if;
  if v_row.assigned_staff_id is distinct from p_expected_assigned then
    raise exception 'stale assignment';
  end if;

  update public.projects1_orders
  set assigned_staff_id = p_staff_id
  where id = p_order_id
  returning * into v_row;

  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by
  ) values (
    p_order_id, p_staff_id, 'lead', p_scheduled_at, p_actor_telegram_id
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
      'previousStaffId', p_expected_assigned
    ),
    p_dedupe_key
  )
  on conflict (dedupe_key) do nothing;

  return to_jsonb(v_row);
end;
$$;

revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz)
  from public, anon, authenticated;

grant execute on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text)
  to service_role;
grant execute on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
  to service_role;
grant execute on function public.projects1_ops_assign_staff(uuid, uuid, text, uuid, text, text, timestamptz)
  to service_role;

-- Fail-closed: B assign signature must exist before commit.
do $$
begin
  if to_regprocedure(
    'public.projects1_ops_assign_staff(uuid,uuid,text,uuid,text,text,timestamptz)'
  ) is null then
    raise exception 'rollback abort: Phase B assign_staff missing after schema restore';
  end if;
  if to_regprocedure(
    'public.projects1_ops_reschedule(uuid,text,date,text,date,text,text,text)'
  ) is null then
    raise exception 'rollback abort: Phase B reschedule missing after schema restore';
  end if;
end;
$$;

-- -----------------------------------------------------------------------------
-- B) Data rollback (guarded) — use baseline archive; match by order_id in row_json
-- -----------------------------------------------------------------------------
do $$
declare
  v_perform_data_rollback boolean := false; -- flip intentionally after review
  v_arch record;
  v_cur jsonb;
  v_order_ids uuid[];
  v_marker jsonb;
  v_frozen_events jsonb;
  v_frozen_states jsonb;
  v_oid text;
  v_state jsonb;
begin
  if not v_perform_data_rollback then
    raise notice 'Data rollback skipped (v_perform_data_rollback=false).';
    return;
  end if;

  if to_regclass('public.projects1_ops_phase_d_row_archive') is null then
    raise exception 'data rollback refused: archive table missing';
  end if;

  select row_json into v_marker
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = '__baseline_complete__'
    and coalesce((row_json->>'complete')::boolean, false) is true
  order by id
  limit 1;

  if v_marker is null then
    raise exception 'data rollback refused: completed baseline marker missing';
  end if;

  select coalesce(array_agg(distinct (row_json->>'order_id')::uuid), array[]::uuid[])
  into v_order_ids
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments'
    and row_json ? 'order_id';

  v_frozen_events := coalesce(v_marker->'event_ids', '[]'::jsonb);
  v_frozen_states := coalesce(v_marker->'order_states', '{}'::jsonb);

  -- Refuse any event on archived orders whose id was not frozen at baseline.
  -- UUID identity beats created_at (now() = txn start can predate watermark).
  if exists (
    select 1
    from public.projects1_order_events e
    where e.order_id = any (v_order_ids)
      and not (v_frozen_events ? e.id::text)
  ) then
    raise exception 'data rollback refused: post-baseline ops events detected';
  end if;

  -- Refuse order state drift vs frozen snapshot (covers cancel in long txn).
  for v_oid, v_state in
    select key, value from jsonb_each(v_frozen_states)
  loop
    if exists (
      select 1
      from public.projects1_orders o
      where o.id = v_oid::uuid
        and (
          o.status is distinct from (v_state->>'status')
          or o.assigned_staff_id::text
             is distinct from nullif(v_state->>'assigned_staff_id', '')
        )
    ) then
      raise exception 'data rollback refused: post-baseline order state change for %', v_oid;
    end if;
  end loop;

  if exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and indexname = 'projects1_order_assignments_one_lead_uidx'
  ) then
    raise exception 'data rollback refused: lead unique index still present';
  end if;

  -- Replace current rows for archived order_ids with baseline content.
  delete from public.projects1_order_assignments a
  where a.order_id in (
    select distinct (row_json->>'order_id')::uuid
    from public.projects1_ops_phase_d_row_archive
    where migration_label = 'phase_d_r2_baseline'
      and source_table = 'projects1_order_assignments'
      and row_json ? 'order_id'
  );

  insert into public.projects1_order_assignments (
    id, order_id, staff_id, role, scheduled_at, created_by, created_at, notes
  )
  select
    (row_json->>'id')::uuid,
    (row_json->>'order_id')::uuid,
    (row_json->>'staff_id')::uuid,
    row_json->>'role',
    nullif(row_json->>'scheduled_at', '')::timestamptz,
    row_json->>'created_by',
    coalesce(nullif(row_json->>'created_at', '')::timestamptz, now()),
    row_json->>'notes'
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments';

  for v_arch in
    select source_pk, row_json
    from public.projects1_ops_phase_d_row_archive
    where migration_label = 'phase_d_r2_baseline'
      and source_table = 'projects1_order_assignments'
  loop
    select to_jsonb(a) into v_cur
    from public.projects1_order_assignments a
    where a.id = coalesce(v_arch.source_pk, (v_arch.row_json->>'id')::uuid);

    if v_cur is null then
      raise exception 'data rollback content mismatch: missing %', v_arch.row_json->>'id';
    end if;

    if (v_cur->>'order_id') is distinct from (v_arch.row_json->>'order_id')
       or (v_cur->>'staff_id') is distinct from (v_arch.row_json->>'staff_id')
       or (v_cur->>'role') is distinct from (v_arch.row_json->>'role')
       or (v_cur->>'notes') is distinct from (v_arch.row_json->>'notes')
       or (v_cur->>'created_by') is distinct from (v_arch.row_json->>'created_by')
       or (
         nullif(v_cur->>'scheduled_at', '')::timestamptz
         is distinct from nullif(v_arch.row_json->>'scheduled_at', '')::timestamptz
       )
       or (
         nullif(v_cur->>'created_at', '')::timestamptz
         is distinct from nullif(v_arch.row_json->>'created_at', '')::timestamptz
       )
    then
      raise exception 'data rollback content mismatch for %', v_arch.row_json->>'id';
    end if;
  end loop;

  raise notice 'Data rollback restored assignment rows from baseline archive.';
end;
$$;

commit;
