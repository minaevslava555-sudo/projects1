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

  v_dur := public.projects1_ops_order_duration_minutes(2, null, null);
  if v_dur is distinct from 120 then
    raise exception 'legacy hours visit duration expected 120 got %', v_dur;
  end if;

  v_dur := public.projects1_ops_order_duration_minutes(
    null, null, jsonb_build_object('totalSessionMinutes', 'NaN'::numeric)
  );
  if v_dur is not null then
    raise exception 'NaN duration must be null';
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

  -- Dedupe reconcile same key
  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff_a, 'new', v_staff_a, '9001',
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

  raise notice 'PHASE_D_REGRESSION_PASS';
end;
$$;
