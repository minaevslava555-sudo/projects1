-- Таблицы агента с префиксом projects1_
-- Применять в SQL Editor Supabase или через DATABASE_URL.

create table if not exists projects1_agent_config (
  id smallint primary key default 1 check (id = 1),
  prompt text not null,
  model text not null,
  updated_at timestamptz not null default now()
);

create table if not exists projects1_chat_histories (
  chat_id text primary key,
  messages jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  constraint projects1_chat_histories_id_format check (
    chat_id ~ '^-?[0-9]+$'
    or chat_id ~* '^web-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or chat_id ~ '^ops--?[0-9]+$'
  )
);

create table if not exists projects1_services (
  id smallint primary key,
  slug text not null unique,
  title text not null,
  description text not null,
  price_note text not null default 'стоимость уточняется при расчёте',
  is_active boolean not null default true,
  sort_order smallint not null default 0,
  updated_at timestamptz not null default now()
);

comment on table projects1_agent_config is 'Единственная строка: системный промпт и модель';
comment on table projects1_chat_histories is 'История диалога; в messages хранится массив {role, content}, в приложении обрезается до 20';
comment on table projects1_services is 'Каталог услуг: клининг, мелкий ремонт, массаж';

create table if not exists projects1_bot_ui (
  chat_id text primary key,
  menu_message_id bigint,
  ephemeral_ids jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  constraint projects1_bot_ui_chat_id_format check (
    chat_id ~ '^-?[0-9]+$'
  )
);

comment on table projects1_bot_ui is 'Telegram: id редактируемого меню и временных сообщений под ним';

create table if not exists projects1_orders (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text not null,
  service text not null,
  price_euro numeric(10, 2) not null,
  service_date date,
  details text,
  rooms integer,
  hours integer,
  workers integer,
  massage_minutes integer,
  status text not null default 'new',
  created_at timestamptz not null default now(),
  constraint projects1_orders_service_check check (
    service in ('cleaning', 'repair', 'massage')
  ),
  constraint projects1_orders_price_check check (price_euro > 0),
  constraint projects1_orders_status_check check (
    status in ('new', 'confirmed', 'done', 'cancelled')
  )
);

alter table projects1_orders add column if not exists rooms integer;

comment on table projects1_orders is 'Заявки с сайта: имя, телефон, услуга, сумма, дата, комнаты, детали расчёта';

create index if not exists projects1_orders_created_at_idx
  on projects1_orders (created_at desc);

create index if not exists projects1_orders_status_idx
  on projects1_orders (status);

grant select, insert, update, delete on table projects1_agent_config to service_role;
grant select, insert, update, delete on table projects1_chat_histories to service_role;
grant select, insert, update, delete on table projects1_services to service_role;
grant select, insert, update, delete on table projects1_bot_ui to service_role;
grant select, insert, update, delete on table projects1_orders to service_role;

-- =============================================================================
-- Telegram ops panel (see safe_ops_panel_migration.sql for production apply)
-- Migration-first: apply safe_ops_panel_migration.sql before deploying ops app code.
-- =============================================================================

alter table projects1_orders
  add column if not exists telegram_notified_at timestamptz;
alter table projects1_orders
  add column if not exists confirmed_at timestamptz;
alter table projects1_orders
  add column if not exists quote_euro numeric(10, 2);
alter table projects1_orders
  add column if not exists internal_notes text;
alter table projects1_orders
  add column if not exists assigned_staff_id uuid;

create table if not exists projects1_staff (
  id uuid primary key default gen_random_uuid(),
  full_name text not null,
  role text not null default 'specialist',
  telegram_user_id text,
  phone text,
  services text[] not null default '{}'::text[],
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint projects1_staff_role_check
    check (role in ('admin', 'manager', 'specialist')),
  constraint projects1_staff_telegram_format
    check (telegram_user_id is null or telegram_user_id ~ '^-?[0-9]+$'),
  constraint projects1_staff_name_nonempty
    check (length(trim(full_name)) > 0)
);

create table if not exists projects1_order_assignments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references projects1_orders (id) on delete cascade,
  staff_id uuid not null references projects1_staff (id) on delete restrict,
  role text not null default 'specialist',
  scheduled_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  created_by text,
  constraint projects1_order_assignments_role_check
    check (role in ('lead', 'specialist', 'assistant'))
);

create unique index if not exists projects1_staff_telegram_uidx
  on projects1_staff (telegram_user_id)
  where telegram_user_id is not null and active = true;
create index if not exists projects1_staff_active_idx
  on projects1_staff (active, role);
create index if not exists projects1_orders_assigned_staff_idx
  on projects1_orders (assigned_staff_id)
  where assigned_staff_id is not null;
create index if not exists projects1_order_assignments_order_idx
  on projects1_order_assignments (order_id);
create index if not exists projects1_order_assignments_staff_idx
  on projects1_order_assignments (staff_id, scheduled_at);
create unique index if not exists projects1_order_assignments_unique_uidx
  on projects1_order_assignments (order_id, staff_id);

create table if not exists projects1_order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references projects1_orders (id) on delete cascade,
  event_type text not null,
  actor_telegram_id text,
  actor_label text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  dedupe_key text,
  constraint projects1_order_events_type_check
    check (event_type in (
      'status_change',
      'reschedule',
      'assign',
      'unassign',
      'quote_set',
      'note',
      'notify_client',
      'telegram_notified'
    ))
);

create index if not exists projects1_order_events_order_idx
  on projects1_order_events (order_id, created_at desc);

create table if not exists projects1_ops_settings (
  id uuid primary key default gen_random_uuid(),
  version integer not null,
  status text not null default 'draft',
  payload jsonb not null default '{}'::jsonb,
  checksum text,
  note text,
  created_by text,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  archived_at timestamptz,
  constraint projects1_ops_settings_version_positive check (version >= 1),
  constraint projects1_ops_settings_status_check
    check (status in ('draft', 'active', 'archived')),
  constraint projects1_ops_settings_active_has_activated_at
    check (status <> 'active' or activated_at is not null),
  constraint projects1_ops_settings_archived_has_archived_at
    check (status <> 'archived' or archived_at is not null)
);

create table if not exists projects1_ops_settings_events (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  actor text,
  from_version integer,
  to_version integer,
  diff_summary text,
  created_at timestamptz not null default now(),
  constraint projects1_ops_settings_events_action_check
    check (action in ('create_draft', 'activate', 'archive', 'restore_draft'))
);

create or replace function public.projects1_activate_ops_settings(p_id uuid)
returns public.projects1_ops_settings
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.projects1_ops_settings%rowtype;
  v_old_version integer;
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
    'activate', v_row.created_by, v_old_version, v_row.version,
    coalesce(v_row.note, 'activated')
  );
  return v_row;
end;
$$;

revoke all on function public.projects1_activate_ops_settings(uuid)
  from public, anon, authenticated;
grant execute on function public.projects1_activate_ops_settings(uuid)
  to service_role;

grant select, insert, update, delete on table projects1_staff to service_role;
grant select, insert, update, delete on table projects1_order_assignments to service_role;
grant select, insert, delete on table projects1_order_events to service_role;
grant select, insert, update, delete on table projects1_ops_settings to service_role;
grant select, insert on table projects1_ops_settings_events to service_role;

-- Phase B/D: audit dedupe + atomic mutation RPCs
-- Apply order: safe_ops_panel_migration.sql → safe_ops_phase_b_migration.sql
--   → safe_ops_phase_d_migration.sql (authoritative conflict locks).
-- Full RPC bodies live in safe_ops_phase_d_migration.sql (canonical).
alter table projects1_order_events add column if not exists dedupe_key text;
create unique index if not exists projects1_order_events_dedupe_uidx
  on projects1_order_events (dedupe_key);

create unique index if not exists projects1_ops_settings_version_uidx
  on projects1_ops_settings (version);
create unique index if not exists projects1_ops_settings_one_active_uidx
  on projects1_ops_settings ((1))
  where status = 'active';

-- RLS enabled in production migration (service_role bypasses).
alter table projects1_staff enable row level security;
alter table projects1_order_assignments enable row level security;
alter table projects1_order_events enable row level security;
alter table projects1_ops_settings enable row level security;
alter table projects1_ops_settings_events enable row level security;

-- -----------------------------------------------------------------------------
-- Phase D ops mutation RPCs (canonical bodies — keep in sync with
-- supabase/safe_ops_phase_d_migration.sql)
-- Locking protocol: FOR UPDATE order → sort staff UUIDs → advisory locks →
-- revalidate snapshots → duration fail-closed → overlap recheck → mutate+audit.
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
    if v_dur is null then raise exception 'duration unknown for order %', r.id; end if;
    v_start := public.projects1_ops_local_to_tstz(r.service_date, r.preferred_time, p_timezone);
    if v_start is null then raise exception 'schedule incomplete for order %', r.id; end if;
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
    if v_dur is null then raise exception 'duration unknown for order %', r.id; end if;
    v_start := public.projects1_ops_local_to_tstz(r.service_date, r.preferred_time, p_timezone);
    if v_start is null then raise exception 'schedule incomplete for order %', r.id; end if;
    v_end := v_start + make_interval(mins => v_dur);
    if public.projects1_ops_windows_overlap(p_candidate_start, p_candidate_end, v_start, v_end) then
      raise exception 'staff schedule conflict with order %', r.id;
    end if;
  end loop;
end;
$$;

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
  if p_dedupe_key is null then return null; end if;
  if exists (
    select 1 from public.projects1_order_events e where e.dedupe_key = p_dedupe_key
  ) then
    select * into v_row from public.projects1_orders where id = p_order_id;
    if not found then raise exception 'order not found'; end if;
    return to_jsonb(v_row);
  end if;
  return null;
end;
$$;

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
  if v_prior is not null then return v_prior; end if;
  if p_expected_status is null or p_new_status is null then
    raise exception 'status required';
  end if;
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if v_row.status = p_new_status then
    if p_dedupe_key is not null then
      insert into public.projects1_order_events (
        order_id, event_type, actor_telegram_id, payload, dedupe_key
      ) values (
        p_order_id, 'status_change', p_actor_telegram_id,
        jsonb_build_object('from', v_row.status, 'to', p_new_status, 'idempotent', true),
        p_dedupe_key
      ) on conflict (dedupe_key) do nothing;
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
  set status = p_new_status,
      confirmed_at = case
        when p_new_status = 'confirmed' then coalesce(confirmed_at, now())
        else confirmed_at end
  where id = p_order_id
  returning * into v_row;
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id, 'status_change', p_actor_telegram_id,
    jsonb_build_object('from', p_expected_status, 'to', p_new_status),
    p_dedupe_key
  ) on conflict (dedupe_key) do nothing;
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then return v_prior; end if;
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if v_row.status in ('cancelled', 'done') then raise exception 'order not mutable'; end if;
  if v_row.status is distinct from p_expected_status then raise exception 'stale status'; end if;
  if v_row.service_date is distinct from p_expected_date
     or v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;
  select coalesce(array_agg(distinct sid), array[]::uuid[]) into v_staff_ids
  from (
    select v_row.assigned_staff_id as sid where v_row.assigned_staff_id is not null
    union
    select a.staff_id from public.projects1_order_assignments a where a.order_id = p_order_id
  ) s;
  perform public.projects1_ops_lock_staff_ids(v_staff_ids);
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if v_row.status is distinct from p_expected_status then raise exception 'stale status'; end if;
  if v_row.service_date is distinct from p_expected_date
     or v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;
  v_dur := public.projects1_ops_order_duration_minutes(
    v_row.hours, v_row.massage_minutes, v_row.pricing_snapshot
  );
  if v_staff_ids is not null and cardinality(v_staff_ids) > 0 then
    if v_dur is null then raise exception 'duration unknown'; end if;
    v_start := public.projects1_ops_local_to_tstz(p_new_date, p_new_time, p_timezone);
    if v_start is null then raise exception 'invalid schedule'; end if;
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
    p_order_id, 'reschedule', p_actor_telegram_id,
    jsonb_build_object(
      'fromDate', p_expected_date, 'fromTime', p_expected_time,
      'toDate', p_new_date, 'toTime', p_new_time
    ),
    p_dedupe_key
  ) on conflict (dedupe_key) do nothing;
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then return v_prior; end if;
  if p_new_quote is null or p_new_quote <= 0 then raise exception 'invalid quote'; end if;
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if v_row.status in ('cancelled', 'done') then raise exception 'order not mutable'; end if;
  if v_row.status is distinct from p_expected_status then raise exception 'stale status'; end if;
  if v_row.quote_euro is distinct from p_expected_quote then raise exception 'stale quote'; end if;
  update public.projects1_orders set quote_euro = p_new_quote
  where id = p_order_id returning * into v_row;
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    p_order_id, 'quote_set', p_actor_telegram_id,
    jsonb_build_object('quoteEuro', p_new_quote, 'previous', p_expected_quote),
    p_dedupe_key
  ) on conflict (dedupe_key) do nothing;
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
begin
  v_prior := public.projects1_ops_order_if_deduped(p_order_id, p_dedupe_key);
  if v_prior is not null then return v_prior; end if;
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  select coalesce(array_agg(distinct sid), array[p_staff_id]::uuid[]) into v_staff_ids
  from (
    select p_staff_id as sid
    union select v_row.assigned_staff_id where v_row.assigned_staff_id is not null
    union select a.staff_id from public.projects1_order_assignments a where a.order_id = p_order_id
  ) s;
  perform public.projects1_ops_lock_staff_ids(v_staff_ids);
  select full_name, active into v_staff_name, v_staff_active
  from public.projects1_staff where id = p_staff_id;
  if v_staff_name is null or v_staff_active is not true then
    raise exception 'staff not found';
  end if;
  select * into v_row from public.projects1_orders where id = p_order_id for update;
  if v_row.status in ('cancelled', 'done') then raise exception 'order not mutable'; end if;
  if v_row.status is distinct from p_expected_status then raise exception 'stale status'; end if;
  if v_row.assigned_staff_id is distinct from p_expected_assigned then
    raise exception 'stale assignment';
  end if;
  if p_expected_date is not null and v_row.service_date is distinct from p_expected_date then
    raise exception 'stale schedule';
  end if;
  if p_expected_time is not null and v_row.preferred_time is distinct from p_expected_time then
    raise exception 'stale schedule';
  end if;
  v_dur := public.projects1_ops_order_duration_minutes(
    v_row.hours, v_row.massage_minutes, v_row.pricing_snapshot
  );
  if v_dur is null then raise exception 'duration unknown'; end if;
  v_start := public.projects1_ops_local_to_tstz(
    v_row.service_date, v_row.preferred_time, p_timezone
  );
  if v_start is null then raise exception 'schedule incomplete'; end if;
  if p_scheduled_at is not null
     and abs(extract(epoch from (p_scheduled_at - v_start))) > 120 then
    raise exception 'stale schedule';
  end if;
  v_end := v_start + make_interval(mins => v_dur);
  perform public.projects1_ops_assert_no_staff_overlap(
    p_staff_id, p_order_id, v_start, v_end, p_timezone
  );
  update public.projects1_orders set assigned_staff_id = p_staff_id
  where id = p_order_id returning * into v_row;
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
    p_order_id, 'assign', p_actor_telegram_id,
    jsonb_build_object(
      'staffId', p_staff_id, 'staffName', v_staff_name,
      'previousStaffId', p_expected_assigned, 'scheduledAt', v_start
    ),
    p_dedupe_key
  ) on conflict (dedupe_key) do nothing;
  return to_jsonb(v_row);
end;
$$;

revoke all on function public.projects1_ops_transition_status(uuid, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_reschedule(uuid, text, date, text, date, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.projects1_ops_set_quote(uuid, text, numeric, numeric, text, text)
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
