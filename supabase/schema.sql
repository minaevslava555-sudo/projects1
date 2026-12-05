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
--   → safe_ops_phase_d_migration.sql (authoritative conflict locks + ACL allowlist).
-- Full RPC bodies, busy EXCLUDE, and narrowed service_role grants live in
-- safe_ops_phase_d_migration.sql (canonical). Rollback: safe_ops_phase_d_rollback.sql.
-- After Phase D: assignments/busy are RPC-only writes; orders INSERT is column-scoped
-- (no status/assigned_staff_id). Direct UPDATE on orders is revoked for service_role;
-- telegram_notified_at is written only via projects1_ops_mark_telegram_notified
-- (SECURITY DEFINER RPC), not via a column UPDATE grant.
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
-- Phase D ops mutation RPCs + projects1_ops_staff_busy
-- Canonical source: supabase/safe_ops_phase_d_migration.sql
-- Apply that file after A+B. Bodies/DDL are not duplicated here to avoid drift.
-- Diagnostic: supabase/diagnostics/ops_phase_d_historical_diagnostic.sql
-- -----------------------------------------------------------------------------
