-- SETUP ONLY — positive control (fresh A+B DB).
-- Single assign scheduledAt agrees with assignment abs AND Lisbon civil.
-- Expect D first-apply to SUCCEED for this order (busy created; no abort on this row).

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
  'f0000000-0000-4000-8000-00000000e101',
  'TzAbsOkStaff',
  'specialist',
  '77005',
  true
)
on conflict (id) do nothing;

-- Summer Lisbon 14:00 = 13:00Z
insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status,
  assigned_staff_id
) values (
  'f0000000-0000-4000-8000-00000000e102',
  'TzAbsOkOrd',
  '+774',
  'cleaning',
  40,
  '2026-07-15',
  '14:00',
  2,
  'confirmed',
  'f0000000-0000-4000-8000-00000000e101'
)
on conflict (id) do update
set service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    hours = excluded.hours;

delete from public.projects1_order_events
where order_id = 'f0000000-0000-4000-8000-00000000e102';
delete from public.projects1_order_assignments
where order_id = 'f0000000-0000-4000-8000-00000000e102';

insert into public.projects1_order_assignments (
  id, order_id, staff_id, role, scheduled_at, created_by, notes
) values (
  'f0000000-0000-4000-8000-00000000e103',
  'f0000000-0000-4000-8000-00000000e102',
  'f0000000-0000-4000-8000-00000000e101',
  'lead',
  timestamptz '2026-07-15 13:00:00+00',
  'seed',
  'abs-civil-consistent'
);

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values (
  'f0000000-0000-4000-8000-00000000e102',
  'assign',
  '7704',
  jsonb_build_object(
    'scheduledAt', '2026-07-15T13:00:00.000Z',
    'staffId', 'f0000000-0000-4000-8000-00000000e101'
  ),
  'tz-hist-e-abs-ok',
  timestamptz '2026-07-01 08:00:00+00'
)
on conflict (dedupe_key) do nothing;

do $$
begin
  if not exists (
    select 1 from public.projects1_order_assignments
    where id = 'f0000000-0000-4000-8000-00000000e103'
  ) then
    raise exception 'scenario_09e setup abort: assignment missing';
  end if;
end;
$$;
