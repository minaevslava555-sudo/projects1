-- =============================================================================
-- HAVENLY Phase D concurrent / dedupe session checks (local isolated DB)
-- Run AFTER A→B→D on the drill database. Uses dblink-free single-session advice:
-- open TWO psql sessions and run the marked blocks nearly simultaneously.
--
-- Session A / Session B procedure is documented at the bottom as comments.
-- This file also contains single-session dedupe retry proofs.
-- =============================================================================

do $$
declare
  v_staff uuid;
  v_order uuid;
  v_json jsonb;
  v_events integer;
begin
  insert into public.projects1_staff (full_name, role, telegram_user_id, active)
  values ('Conc Staff', 'specialist', '7001', true)
  returning id into v_staff;

  insert into public.projects1_orders (
    name, phone, service, price_euro, service_date, preferred_time, hours, status
  ) values (
    'Conc', '+700', 'cleaning', 40, '2026-09-01', '10:00', 2, 'new'
  ) returning id into v_order;

  -- First assign (previousStaffId = null)
  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff, 'new', null, '8001',
    'conc-dedupe-1', null, 'Europe/Lisbon', '2026-09-01'::date, '10:00'
  );

  -- Identical replay MUST pass the original previousStaffId (null), not current.
  v_json := public.projects1_ops_assign_staff(
    v_order, v_staff, 'new', null, '8001',
    'conc-dedupe-1', null, 'Europe/Lisbon', '2026-09-01'::date, '10:00'
  );

  select count(*) into v_events
  from public.projects1_order_events
  where dedupe_key = 'conc-dedupe-1';
  if v_events is distinct from 1 then
    raise exception 'dedupe retry created % events, expected 1', v_events;
  end if;

  -- Negative: changed previousStaffId must conflict (fingerprint contract).
  begin
    perform public.projects1_ops_assign_staff(
      v_order, v_staff, 'new', v_staff, '8001',
      'conc-dedupe-1', null, 'Europe/Lisbon', '2026-09-01'::date, '10:00'
    );
    raise exception 'changed previousStaffId must fail';
  exception when others then
    if sqlerrm not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  insert into public.projects1_staff (full_name, role, telegram_user_id, active)
  values ('Conc Staff 2', 'specialist', '7002', true);

  begin
    perform public.projects1_ops_assign_staff(
      v_order,
      (select id from public.projects1_staff where telegram_user_id = '7002'),
      'new', null, '8001',
      'conc-dedupe-1', null, 'Europe/Lisbon', '2026-09-01'::date, '10:00'
    );
    raise exception 'dedupe key reuse with different staff must fail';
  exception when others then
    if sqlerrm not like '%dedupe key conflict%' then
      raise;
    end if;
  end;

  raise notice 'PHASE_D_CONCURRENT_SINGLE_SESSION_PASS';
end;
$$;

-- -----------------------------------------------------------------------------
-- TWO-SESSION overlap procedure (manual):
--
-- Collision fixtures (UUID text order ≠ advisory key order):
--   Staff A: 7fffffff-0000-4000-8000-000000000001
--   Staff B: 80000000-0000-4000-8000-000000000002
-- Verify: select * from projects1_ops_uuid_lock_keys(<each>);
-- Expect at least two distinct key pairs and inversion of UUID order.
--
-- Prepare (session 0):
--   create two orders same staff window; leave both unassigned with hours=2.
--
-- Session A:
--   begin;
--   select projects1_ops_assign_staff(<order1>, <staff>, 'new', null, 'a',
--     'overlap-a', null, 'Europe/Lisbon', <date>, <time>);
--   -- do not commit yet
--
-- Session B (started after A holds locks):
--   begin;
--   select projects1_ops_assign_staff(<order2>, <staff>, 'new', null, 'b',
--     'overlap-b', null, 'Europe/Lisbon', <date>, <time>);
--   -- waits, then exclusion / conflict after A commits
--
-- Session A: commit;
-- -----------------------------------------------------------------------------
