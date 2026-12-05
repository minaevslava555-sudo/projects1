-- =============================================================================
-- HAVENLY Telegram ops panel — schema (staff, assignments, events, settings)
-- Idempotent. Apply in Supabase → SQL Editor after approval.
-- Secrets stay in env — never in projects1_ops_settings.payload.
--
-- DEPLOYMENT ORDER (migration-first):
--   1) Apply this SQL on the target Supabase project (Preview/Prod as approved).
--   2) Confirm tables/function/grants exist; seed active ops_settings if empty.
--   3) Only then deploy application code that reads projects1_staff / ops_settings
--      / order_events and calls projects1_activate_ops_settings.
--   Deploying app before this migration will fail closed on missing relations.
--
-- ROLLBACK LIMITATIONS:
--   - Additive columns on projects1_orders are retained (no DROP COLUMN).
--   - Dropping staff/assignments/events/settings tables would lose ops audit
--     history; do not roll back by DROP TABLE in production.
--   - SECURITY DEFINER activate must keep EXECUTE revoked from PUBLIC/anon/
--     authenticated; only service_role may call it.
--   - Existing order rows are never deleted by this script.
-- =============================================================================

begin;

-- Allow isolated ops AI history ids: ops-<telegramChatId>
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conname = 'projects1_chat_histories_id_format'
  ) then
    alter table public.projects1_chat_histories
      drop constraint projects1_chat_histories_id_format;
  end if;
exception when undefined_table then
  null;
end $$;

do $$
begin
  if exists (
    select 1 from information_schema.tables
    where table_schema = 'public' and table_name = 'projects1_chat_histories'
  ) then
    alter table public.projects1_chat_histories
      add constraint projects1_chat_histories_id_format check (
        chat_id ~ '^-?[0-9]+$'
        or chat_id ~* '^web-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or chat_id ~ '^ops--?[0-9]+$'
      );
  end if;
exception when duplicate_object then
  null;
end $$;

-- -----------------------------------------------------------------------------
-- Order columns for ops
-- -----------------------------------------------------------------------------
alter table public.projects1_orders
  add column if not exists telegram_notified_at timestamptz;

alter table public.projects1_orders
  add column if not exists confirmed_at timestamptz;

alter table public.projects1_orders
  add column if not exists quote_euro numeric(10, 2);

alter table public.projects1_orders
  add column if not exists internal_notes text;

alter table public.projects1_orders
  add column if not exists assigned_staff_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'projects1_orders_quote_euro_positive'
  ) then
    alter table public.projects1_orders
      add constraint projects1_orders_quote_euro_positive
      check (quote_euro is null or quote_euro > 0);
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- Staff
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_staff (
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

create unique index if not exists projects1_staff_telegram_uidx
  on public.projects1_staff (telegram_user_id)
  where telegram_user_id is not null and active = true;

create index if not exists projects1_staff_active_idx
  on public.projects1_staff (active, role);

comment on table public.projects1_staff is
  'HAVENLY team roster for Telegram ops panel assignments.';

-- FK from orders.assigned_staff_id (after staff exists)
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'projects1_orders_assigned_staff_fk'
  ) then
    alter table public.projects1_orders
      add constraint projects1_orders_assigned_staff_fk
      foreign key (assigned_staff_id)
      references public.projects1_staff (id)
      on delete set null;
  end if;
end $$;

create index if not exists projects1_orders_assigned_staff_idx
  on public.projects1_orders (assigned_staff_id)
  where assigned_staff_id is not null;

-- -----------------------------------------------------------------------------
-- Assignments
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_order_assignments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null
    references public.projects1_orders (id) on delete cascade,
  staff_id uuid not null
    references public.projects1_staff (id) on delete restrict,
  role text not null default 'specialist',
  scheduled_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  created_by text,
  constraint projects1_order_assignments_role_check
    check (role in ('lead', 'specialist', 'assistant'))
);

create index if not exists projects1_order_assignments_order_idx
  on public.projects1_order_assignments (order_id);

create index if not exists projects1_order_assignments_staff_idx
  on public.projects1_order_assignments (staff_id, scheduled_at);

create unique index if not exists projects1_order_assignments_unique_uidx
  on public.projects1_order_assignments (order_id, staff_id);

-- -----------------------------------------------------------------------------
-- Order audit events
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null
    references public.projects1_orders (id) on delete cascade,
  event_type text not null,
  actor_telegram_id text,
  actor_label text,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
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
  on public.projects1_order_events (order_id, created_at desc);

-- -----------------------------------------------------------------------------
-- Versioned ops settings (no secrets in payload)
-- -----------------------------------------------------------------------------
create table if not exists public.projects1_ops_settings (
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
  constraint projects1_ops_settings_version_positive
    check (version >= 1),
  constraint projects1_ops_settings_status_check
    check (status in ('draft', 'active', 'archived')),
  constraint projects1_ops_settings_active_has_activated_at
    check (status <> 'active' or activated_at is not null),
  constraint projects1_ops_settings_archived_has_archived_at
    check (status <> 'archived' or archived_at is not null)
);

create unique index if not exists projects1_ops_settings_version_uidx
  on public.projects1_ops_settings (version);

create unique index if not exists projects1_ops_settings_one_active_uidx
  on public.projects1_ops_settings (status)
  where status = 'active';

create table if not exists public.projects1_ops_settings_events (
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

create index if not exists projects1_ops_settings_events_created_idx
  on public.projects1_ops_settings_events (created_at desc);

-- Activate draft → archive previous active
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

  -- Fail closed inside the publish txn before archive/activate (Algarve only).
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

-- Seed default active settings if none (Central Algarve — matches landing i18n)
insert into public.projects1_ops_settings (
  version, status, payload, note, created_by, activated_at
)
select
  1,
  'active',
  jsonb_build_object(
    'timezone', 'Europe/Lisbon',
    'workingHours', jsonb_build_object('start', '09:00', 'end', '19:00'),
    'serviceCities', jsonb_build_array(
      'Faro', 'Loulé', 'Quarteira', 'Vilamoura', 'Almancil', 'Albufeira'
    ),
    'messageTemplates', jsonb_build_object(
      'orderConfirmed', 'Your HAVENLY booking {{orderRef}} is confirmed for {{date}} {{time}}.',
      'orderCancelled', 'Your HAVENLY booking {{orderRef}} was cancelled.',
      'quoteReady', 'We prepared a repair quote of {{quoteEuro}} EUR for order {{orderRef}}.'
    ),
    'confirmTexts', jsonb_build_object(
      'ru', 'Заказ подтверждён.',
      'en', 'Order confirmed.',
      'pt-PT', 'Pedido confirmado.'
    ),
    'aiOpsInstructions', 'You are the HAVENLY operations assistant. Answer only from provided order/schedule context. Never invent prices or PII. Prefer concise Russian replies unless asked for EN or pt-PT.',
    'featureFlags', jsonb_build_object(
      'opsFinance', true,
      'opsStats', true,
      'opsAi', true,
      'clientNotifyStub', true
    ),
    'aiLimits', jsonb_build_object(
      'perAdminPerHour', 30,
      'globalPerHour', 120,
      'perAdminPerDay', 100,
      'globalPerDay', 400,
      'maxInputChars', 2000,
      'maxOutputTokens', 800,
      'maxHistoryMessages', 8,
      'timeoutMs', 25000,
      'dedupeTtlSec', 15
    )
  ),
  'default ops settings v1',
  'migration',
  now()
where not exists (
  select 1 from public.projects1_ops_settings where status = 'active'
);

-- Privileges: strip PUBLIC / anon / authenticated, then grant service_role only
revoke all privileges on table public.projects1_staff
  from public, anon, authenticated;
revoke all privileges on table public.projects1_order_assignments
  from public, anon, authenticated;
revoke all privileges on table public.projects1_order_events
  from public, anon, authenticated;
revoke all privileges on table public.projects1_ops_settings
  from public, anon, authenticated;
revoke all privileges on table public.projects1_ops_settings_events
  from public, anon, authenticated;

grant select, insert, update, delete on table public.projects1_staff to service_role;
grant select, insert, update, delete on table public.projects1_order_assignments to service_role;
grant select, insert, delete on table public.projects1_order_events to service_role;
grant select, insert, update, delete on table public.projects1_ops_settings to service_role;
grant select, insert on table public.projects1_ops_settings_events to service_role;

alter table public.projects1_staff enable row level security;
alter table public.projects1_order_assignments enable row level security;
alter table public.projects1_order_events enable row level security;
alter table public.projects1_ops_settings enable row level security;
alter table public.projects1_ops_settings_events enable row level security;

-- Restrictive deny for browser roles (service_role bypasses RLS)
drop policy if exists "projects1_staff_restrict_anon" on public.projects1_staff;
drop policy if exists "projects1_staff_restrict_authenticated" on public.projects1_staff;
create policy "projects1_staff_restrict_anon"
  on public.projects1_staff as restrictive for all to anon
  using (false) with check (false);
create policy "projects1_staff_restrict_authenticated"
  on public.projects1_staff as restrictive for all to authenticated
  using (false) with check (false);

drop policy if exists "projects1_order_assignments_restrict_anon"
  on public.projects1_order_assignments;
drop policy if exists "projects1_order_assignments_restrict_authenticated"
  on public.projects1_order_assignments;
create policy "projects1_order_assignments_restrict_anon"
  on public.projects1_order_assignments as restrictive for all to anon
  using (false) with check (false);
create policy "projects1_order_assignments_restrict_authenticated"
  on public.projects1_order_assignments as restrictive for all to authenticated
  using (false) with check (false);

drop policy if exists "projects1_order_events_restrict_anon"
  on public.projects1_order_events;
drop policy if exists "projects1_order_events_restrict_authenticated"
  on public.projects1_order_events;
create policy "projects1_order_events_restrict_anon"
  on public.projects1_order_events as restrictive for all to anon
  using (false) with check (false);
create policy "projects1_order_events_restrict_authenticated"
  on public.projects1_order_events as restrictive for all to authenticated
  using (false) with check (false);

drop policy if exists "projects1_ops_settings_restrict_anon"
  on public.projects1_ops_settings;
drop policy if exists "projects1_ops_settings_restrict_authenticated"
  on public.projects1_ops_settings;
create policy "projects1_ops_settings_restrict_anon"
  on public.projects1_ops_settings as restrictive for all to anon
  using (false) with check (false);
create policy "projects1_ops_settings_restrict_authenticated"
  on public.projects1_ops_settings as restrictive for all to authenticated
  using (false) with check (false);

drop policy if exists "projects1_ops_settings_events_restrict_anon"
  on public.projects1_ops_settings_events;
drop policy if exists "projects1_ops_settings_events_restrict_authenticated"
  on public.projects1_ops_settings_events;
create policy "projects1_ops_settings_events_restrict_anon"
  on public.projects1_ops_settings_events as restrictive for all to anon
  using (false) with check (false);
create policy "projects1_ops_settings_events_restrict_authenticated"
  on public.projects1_ops_settings_events as restrictive for all to authenticated
  using (false) with check (false);

commit;
