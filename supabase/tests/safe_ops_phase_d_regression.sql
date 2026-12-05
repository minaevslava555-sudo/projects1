-- =============================================================================
-- HAVENLY Phase D regression harness (local isolated Postgres only)
-- Does NOT connect to Supabase TEST/PROD.
--
-- Prerequisites: empty database with pgcrypto (gen_random_uuid) + A then B SQL
-- applied, then safe_ops_phase_d_migration.sql.
--
-- Expected: script completes with NOTICE 'PHASE_D_REGRESSION_PASS'
-- =============================================================================

do $$
declare
  v_staff_a uuid;
  v_staff_b uuid;
  v_order uuid;
  v_order2 uuid;
  v_dur integer;
  v_ts timestamptz;
  v_json jsonb;
  v_lead_count integer;
  v_spec_count integer;
  v_ka1 integer;
  v_ka2 integer;
  v_kb1 integer;
  v_kb2 integer;
  v_ua uuid := '7fffffff-0000-4000-8000-000000000001';
  v_ub uuid := '80000000-0000-4000-8000-000000000002';
begin
  -- Duration: cleaning v1 visit vs person-hours
  v_dur := public.projects1_ops_order_duration_minutes(
    null, null,
    jsonb_build_object(
      'billablePersonMinutes', 420,
      'estimatedVisitMinutes', 210
    )
  );
  if v_dur is distinct from 210 then
    raise exception 'expected estimatedVisitMinutes=210 got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, null,
    jsonb_build_object('billablePersonMinutes', 420, 'billableHours', 7)
  );
  if v_dur is not null then
    raise exception 'person-hours-only must fail closed';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    8, null,
    jsonb_build_object(
      'billablePersonMinutes', 480,
      'estimatedVisitMinutes', null
    )
  );
  if v_dur is not null then
    raise exception 'null estimatedVisitMinutes + person-hours must not use hours';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(2, null, null);
  if v_dur is distinct from 120 then
    raise exception 'legacy hours visit duration expected 120 got %', v_dur;
  end if;

  -- Round-before-max parity with TypeScript (1440.25 → 1440, not massage fallback).
  v_dur := public.projects1_ops_order_duration_minutes(
    null, 60, jsonb_build_object('totalSessionMinutes', 1440.25)
  );
  if v_dur is distinct from 1440 then
    raise exception 'totalSessionMinutes 1440.25 expected 1440 got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, 60, jsonb_build_object('totalSessionMinutes', 1440.5)
  );
  if v_dur is not null then
    raise exception 'totalSessionMinutes 1440.5 must not fall through to massage, got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, jsonb_build_object('totalSessionMinutes', 1440)
  );
  if v_dur is distinct from 1440 then
    raise exception 'exact max totalSessionMinutes expected 1440 got %', v_dur;
  end if;

  -- NaN alone → null. NaN + massage_minutes=60 → 60 (TS fall-through parity).
  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, '{"totalSessionMinutes":"NaN"}'::jsonb
  );
  if v_dur is not null then
    raise exception 'NaN duration must be null';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, 60, '{"totalSessionMinutes":"NaN"}'::jsonb
  );
  if v_dur is distinct from 60 then
    raise exception 'NaN totalSessionMinutes with massage=60 expected 60 got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, '{"totalSessionMinutes":"Infinity"}'::jsonb
  );
  if v_dur is not null then
    raise exception 'Infinity duration must be null';
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, 60, jsonb_build_object('totalSessionMinutes', 1e15)
  );
  if v_dur is not null then
    raise exception 'huge finite totalSessionMinutes must not overflow/fallback, got %', v_dur;
  end if;

  -- Huge snapshot.hours must fail before multiply/cast (not fall through).
  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, jsonb_build_object('hours', 1e15)
  );
  if v_dur is not null then
    raise exception 'huge snapshot.hours must be null, got %', v_dur;
  end if;

  -- 0.5/60 hours must never return 0 minutes (post-round 1..max check).
  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, jsonb_build_object('hours', 0.5 / 60.0)
  );
  if v_dur is not distinct from 0 then
    raise exception 'hours 0.5/60 must not return 0 minutes';
  end if;
  if v_dur is not null and (v_dur < 1 or v_dur > 1440) then
    raise exception 'hours 0.5/60 out of allowed range got %', v_dur;
  end if;

  -- massage_minutes out of range must NOT fall through to hours (TS parity).
  v_dur := public.projects1_ops_order_duration_minutes(1, 1441, null);
  if v_dur is not null then
    raise exception 'massage_minutes=1441 with hours=1 must be null, got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(null, null, null);
  if v_dur is not null then
    raise exception 'all-null duration must be null';
  end if;

  -- Timezone / DST round-trip (Europe/Lisbon)
  v_ts := public.projects1_ops_local_to_tstz('2026-01-15'::date, '10:00', 'Europe/Lisbon');
  if v_ts is distinct from timestamptz '2026-01-15 10:00:00+00' then
    raise exception 'winter Lisbon mismatch %', v_ts;
  end if;
  v_ts := public.projects1_ops_local_to_tstz('2026-07-15'::date, '10:00', 'Europe/Lisbon');
  if v_ts is distinct from timestamptz '2026-07-15 10:00:00+01' then
    raise exception 'summer Lisbon mismatch %', v_ts;
  end if;
  if public.projects1_ops_local_to_tstz('2026-07-15'::date, '24:00', 'Europe/Lisbon') is not null then
    raise exception '24:00 must be rejected';
  end if;
  -- Autumn ambiguous fold (2026-10-25 01:30) and spring gap (2026-03-29 01:30)
  if public.projects1_ops_local_to_tstz('2026-10-25'::date, '01:30', 'Europe/Lisbon') is not null then
    raise exception 'ambiguous autumn Lisbon time must be rejected';
  end if;
  if public.projects1_ops_local_to_tstz('2026-03-29'::date, '01:30', 'Europe/Lisbon') is not null then
    raise exception 'spring gap Lisbon time must be rejected';
  end if;

  insert into public.projects1_staff (full_name, role, telegram_user_id, active)
  values ('Reg A', 'specialist', '1001', true)
  returning id into v_staff_a;
  insert into public.projects1_staff (full_name, role, telegram_user_id, active)
  values ('Reg B', 'specialist', '1002', true)
  returning id into v_staff_b;

  insert into public.projects1_orders (
    name, phone, service, price_euro, service_date, preferred_time, hours, status
  ) values (
    'Reg', '+100', 'cleaning', 40, '2026-08-01', '10:00', 2, 'new'
  ) returning id into v_order;

  insert into public.projects1_orders (
    name, phone, service, price_euro, service_date, preferred_time, status,
    pricing_snapshot, assigned_staff_id
  ) values (
    'Incomplete', '+101', 'cleaning', 40, '2026-08-01', null, 'confirmed',
    jsonb_build_object('billablePersonMinutes', 300),
    v_staff_a
  ) returning id into v_order2;

  -- Active incomplete peer → fail closed (must not silently ignore)
  begin
    perform public.projects1_ops_assign_staff(
      v_order, v_staff_a, 'new', null, '9001',
      'assign-reg-incomplete', null, 'Europe/Lisbon', '2026-08-01'::date, '10:00'
    );
    raise exception 'incomplete peer must fail closed';
  exception when others then
    if sqlerrm not like '%duration unknown%'
       and sqlerrm not like '%schedule incomplete%'
    then
      raise;
    end if;
  end;

  -- Clear incomplete assignment so later assigns can proceed
  update public.projects1_orders
  set assigned_staff_id = null, status = 'cancelled'
  where id = v_order2;

  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_a, 'new', null, '9001',
    'assign-reg-1', null, 'Europe/Lisbon', '2026-08-01'::date, '10:00'
  );
  if (v_json->>'assigned_staff_id')::uuid is distinct from v_staff_a then
    raise exception 'assign failed';
  end if;

  -- Multi-worker: keep specialist B while lead moves A → B → A
  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by
  ) values (
    v_order, v_staff_b, 'specialist', now(), 'seed'
  );

  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_b, 'new', v_staff_a, '9001',
    'assign-reg-2', null, 'Europe/Lisbon', '2026-08-01'::date, '10:00'
  );

  select count(*) into v_lead_count
  from public.projects1_order_assignments
  where order_id = v_order and role = 'lead';
  if v_lead_count is distinct from 1 then
    raise exception 'expected single lead after reassign, got %', v_lead_count;
  end if;
  if exists (
    select 1 from public.projects1_order_assignments
    where order_id = v_order and role = 'lead' and staff_id = v_staff_a
  ) then
    raise exception 'stale lead for previous staff remained';
  end if;

  -- staff_b is lead (was specialist, upserted to lead). Add specialist A, then
  -- reassign lead back to A — specialist B must remain.
  insert into public.projects1_order_assignments (
    order_id, staff_id, role, scheduled_at, created_by
  ) values (
    v_order, v_staff_a, 'specialist', now(), 'seed'
  )
  on conflict (order_id, staff_id) do update
  set role = 'specialist';

  -- After upsert above, staff_b may still be lead; staff_a specialist.
  -- Promote B back to specialist helper before lead swap to A:
  update public.projects1_order_assignments
  set role = 'specialist'
  where order_id = v_order and staff_id = v_staff_b;

  update public.projects1_orders
  set assigned_staff_id = v_staff_b
  where id = v_order;

  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_a, 'new', v_staff_b, '9001',
    'assign-reg-3', null, 'Europe/Lisbon', '2026-08-01'::date, '10:00'
  );

  select count(*) into v_spec_count
  from public.projects1_order_assignments
  where order_id = v_order and role = 'specialist' and staff_id = v_staff_b;
  if v_spec_count is distinct from 1 then
    raise exception 'specialist multi-worker row for B was dropped';
  end if;

  -- Dedupe reconcile same key (full B fingerprint, including previousStaffId)
  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_a, 'new', v_staff_b, '9001',
    'assign-reg-3', null, 'Europe/Lisbon', '2026-08-01'::date, '10:00'
  );

  begin
    perform public.projects1_ops_set_quote(
      v_order, 'new', null, 'NaN'::numeric, '9001', 'quote-nan'
    );
    raise exception 'NaN quote must fail';
  exception when others then
    if sqlerrm not like '%invalid quote%' then
      raise;
    end if;
  end;

  begin
    perform public.projects1_ops_set_quote(
      v_order, 'new', null, 'Infinity'::numeric, '9001', 'quote-inf'
    );
    raise exception 'Infinity quote must fail';
  exception when others then
    if sqlerrm not like '%invalid quote%' then
      raise;
    end if;
  end;

  -- Unassigned reschedule still validates civil time
  update public.projects1_orders
  set assigned_staff_id = null
  where id = v_order;
  delete from public.projects1_order_assignments where order_id = v_order;

  begin
    perform public.projects1_ops_reschedule(
      v_order, 'new', '2026-08-01'::date, '10:00',
      '2026-08-02'::date, '24:00', '9001', 'resched-bad', 'Europe/Lisbon'
    );
    raise exception 'invalid reschedule time must fail';
  exception when others then
    if sqlerrm not like '%invalid schedule%' then
      raise;
    end if;
  end;

  v_json := public.projects1_ops_reschedule(
    v_order, 'new', '2026-08-01'::date, '10:00',
    '2026-08-02'::date, '11:00', '9001', 'resched-ok', 'Europe/Lisbon'
  );
  if (v_json->>'preferred_time') is distinct from '11:00' then
    raise exception 'reschedule unassigned failed';
  end if;

  -- done order must not block
  update public.projects1_orders
  set status = 'done', assigned_staff_id = v_staff_a, service_date = '2026-08-02',
      preferred_time = '11:00', hours = 2
  where id = v_order2;

  insert into public.projects1_orders (
    name, phone, service, price_euro, service_date, preferred_time, hours, status
  ) values (
    'Reg3', '+102', 'cleaning', 40, '2026-08-02', '11:00', 2, 'new'
  ) returning id into v_order;

  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_a, 'new', null, '9001',
    'assign-over-done', null, 'Europe/Lisbon', '2026-08-02'::date, '11:00'
  );

  -- Round 2: DST unambiguous accepts
  if public.projects1_ops_local_to_tstz('2026-10-25'::date, '00:30', 'Europe/Lisbon') is null then
    raise exception 'autumn 00:30 must be accepted';
  end if;
  if public.projects1_ops_local_to_tstz('2026-10-25'::date, '02:30', 'Europe/Lisbon') is null then
    raise exception 'autumn 02:30 must be accepted';
  end if;
  if public.projects1_ops_local_to_tstz('2026-03-29'::date, '00:30', 'Europe/Lisbon') is null then
    raise exception 'spring 00:30 must be accepted';
  end if;
  if public.projects1_ops_local_to_tstz('2026-03-29'::date, '02:30', 'Europe/Lisbon') is null then
    raise exception 'spring 02:30 must be accepted';
  end if;

  -- Round 2: duration round-to-zero rejected
  if public.projects1_ops_order_duration_minutes(
    null, null, jsonb_build_object('totalSessionMinutes', 0.4)
  ) is not null then
    raise exception '0.4 minutes must round-reject';
  end if;

  -- Round 2: quote normalize vectors
  if public.projects1_ops_normalize_quote(0.0049) is not null then
    raise exception 'quote 0.0049 must reject';
  end if;
  if public.projects1_ops_normalize_quote(0.005) is distinct from 0.01 then
    raise exception 'quote 0.005 must become 0.01';
  end if;
  if public.projects1_ops_normalize_quote(1.005) is distinct from 1.01 then
    raise exception 'quote 1.005 must become 1.01';
  end if;
  if public.projects1_ops_normalize_quote(999999.995) is distinct from 1000000 then
    raise exception 'quote 999999.995 must become 1000000';
  end if;
  if public.projects1_ops_normalize_quote(1000000.001) is not null then
    raise exception 'quote 1000000.001 must reject';
  end if;

  -- Round 2: busy finite CHECKs
  begin
    insert into public.projects1_ops_staff_busy (order_id, staff_id, during)
    values (v_order, v_staff_b, 'empty'::tstzrange);
    raise exception 'empty busy range must fail';
  exception when check_violation then
    null;
  end;
  begin
    insert into public.projects1_ops_staff_busy (order_id, staff_id, during)
    values (v_order, v_staff_b, tstzrange(null, timestamptz '2026-01-01', '[)'));
    raise exception 'unbounded busy must fail';
  exception when check_violation or not_null_violation or data_exception then
    null;
  end;

  -- Round 2: isolation guard
  begin
    perform set_config('transaction_isolation', 'repeatable read', true);
  exception when others then
    null; -- cannot change mid-txn; covered by concurrent harness on fresh txn
  end;

  -- Round 2: Phase B payload identity — identical assign hit (full fingerprint)
  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    v_order, 'assign', '9001',
    jsonb_build_object('staffId', v_staff_a, 'staffName', 'Reg A', 'previousStaffId', null),
    'b-assign-identity'
  );
  v_json := public.projects1_ops_order_if_deduped(
    v_order, 'b-assign-identity', 'assign',
    jsonb_build_object('staffId', v_staff_a, 'previousStaffId', null)
  );
  if v_json is null then
    raise exception 'identical B assign payload must hit';
  end if;

  begin
    perform public.projects1_ops_order_if_deduped(
      v_order, 'b-assign-identity', 'assign',
      jsonb_build_object('staffId', v_staff_a)
    );
    raise exception 'missing previousStaffId must fail-closed';
  exception when others then
    if SQLERRM not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  begin
    perform public.projects1_ops_order_if_deduped(
      v_order, 'b-assign-identity', 'assign',
      jsonb_build_object('staffId', v_staff_b, 'previousStaffId', null)
    );
    raise exception 'B assign different staff must conflict';
  exception when others then
    if SQLERRM not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  begin
    perform public.projects1_ops_order_if_deduped(
      v_order, 'b-assign-identity', 'assign',
      jsonb_build_object('staffId', v_staff_a, 'previousStaffId', v_staff_b)
    );
    raise exception 'changed previousStaffId must conflict';
  exception when others then
    if SQLERRM not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  begin
    perform public.projects1_ops_order_if_deduped(
      v_order, 'b-assign-identity', 'assign', '{}'::jsonb
    );
    raise exception 'empty fingerprint must fail-closed';
  exception when others then
    if SQLERRM not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  insert into public.projects1_order_events (
    order_id, event_type, actor_telegram_id, payload, dedupe_key
  ) values (
    v_order, 'reschedule', '9001',
    jsonb_build_object(
      'fromDate', '2026-08-01',
      'fromTime', '10:00',
      'toDate', '2026-08-02',
      'toTime', '11:00'
    ),
    'b-resched-identity'
  );
  v_json := public.projects1_ops_order_if_deduped(
    v_order, 'b-resched-identity', 'reschedule',
    jsonb_build_object(
      'fromDate', '2026-08-01',
      'fromTime', '10:00',
      'toDate', '2026-08-02',
      'toTime', '11:00'
    )
  );
  if v_json is null then
    raise exception 'identical B reschedule payload must hit';
  end if;

  begin
    perform public.projects1_ops_order_if_deduped(
      v_order, 'b-resched-identity', 'reschedule',
      jsonb_build_object(
        'fromDate', '2026-08-01',
        'fromTime', '09:00',
        'toDate', '2026-08-02',
        'toTime', '11:00'
      )
    );
    raise exception 'changed fromTime must conflict';
  exception when others then
    if SQLERRM not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  -- Round 2: lock key inversion fixtures (UUID order ≠ key order)
  select k1, k2 into v_ka1, v_ka2 from public.projects1_ops_uuid_lock_keys(v_ua);
  select k1, k2 into v_kb1, v_kb2 from public.projects1_ops_uuid_lock_keys(v_ub);
  if v_ua::text >= v_ub::text then
    raise exception 'fixture UUID order broken';
  end if;
  if not (v_kb1 < v_ka1 or (v_kb1 = v_ka1 and v_kb2 < v_ka2)) then
    raise exception 'fixture key order must invert UUID order';
  end if;

  raise notice 'PHASE_D_REGRESSION_PASS';
end;
$$;

-- -----------------------------------------------------------------------------
-- Post-D ACL invariant (read-only). Does NOT re-grant / re-revoke / re-strip.
-- Forbidden table privileges after real safe_ops_phase_d_migration.sql apply
-- must be absent for service_role + browser roles (incl. PG17 MAINTAIN).
-- Defect proof (old D leaves MAINTAIN) and inherited MAINTAIN abort require
-- re-applying the migration file — see scenario_11 + manual runbook.
-- -----------------------------------------------------------------------------
do $$
declare
  v_role text;
  v_rel text;
  v_reg text;
begin
  if to_regclass('public.projects1_ops_staff_busy') is null then
    raise notice 'PHASE_D_REGRESSION_ACL_INVARIANT_SKIP (pre-D)';
    return;
  end if;

  foreach v_role in array array['service_role', 'anon', 'authenticated', 'public']
  loop
    if v_role <> 'public' and not exists (select 1 from pg_roles where rolname = v_role) then
      continue;
    end if;

    if has_table_privilege(v_role, 'public.projects1_orders', 'DELETE')
       or has_table_privilege(v_role, 'public.projects1_orders', 'TRUNCATE')
       or has_table_privilege(v_role, 'public.projects1_orders', 'REFERENCES')
       or has_table_privilege(v_role, 'public.projects1_orders', 'TRIGGER')
       or has_table_privilege(v_role, 'public.projects1_orders', 'MAINTAIN')
    then
      raise exception
        'regression ACL invariant: % still has forbidden privilege on projects1_orders',
        v_role;
    end if;
  end loop;

  foreach v_rel in array array[
    'projects1_ops_staff_busy',
    'projects1_ops_phase_d_row_archive',
    'projects1_order_assignments',
    'projects1_order_events'
  ]
  loop
    v_reg := format('public.%I', v_rel);
    foreach v_role in array array['service_role', 'anon', 'authenticated', 'public']
    loop
      if v_role <> 'public' and not exists (select 1 from pg_roles where rolname = v_role) then
        continue;
      end if;
      if has_table_privilege(v_role, v_reg, 'INSERT')
         or has_table_privilege(v_role, v_reg, 'UPDATE')
         or has_table_privilege(v_role, v_reg, 'DELETE')
         or has_table_privilege(v_role, v_reg, 'TRUNCATE')
         or has_table_privilege(v_role, v_reg, 'REFERENCES')
         or has_table_privilege(v_role, v_reg, 'TRIGGER')
         or has_table_privilege(v_role, v_reg, 'MAINTAIN')
      then
        raise exception
          'regression ACL invariant: % still has forbidden privilege on %',
          v_role, v_rel;
      end if;
    end loop;
  end loop;

  -- Phase A contract matrix (exact required + forbidden).
  if not (
    has_table_privilege('service_role', 'public.projects1_staff', 'SELECT')
    and has_table_privilege('service_role', 'public.projects1_staff', 'INSERT')
    and has_table_privilege('service_role', 'public.projects1_staff', 'UPDATE')
    and has_table_privilege('service_role', 'public.projects1_staff', 'DELETE')
    and not has_table_privilege('service_role', 'public.projects1_staff', 'TRUNCATE')
    and not has_table_privilege('service_role', 'public.projects1_staff', 'REFERENCES')
    and not has_table_privilege('service_role', 'public.projects1_staff', 'TRIGGER')
    and not has_table_privilege('service_role', 'public.projects1_staff', 'MAINTAIN')
  ) then
    raise exception 'regression ACL invariant: projects1_staff contract mismatch';
  end if;

  if not (
    has_table_privilege('service_role', 'public.projects1_ops_settings', 'SELECT')
    and has_table_privilege('service_role', 'public.projects1_ops_settings', 'INSERT')
    and has_table_privilege('service_role', 'public.projects1_ops_settings', 'UPDATE')
    and has_table_privilege('service_role', 'public.projects1_ops_settings', 'DELETE')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings', 'TRUNCATE')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings', 'REFERENCES')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings', 'TRIGGER')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings', 'MAINTAIN')
  ) then
    raise exception 'regression ACL invariant: projects1_ops_settings contract mismatch';
  end if;

  if not (
    has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'SELECT')
    and has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'INSERT')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'UPDATE')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'DELETE')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'TRUNCATE')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'REFERENCES')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'TRIGGER')
    and not has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'MAINTAIN')
  ) then
    raise exception 'regression ACL invariant: projects1_ops_settings_events contract mismatch';
  end if;

  raise notice 'PHASE_D_REGRESSION_ACL_INVARIANT_PASS';
end;
$$;

-- Migration correctness negatives (ACL / busy invariant / D→D / concurrency)
-- must re-apply supabase/safe_ops_phase_d_migration.sql itself — not inline copies.
-- See: safe_ops_phase_d_r2_manual_runbook.md § "Migration correctness scenarios"
-- and setup files safe_ops_phase_d_r2_scenario_*.sql.
