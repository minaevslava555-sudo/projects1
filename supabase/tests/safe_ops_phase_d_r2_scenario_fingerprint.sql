-- Expanded atomicity fingerprint for migration-correctness scenarios (read-only).
-- Works on A+B (no D tables), after D, and after busy TABLE drop.
-- Distinguishes SQL NULL from empty string via <null> / <empty> sentinels.
-- ACL probes use effective privileges; busy ACL skipped when table missing.

create or replace function pg_temp.phase_d_fp_nulltext(p text)
returns text
language sql
immutable
as $$
  select case
    when p is null then '<null>'
    when p = '' then '<empty>'
    else p
  end;
$$;

create or replace function pg_temp.phase_d_fp_archive()
returns text
language plpgsql
stable
as $$
declare
  v text;
begin
  if to_regclass('public.projects1_ops_phase_d_row_archive') is null then
    return '<table-missing>';
  end if;
  select coalesce(md5(string_agg(
    source_table || ':' || coalesce(source_pk::text, '<null>') || ':' || md5(coalesce(row_json::text, '<null>')),
    '|' order by source_table, coalesce(source_pk::text, '')
  )), md5(''))
  into v
  from public.projects1_ops_phase_d_row_archive;
  return v;
end;
$$;

create or replace function pg_temp.phase_d_fp_busy()
returns text
language plpgsql
stable
as $$
declare
  v text;
begin
  if to_regclass('public.projects1_ops_staff_busy') is null then
    return '<table-missing>';
  end if;
  select coalesce(md5(string_agg(
    order_id::text || ':' || staff_id::text || ':' || during::text,
    '|' order by order_id::text, staff_id::text
  )), md5(''))
  into v
  from public.projects1_ops_staff_busy;
  return v;
end;
$$;

create or replace function pg_temp.phase_d_fp_busy_acl()
returns text
language plpgsql
stable
as $$
begin
  if to_regclass('public.projects1_ops_staff_busy') is null then
    return '<table-missing>';
  end if;
  return md5(concat_ws('|',
    has_table_privilege('service_role', 'public.projects1_ops_staff_busy', 'SELECT')::text,
    has_table_privilege('service_role', 'public.projects1_ops_staff_busy', 'INSERT')::text,
    has_table_privilege('service_role', 'public.projects1_ops_staff_busy', 'UPDATE')::text,
    has_table_privilege('service_role', 'public.projects1_ops_staff_busy', 'TRIGGER')::text,
    has_table_privilege('anon', 'public.projects1_ops_staff_busy', 'SELECT')::text,
    has_table_privilege('authenticated', 'public.projects1_ops_staff_busy', 'SELECT')::text
  ));
end;
$$;

select 'archive' as kind, pg_temp.phase_d_fp_archive() as fp

union all

select 'busy', pg_temp.phase_d_fp_busy()

union all

select 'assignments',
  coalesce(md5(string_agg(
    id::text || ':' || order_id::text || ':' || staff_id::text || ':' || role
      || ':' || pg_temp.phase_d_fp_nulltext(scheduled_at::text)
      || ':' || pg_temp.phase_d_fp_nulltext(created_at::text)
      || ':' || pg_temp.phase_d_fp_nulltext(notes)
      || ':' || pg_temp.phase_d_fp_nulltext(created_by),
    '|' order by id::text
  )), md5(''))
from public.projects1_order_assignments

union all

select 'orders',
  coalesce(md5(string_agg(
    id::text || ':' || status
      || ':' || pg_temp.phase_d_fp_nulltext(assigned_staff_id::text)
      || ':' || pg_temp.phase_d_fp_nulltext(service_date::text)
      || ':' || pg_temp.phase_d_fp_nulltext(preferred_time)
      || ':' || pg_temp.phase_d_fp_nulltext(hours::text)
      || ':' || pg_temp.phase_d_fp_nulltext(massage_minutes::text)
      || ':' || pg_temp.phase_d_fp_nulltext(pricing_snapshot::text)
      || ':' || pg_temp.phase_d_fp_nulltext(telegram_notified_at::text),
    '|' order by id::text
  )), md5(''))
from public.projects1_orders

union all

select 'events',
  coalesce(md5(string_agg(
    id::text || ':' || order_id::text || ':' || event_type
      || ':' || pg_temp.phase_d_fp_nulltext(dedupe_key)
      || ':' || md5(pg_temp.phase_d_fp_nulltext(payload::text)),
    '|' order by id::text
  )), md5(''))
from public.projects1_order_events

union all

select 'busy_regclass',
  coalesce(to_regclass('public.projects1_ops_staff_busy')::text, '<missing>')

union all

select 'acl_busy_service', pg_temp.phase_d_fp_busy_acl()

union all

select 'acl_rpc_browser',
  coalesce(md5(string_agg(line, '|' order by line)), md5(''))
from (
  select p.proname || ':anon:' || has_function_privilege('anon', p.oid, 'EXECUTE')::text as line
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in (
      'projects1_ops_transition_status',
      'projects1_ops_reschedule',
      'projects1_ops_assign_staff',
      'projects1_ops_sync_staff_busy',
      'projects1_ops_set_quote'
    )
  union all
  select p.proname || ':authenticated:' || has_function_privilege('authenticated', p.oid, 'EXECUTE')::text
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.proname in (
      'projects1_ops_transition_status',
      'projects1_ops_reschedule',
      'projects1_ops_assign_staff',
      'projects1_ops_sync_staff_busy',
      'projects1_ops_set_quote'
    )
) s;
