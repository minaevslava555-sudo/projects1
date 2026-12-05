-- SETUP ONLY — S8d independent case (fresh A+B DB, no D yet).
-- Single assign event with scheduledAt=09:00Z matching assignment abs,
-- but current summer civil slot is 14:00 Lisbon (=13:00Z).
-- Expect D: absolute scheduledAt contradicts current Europe/Lisbon civil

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
  'f0000000-0000-4000-8000-00000000d001',
  'TzAbsCivilStaff',
  'specialist',
  '77004',
  true
)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status,
  assigned_staff_id
) values (
  'f0000000-0000-4000-8000-00000000d002',
  'TzAbsCivilOrd',
  '+773',
  'cleaning',
  40,
  '2026-07-15',
  '14:00',
  2,
  'confirmed',
  'f0000000-0000-4000-8000-00000000d001'
)
on conflict (id) do update
set service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    hours = excluded.hours;

delete from public.projects1_order_events
where order_id = 'f0000000-0000-4000-8000-00000000d002';
delete from public.projects1_order_assignments
where order_id = 'f0000000-0000-4000-8000-00000000d002';

insert into public.projects1_order_assignments (
  id, order_id, staff_id, role, scheduled_at, created_by, notes
) values (
  'f0000000-0000-4000-8000-00000000d003',
  'f0000000-0000-4000-8000-00000000d002',
  'f0000000-0000-4000-8000-00000000d001',
  'lead',
  timestamptz '2026-07-15 09:00:00+00',
  'seed',
  'abs-event-vs-civil-mismatch'
);

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values (
  'f0000000-0000-4000-8000-00000000d002',
  'assign',
  '7703',
  jsonb_build_object(
    'scheduledAt', '2026-07-15T09:00:00.000Z',
    'staffId', 'f0000000-0000-4000-8000-00000000d001'
  ),
  'tz-hist-d-abs-assign',
  timestamptz '2026-07-01 08:00:00+00'
)
on conflict (dedupe_key) do nothing;

do $$
declare
  v_n integer;
begin
  select count(*) into v_n
  from public.projects1_order_assignments
  where id = 'f0000000-0000-4000-8000-00000000d003';
  if v_n is distinct from 1 then
    raise exception 'scenario_09d setup abort: assignment rows=%', v_n;
  end if;
end;
$$;
