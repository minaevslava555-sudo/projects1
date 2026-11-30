-- =============================================================================
-- HAVENLY Telegram Ops Hardening — Phase B
-- Atomic order mutations + audit dedupe + staff lock helpers
-- Idempotent. Do NOT run until approved. Does not delete order rows.
--
-- DEPLOYMENT ORDER: apply after safe_ops_panel_migration.sql, then
-- safe_ops_phase_d_migration.sql (DB-authoritative schedule conflicts),
-- before ops app that calls projects1_ops_* RPCs.
-- ROLLBACK: additive only; dropping RPCs is safe if app rolled back first.
-- NOTE: Phase D replaces assign/reschedule bodies with overlap rechecks.
-- =============================================================================

begin;

-- Dedupe key for retry-safe audit events
alter table public.projects1_order_events
  add column if not exists dedupe_key text;

-- UNIQUE allows multiple NULLs in PostgreSQL; non-null dedupe keys are unique.
create unique index if not exists projects1_order_events_dedupe_uidx
  on public.projects1_order_events (dedupe_key);

-- -----------------------------------------------------------------------------
-- Status transition (FSM enforced in SQL; matches lib/order-status-fsm.ts)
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

  -- Idempotent: already at target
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

  -- FSM edges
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

-- -----------------------------------------------------------------------------
-- Reschedule (blocks cancelled/done)
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- Quote set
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

-- -----------------------------------------------------------------------------
-- Assign staff (advisory lock per staff to serialize conflict windows)
-- -----------------------------------------------------------------------------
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

-- Privileges (Phase A pattern)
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

commit;
