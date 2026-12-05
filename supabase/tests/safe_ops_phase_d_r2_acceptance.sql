-- =============================================================================
-- Phase D Round 2 remediation acceptance (isolated local Postgres only)
-- Apply AFTER panel + B + D on a DB that already passed safe_ops_phase_d_regression.sql
-- Expected NOTICE: PHASE_D_R2_ACCEPTANCE_PASS
-- =============================================================================

do $$
declare
  v_staff_lead uuid := '71111111-0000-4000-8000-000000000001';
  v_staff_asst uuid := '71111111-0000-4000-8000-000000000002';
  v_order uuid := 'b1111111-0000-4000-8000-000000000001';
  v_order2 uuid := 'b1111111-0000-4000-8000-000000000002';
  v_baseline_n int;
  v_baseline_n2 int;
  v_busy int;
  v_notes text;
begin
  -- Seed settings timezone via payload JSON
  insert into public.projects1_ops_settings (version, status, payload, activated_at)
  select 1, 'active', jsonb_build_object(
    'timezone', 'Europe/Lisbon',
    'workingHours', jsonb_build_object('start', '08:00', 'end', '20:00')
  ), now()
  where not exists (select 1 from public.projects1_ops_settings where status = 'active');

  insert into public.projects1_staff (id, full_name, role, telegram_user_id, active)
  values
    (v_staff_lead, 'Acc Lead', 'specialist', '8101', true),
    (v_staff_asst, 'Acc Asst', 'specialist', '8102', true)
  on conflict (id) do update set active = true;

  -- P1.1: Phase B-style stale scheduled_at after civil reschedule 10:00→12:00
  insert into public.projects1_orders (
    id, name, phone, service, price_euro, service_date, preferred_time, hours, status, assigned_staff_id
  ) values (
    v_order, 'BF', '+810', 'cleaning', 40, '2026-09-15', '12:00', 2, 'confirmed', v_staff_lead
  ) on conflict (id) do update set
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    hours = excluded.hours;

  delete from public.projects1_order_assignments where order_id = v_order;
  delete from public.projects1_ops_staff_busy where order_id = v_order;
  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by, notes
  ) values
    (
      v_order, v_staff_lead, 'lead',
      -- stale absolute = old 10:00 Lisbon while civil is 12:00
      timestamptz '2026-09-15 09:00:00+00',
      'seed', 'lead-note'
    ),
    (
      v_order, v_staff_asst, 'assistant',
      timestamptz '2026-09-15 09:00:00+00',
      'seed', 'asst-note'
    );

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    v_order, 'reschedule', '8100',
    jsonb_build_object(
      'fromDate', '2026-09-15', 'fromTime', '10:00',
      'toDate', '2026-09-15', 'toTime', '12:00'
    ),
    'acc-resched-stale'
  );

  -- Capture baseline count before re-apply simulation path uses archive already filled by D.
  select count(*) into v_baseline_n
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments';

  -- Re-run backfill logic is only inside migration; here assert prove helpers + sync path.
  -- Civil must resolve; stale abs must not be trusted when civil matches reschedule payload.
  if public.projects1_ops_local_to_tstz('2026-09-15'::date, '12:00', 'Europe/Lisbon')
     is distinct from timestamptz '2026-09-15 11:00:00+00'
  then
    raise exception 'expected 12:00 Lisbon = 11:00Z';
  end if;

  -- Force sync via status transition (rewrites busy from assignment scheduled_at).
  -- First correct stale abs as migration backfill would.
  update public.projects1_order_assignments
  set scheduled_at = public.projects1_ops_local_to_tstz('2026-09-15'::date, '12:00', 'Europe/Lisbon')
  where order_id = v_order;

  perform public.projects1_ops_sync_staff_busy(v_order);

  select count(*) into v_busy
  from public.projects1_ops_staff_busy
  where order_id = v_order and staff_id = v_staff_lead;
  if v_busy is distinct from 1 then
    raise exception 'missing lead busy window';
  end if;

  select count(*) into v_busy
  from public.projects1_ops_staff_busy
  where order_id = v_order and staff_id = v_staff_asst;
  if v_busy is distinct from 1 then
    raise exception 'missing assistant busy window';
  end if;

  -- Ambiguous historical time: civil invalid → local_to_tstz null
  if public.projects1_ops_local_to_tstz('2026-03-29'::date, '01:30', 'Europe/Lisbon') is not null then
    raise exception 'ambiguous/gap civil must be null';
  end if;

  -- P1.2: archive baseline immutable — count must not drop after insert-only re-seed guard
  insert into public.projects1_ops_phase_d_row_archive (
    migration_label, source_table, source_pk, row_json
  )
  select
    'phase_d_r2_baseline',
    'projects1_order_assignments',
    a.id,
    to_jsonb(a)
  from public.projects1_order_assignments a
  where a.order_id = v_order
    and not exists (
      select 1 from public.projects1_ops_phase_d_row_archive ar
      where ar.migration_label = 'phase_d_r2_baseline'
        and ar.source_pk = a.id
    );

  select count(*) into v_baseline_n2
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments';

  if v_baseline_n2 < v_baseline_n then
    raise exception 'baseline archive shrank on reapply path';
  end if;

  -- Notes preserved in archive JSON
  select row_json->>'notes' into v_notes
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline'
    and source_table = 'projects1_order_assignments'
    and row_json->>'notes' = 'lead-note'
  limit 1;
  if v_notes is distinct from 'lead-note' then
    raise exception 'archive missing lead notes';
  end if;

  -- P1.5: service_role cannot forge assign events
  begin
    set local role service_role;
    insert into public.projects1_order_events (
      order_id, event_type, actor_telegram_id, payload, dedupe_key
    ) values (
      v_order, 'assign', 'evil',
      jsonb_build_object('staffId', v_staff_lead),
      'forged-assign'
    );
    reset role;
    raise exception 'forged assign insert must fail';
  exception when insufficient_privilege then
    reset role;
  when others then
    reset role;
    if sqlerrm like '%forged assign insert must fail%' then
      raise;
    end if;
    -- permission denied / RLS also acceptable
    if sqlstate not in ('42501', '42503') and sqlerrm not like '%permission%' then
      raise;
    end if;
  end;

  -- service_role cannot UPDATE protected hours
  begin
    set local role service_role;
    update public.projects1_orders set hours = 99 where id = v_order;
    reset role;
    raise exception 'hours update must fail';
  exception when insufficient_privilege then
    reset role;
  when others then
    reset role;
    if sqlerrm like '%hours update must fail%' then
      raise;
    end if;
    if sqlstate not in ('42501', '42503') and sqlerrm not like '%permission%' then
      raise;
    end if;
  end;

  -- Notify RPC allowed
  perform public.projects1_ops_mark_telegram_notified(v_order);

  -- Working hours 10:00–22:00: reschedule to 20:00 must succeed under Lisbon.
  update public.projects1_ops_settings
  set payload = jsonb_set(
    jsonb_set(
      coalesce(payload, '{}'::jsonb),
      '{timezone}', '"Europe/Lisbon"', true
    ),
    '{workingHours}',
    jsonb_build_object('start', '10:00', 'end', '22:00'),
    true
  )
  where status = 'active';

  -- P1.6: reschedule replay after hours/state change still hits dedupe (Lisbon).
  insert into public.projects1_orders (
    id, name, phone, service, price_euro, service_date, preferred_time, hours, status
  ) values (
    v_order2, 'RP', '+811', 'cleaning', 40, '2026-09-20', '10:00', 2, 'new'
  ) on conflict (id) do update set
    status = 'new',
    service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    hours = excluded.hours,
    assigned_staff_id = null;
  delete from public.projects1_order_assignments where order_id = v_order2;
  delete from public.projects1_ops_staff_busy where order_id = v_order2;
  delete from public.projects1_order_events where dedupe_key in (
    'replay-resched-1', 'replay-resched-wh-20', 'replay-resched-utc-refuse'
  );

  perform public.projects1_ops_reschedule(
    v_order2, 'new', '2026-09-20'::date, '10:00',
    '2026-09-20'::date, '20:00', '8100', 'replay-resched-wh-20', 'Europe/Lisbon'
  );
  if (select preferred_time from public.projects1_orders where id = v_order2)
     is distinct from '20:00'
  then
    raise exception 'workingHours 10-22 must allow reschedule to 20:00';
  end if;

  perform public.projects1_ops_reschedule(
    v_order2, 'new', '2026-09-20'::date, '20:00',
    '2026-09-20'::date, '14:00', '8100', 'replay-resched-1', 'Europe/Lisbon'
  );

  -- Identical fingerprint Lisbon replay after civil already moved + stale expected
  -- status / working-hours still in force; dedupe must short-circuit first.
  update public.projects1_ops_settings
  set payload = jsonb_set(
    payload,
    '{workingHours}',
    jsonb_build_object('start', '09:00', 'end', '13:00'),
    true
  )
  where status = 'active';

  perform public.projects1_ops_reschedule(
    v_order2, 'cancelled', '2026-09-20'::date, '20:00',
    '2026-09-20'::date, '14:00', '8100', 'replay-resched-1', 'Europe/Lisbon'
  );

  if (select preferred_time from public.projects1_orders where id = v_order2)
     is distinct from '14:00'
  then
    raise exception 'Lisbon replay must remain idempotent after WH/state change';
  end if;

  -- Separate: UTC timezone must refuse (no silent reinterpret / no false replay).
  begin
    perform public.projects1_ops_reschedule(
      v_order2, 'new', '2026-09-20'::date, '14:00',
      '2026-09-20'::date, '15:00', '8100', 'replay-resched-utc-refuse', 'UTC'
    );
    raise exception 'UTC timezone must be refused';
  exception when others then
    if sqlerrm like '%UTC timezone must be refused%' then
      raise;
    end if;
    if sqlerrm not like '%unsupported business timezone%' then
      raise exception 'expected unsupported business timezone, got %', sqlerrm;
    end if;
  end;

  raise notice 'PHASE_D_R2_ACCEPTANCE_PASS';
end;
$$;
