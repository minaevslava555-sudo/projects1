-- =============================================================================
-- HAVENLY Ops pre-migration diagnostic v2 — SELECT ONLY
-- Target TEST: avyerjnzfsqgaascltqi  |  FORBIDDEN: mwlvxyszksogsyflxvuv
--
-- HOW TO RUN (owner, Supabase SQL Editor on TEST only)
--   1) Confirm dashboard project ref = avyerjnzfsqgaascltqi.
--   2) Run Group 1 (always safe: catalog / identity only).
--   3) Read section B. Then:
--        - If projects1_orders exists=false → STOP. Verdict = BLOCKED.
--          Do NOT run Group 2.
--        - If a pricing table exists=false → skip that table's query in Group 3.
--   4) Run Group 2 only when projects1_orders exists.
--   5) Run Group 3 only for pricing tables that exist in B.
--   6) Run Group 4 (catalog privileges / keys; safe when objects absent).
--
-- This file is NOT one blind paste when tables are missing: later FROM clauses
-- on absent relations will error. Follow the groups above.
--
-- No DDL/DML. No customer PII columns (no name/phone/details/notes text).
-- =============================================================================
--
-- PASS / WARN / BLOCKED (owner verdict after results)
--
-- BLOCKED — do not apply A→B→D
--   - Dashboard is not TEST avyerjnzfsqgaascltqi
--   - projects1_orders missing (B)
--   - has_gen_random_uuid = false (A needs staff/settings PK defaults)
--   - has_all_migration_required_cols = false OR any type_ok = false (E)
--       Required for ALTER/FK baseline in safe_ops_panel_migration.sql:
--       id uuid, name text, phone text, service text, price_euro numeric,
--       service_date date, status text, created_at timestamptz
--   - orders.id is not a PRIMARY KEY (M) — A creates FKs to projects1_orders(id)
--   - Status CHECK incompatible with new|confirmed|done|cancelled (H / FSM in B/D)
--   - Local backup 20261130-214225 missing or SHA mismatch (owner filesystem check)
--
-- WARN — DDL A→B→D may proceed; Ops schedule/concurrency tests limited
--   - Duration/schedule COLUMNS absent (F): hours, massage_minutes,
--     pricing_snapshot, preferred_time
--     (B/D reference them at RPC runtime; migrations do not ADD them)
--   - Duration/schedule VALUES sparse (G): orders_with_duration_signal = 0/null
--   - pg_default_acl not captured in metadata packet 20261205: before remote TEST D,
--     query pg_default_acl for relevant grantors. Phase D schema-level
--     ALTER DEFAULT PRIVILEGES does not cancel global/platform defaults.
--     or orders_with_schedule low while staffed conflict tests are planned
--   - Pricing tables missing/empty / no active config (I) — pricing E2E risk
--   - Ops tables/RPCs already partially present (B/J) — review idempotent re-apply
--   - Unexpected table/RPC grants on anon/authenticated (N/O) pre- or mid-migrate
--
-- PASS — ready to apply A on TEST after explicit owner approval
--   - Identity / TEST confirmed; all BLOCKED checks clear
--   - orders_count recorded (expect ~18)
--   - Owner acknowledges any WARN items
-- =============================================================================


-- ############################################################################
-- GROUP 1 — always safe (no FROM on business tables)
-- ############################################################################

-- A) Identity
select current_database() as database,
       current_user as db_user,
       current_setting('server_version') as server_version;

select to_regproc('gen_random_uuid') is not null as has_gen_random_uuid;

-- B) Table presence
select t.table_name,
       (to_regclass('public.' || t.table_name) is not null) as exists
from (values
  ('projects1_orders'),
  ('projects1_pricing_config'),
  ('projects1_cleaning_room_plans'),
  ('projects1_massage_prices'),
  ('projects1_staff'),
  ('projects1_order_assignments'),
  ('projects1_order_events'),
  ('projects1_ops_settings'),
  ('projects1_ops_settings_events'),
  ('projects1_chat_histories')
) as t(table_name)
order by 1;


-- ############################################################################
-- GROUP 2 — run ONLY if B.projects1_orders exists = true
--           (otherwise STOP = BLOCKED; these queries will error)
-- ############################################################################

-- C) Order counts only (no PII)
select count(*)::bigint as orders_count
from public.projects1_orders;

select status, count(*)::bigint as n
from public.projects1_orders
group by status
order by status;

-- D) All order columns (types)
select column_name, data_type, udt_name, is_nullable
from information_schema.columns
where table_schema = 'public' and table_name = 'projects1_orders'
order by ordinal_position;

-- E) Migration-required columns + type compatibility (BLOCKED if missing/mismatch)
--    Baseline assumed by safe_ops_panel_migration.sql ALTER + FKs to orders(id).
with required(column_name, expected_udt) as (
  values
    ('id', 'uuid'),
    ('name', 'text'),
    ('phone', 'text'),
    ('service', 'text'),
    ('price_euro', 'numeric'),
    ('service_date', 'date'),
    ('status', 'text'),
    ('created_at', 'timestamptz')
), present as (
  select column_name, data_type, udt_name
  from information_schema.columns
  where table_schema = 'public' and table_name = 'projects1_orders'
)
select r.column_name as required_column,
       (p.column_name is not null) as present,
       p.data_type,
       p.udt_name,
       r.expected_udt,
       (p.column_name is not null and p.udt_name = r.expected_udt) as type_ok,
       case
         when p.column_name is null then 'MISSING'
         when p.udt_name is distinct from r.expected_udt then 'TYPE_MISMATCH'
         else 'OK'
       end as check_status
from required r
left join present p on p.column_name = r.column_name
order by r.column_name;

with required(column_name, expected_udt) as (
  values
    ('id', 'uuid'),
    ('name', 'text'),
    ('phone', 'text'),
    ('service', 'text'),
    ('price_euro', 'numeric'),
    ('service_date', 'date'),
    ('status', 'text'),
    ('created_at', 'timestamptz')
), present as (
  select column_name, udt_name
  from information_schema.columns
  where table_schema = 'public' and table_name = 'projects1_orders'
), joined as (
  select r.column_name,
         p.column_name is not null as present,
         (p.column_name is not null and p.udt_name = r.expected_udt) as type_ok
  from required r
  left join present p on p.column_name = r.column_name
)
select count(*) filter (where not present)::int as missing_required_count,
       coalesce(
         string_agg(column_name, ', ' order by column_name)
           filter (where not present),
         ''
       ) as missing_required_columns,
       count(*) filter (where present and not type_ok)::int as type_mismatch_count,
       coalesce(
         string_agg(column_name, ', ' order by column_name)
           filter (where present and not type_ok),
         ''
       ) as type_mismatch_columns,
       bool_and(present and type_ok) as has_all_migration_required_cols
from joined;

-- F) Ops-related columns — SCHEMA presence only
--    ops_a: added by A (absence pre-migrate = OK)
--    duration/schedule: assumed at B/D RPC runtime; absence = WARN (not BLOCK for DDL)
--    booking_extra / pricing: soft for Ops DDL
with opt(column_name, kind, absence_gate) as (
  values
    ('hours', 'duration', 'WARN'),
    ('massage_minutes', 'duration', 'WARN'),
    ('pricing_snapshot', 'duration', 'WARN'),
    ('preferred_time', 'schedule', 'WARN'),
    ('order_ref', 'booking_extra', 'WARN'),
    ('pricing_mode', 'booking_extra', 'WARN'),
    ('pricing_config_id', 'pricing', 'WARN'),
    ('pricing_version', 'pricing', 'WARN'),
    ('hourly_rate_snapshot', 'pricing', 'WARN'),
    ('telegram_notified_at', 'ops_a', 'OK_PRE'),
    ('confirmed_at', 'ops_a', 'OK_PRE'),
    ('quote_euro', 'ops_a', 'OK_PRE'),
    ('internal_notes', 'ops_a', 'OK_PRE'),
    ('assigned_staff_id', 'ops_a', 'OK_PRE')
)
select o.column_name,
       o.kind,
       o.absence_gate,
       (c.column_name is not null) as present,
       c.data_type,
       c.udt_name
from opt o
left join information_schema.columns c
  on c.table_schema = 'public'
 and c.table_name = 'projects1_orders'
 and c.column_name = o.column_name
order by o.kind, o.column_name;

-- G) Duration / schedule VALUE readiness (WARN only — not schema BLOCK)
--    SAFE when optional columns are absent: all field access via to_jsonb(o).
--    PostgreSQL would resolve bare o.hours / o.preferred_time before CASE/AND.
--    Numeric casts guarded with regex so invalid text cannot error the script.
select
  count(*) filter (
    where nullif(to_jsonb(o)->>'service_date', '') is not null
  )::bigint as orders_with_service_date,
  count(*) filter (
    where nullif(to_jsonb(o)->>'service_date', '') is not null
      and nullif(to_jsonb(o)->>'preferred_time', '') is not null
  )::bigint as orders_with_schedule,
  count(*) filter (
    where (
      case
        when (to_jsonb(o) ? 'hours')
         and nullif(to_jsonb(o)->>'hours', '') is not null
         and (to_jsonb(o)->>'hours') ~ '^-?[0-9]+(\.[0-9]+)?$'
        then (to_jsonb(o)->>'hours')::numeric
        else 0
      end
    ) > 0
    or (
      case
        when (to_jsonb(o) ? 'massage_minutes')
         and nullif(to_jsonb(o)->>'massage_minutes', '') is not null
         and (to_jsonb(o)->>'massage_minutes') ~ '^-?[0-9]+$'
        then (to_jsonb(o)->>'massage_minutes')::integer
        else 0
      end
    ) > 0
    or (
      jsonb_typeof(to_jsonb(o)->'pricing_snapshot') = 'object'
      and (
        (to_jsonb(o)->'pricing_snapshot') ? 'totalSessionMinutes'
        or (to_jsonb(o)->'pricing_snapshot') ? 'hours'
      )
    )
  )::bigint as orders_with_duration_signal,
  count(*)::bigint as orders_total
from public.projects1_orders o;

-- H) Status check constraints (to_regclass → empty set if table gone; still Group 2)
select c.conname, pg_get_constraintdef(c.oid) as definition
from pg_constraint c
where c.conrelid = to_regclass('public.projects1_orders')
  and c.contype = 'c'
order by 1;


-- ############################################################################
-- GROUP 3 — pricing counts; run each query ONLY if B shows that table exists
--           (missing pricing table = WARN for booking E2E, not BLOCK for Ops DDL)
-- ############################################################################

-- I-a) projects1_pricing_config
select count(*)::bigint as pricing_config_count
from public.projects1_pricing_config;

select status, count(*)::bigint as n
from public.projects1_pricing_config
group by 1
order by 1;

-- I-b) projects1_cleaning_room_plans
select count(*)::bigint as cleaning_plans_count
from public.projects1_cleaning_room_plans;

-- I-c) projects1_massage_prices
select count(*)::bigint as massage_prices_count
from public.projects1_massage_prices;


-- ############################################################################
-- GROUP 4 — always safe catalog diagnostics (absent objects → empty rows)
-- ############################################################################

-- J) Ops / pricing RPCs already present?
select p.proname as function_name,
       pg_get_function_identity_arguments(p.oid) as args
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and (
    p.proname like 'projects1_ops_%'
    or p.proname in ('projects1_activate_ops_settings', 'projects1_activate_pricing_config')
  )
order by 1, 2;

-- K) Indexes / triggers (orders + pricing + ops)
select tablename, indexname
from pg_indexes
where schemaname = 'public'
  and tablename in (
    'projects1_orders','projects1_pricing_config',
    'projects1_cleaning_room_plans','projects1_massage_prices',
    'projects1_staff','projects1_order_events','projects1_ops_settings'
  )
order by 1, 2;

select event_object_table as table_name, trigger_name, action_timing, event_manipulation
from information_schema.triggers
where event_object_schema = 'public'
  and event_object_table in (
    'projects1_orders','projects1_pricing_config',
    'projects1_cleaning_room_plans','projects1_massage_prices'
  )
order by 1, 2;

-- L) RLS / policies on Ops tables (expect empty/false pre-A)
select c.relname as table_name, c.relrowsecurity as rls_enabled
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in (
    'projects1_staff','projects1_order_assignments','projects1_order_events',
    'projects1_ops_settings','projects1_ops_settings_events','projects1_orders'
  )
order by 1;

select tablename, policyname, roles, cmd
from pg_policies
where schemaname = 'public'
  and tablename like 'projects1_%'
order by 1, 2;

-- M) Primary keys + foreign keys (orders + ops + pricing)
select tc.table_name,
       tc.constraint_name,
       tc.constraint_type,
       kcu.column_name,
       ccu.table_name as foreign_table_name,
       ccu.column_name as foreign_column_name
from information_schema.table_constraints tc
left join information_schema.key_column_usage kcu
  on kcu.constraint_schema = tc.constraint_schema
 and kcu.constraint_name = tc.constraint_name
left join information_schema.constraint_column_usage ccu
  on ccu.constraint_schema = tc.constraint_schema
 and ccu.constraint_name = tc.constraint_name
where tc.table_schema = 'public'
  and tc.table_name in (
    'projects1_orders',
    'projects1_staff',
    'projects1_order_assignments',
    'projects1_order_events',
    'projects1_ops_settings',
    'projects1_ops_settings_events',
    'projects1_pricing_config',
    'projects1_cleaning_room_plans',
    'projects1_massage_prices'
  )
  and tc.constraint_type in ('PRIMARY KEY', 'FOREIGN KEY')
order by tc.table_name, tc.constraint_type, tc.constraint_name, kcu.ordinal_position;

-- orders.id must be PRIMARY KEY before A can add FKs from assignments/events
select exists (
  select 1
  from information_schema.table_constraints tc
  join information_schema.key_column_usage kcu
    on kcu.constraint_schema = tc.constraint_schema
   and kcu.constraint_name = tc.constraint_name
  where tc.table_schema = 'public'
    and tc.table_name = 'projects1_orders'
    and tc.constraint_type = 'PRIMARY KEY'
    and kcu.column_name = 'id'
) as orders_id_is_primary_key;

-- N) Table privileges for anon / authenticated / service_role / postgres
select grantee,
       table_name,
       string_agg(privilege_type, ', ' order by privilege_type) as privileges
from information_schema.role_table_grants
where table_schema = 'public'
  and table_name in (
    'projects1_orders',
    'projects1_pricing_config',
    'projects1_staff',
    'projects1_order_assignments',
    'projects1_order_events',
    'projects1_ops_settings',
    'projects1_ops_settings_events'
  )
  and grantee in ('anon', 'authenticated', 'service_role', 'postgres')
group by grantee, table_name
order by table_name, grantee;

-- O) RPC EXECUTE privileges (Ops + activate helpers)
select routine_name as function_name,
       grantee,
       privilege_type
from information_schema.routine_privileges
where specific_schema = 'public'
  and routine_name in (
    'projects1_activate_ops_settings',
    'projects1_activate_pricing_config',
    'projects1_ops_transition_status',
    'projects1_ops_reschedule',
    'projects1_ops_set_quote',
    'projects1_ops_assign_staff',
    'projects1_ops_order_duration_minutes',
    'projects1_ops_local_to_tstz',
    'projects1_ops_lock_staff_ids',
    'projects1_ops_windows_overlap',
    'projects1_ops_assert_no_staff_overlap',
    'projects1_ops_order_if_deduped'
  )
  and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC', 'postgres')
order by routine_name, grantee;
