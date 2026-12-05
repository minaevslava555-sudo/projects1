-- SETUP ONLY — S8a independent case (fresh A+B DB, no D yet).
-- Earlier assign WITH scheduledAt, later Phase B civil-only reschedule.
-- Expect D: stale abs after civil-only schedule change

update public.projects1_ops_settings
set payload = jsonb_set(
  coalesce(payload, '{}'::jsonb),
  '{timezone}',
  '"Europe/Lisbon"',
  true
)
where status = 'active';

insert into public.projects1_staff (id, full_name, role, telegram_user_id, active)
values (
  'f0000000-0000-4000-8000-00000000a001',
  'TzHistStaffA',
  'specialist',
  '77001',
  true
)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status,
  assigned_staff_id
) values (
  'f0000000-0000-4000-8000-00000000a002',
  'TzHistOrdA',
  '+770',
  'cleaning',
  40,
  '2026-07-15',
  '14:00',
  2,
  'confirmed',
  'f0000000-0000-4000-8000-00000000a001'
)
on conflict (id) do update
set service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    hours = excluded.hours;

delete from public.projects1_order_events
where order_id = 'f0000000-0000-4000-8000-00000000a002';
delete from public.projects1_order_assignments
where order_id = 'f0000000-0000-4000-8000-00000000a002';

insert into public.projects1_order_assignments (
  id, order_id, staff_id, role, scheduled_at, created_by, notes
) values (
  'f0000000-0000-4000-8000-00000000a003',
  'f0000000-0000-4000-8000-00000000a002',
  'f0000000-0000-4000-8000-00000000a001',
  'lead',
  timestamptz '2026-07-15 09:00:00+00',
  'seed',
  'stale-abs-after-later-civil-reschedule'
);

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values (
  'f0000000-0000-4000-8000-00000000a002',
  'assign',
  '7700',
  jsonb_build_object(
    'scheduledAt', '2026-07-15T09:00:00.000Z',
    'staffId', 'f0000000-0000-4000-8000-00000000a001'
  ),
  'tz-hist-a-assign',
  timestamptz '2026-07-01 08:00:00+00'
)
on conflict (dedupe_key) do nothing;

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values (
  'f0000000-0000-4000-8000-00000000a002',
  'reschedule',
  '7700',
  jsonb_build_object(
    'fromDate', '2026-07-15',
    'fromTime', '10:00',
    'toDate', '2026-07-15',
    'toTime', '14:00'
  ),
  'tz-hist-a-civil-reschedule',
  timestamptz '2026-07-10 12:00:00+00'
)
on conflict (dedupe_key) do nothing;

do $$
declare
  v_n integer;
begin
  select count(*) into v_n
  from public.projects1_order_assignments
  where id = 'f0000000-0000-4000-8000-00000000a003';
  if v_n is distinct from 1 then
    raise exception 'scenario_09a setup abort: assignment rows=%', v_n;
  end if;
end;
$$;
