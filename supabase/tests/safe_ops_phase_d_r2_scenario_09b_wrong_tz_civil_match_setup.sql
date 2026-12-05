-- SETUP ONLY — S8b independent case (fresh A+B DB, no D yet).
-- Stale abs equals civil under wrong settings TZ (UTC) but NOT under Europe/Lisbon.
-- Expect D: unproven / abs ≠ Europe/Lisbon civil (settings TZ coincidence is irrelevant)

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
  'f0000000-0000-4000-8000-00000000b001',
  'TzHistStaffB',
  'specialist',
  '77002',
  true
)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status,
  assigned_staff_id
) values (
  'f0000000-0000-4000-8000-00000000b002',
  'TzHistOrdB',
  '+771',
  'cleaning',
  40,
  '2026-07-15',
  '12:00',
  2,
  'confirmed',
  'f0000000-0000-4000-8000-00000000b001'
)
on conflict (id) do update
set service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    hours = excluded.hours;

delete from public.projects1_order_events
where order_id = 'f0000000-0000-4000-8000-00000000b002';
delete from public.projects1_order_assignments
where order_id = 'f0000000-0000-4000-8000-00000000b002';

-- 12:00Z matches UTC civil 12:00; true Lisbon summer 12:00 is 11:00Z.
insert into public.projects1_order_assignments (
  id, order_id, staff_id, role, scheduled_at, created_by, notes
) values (
  'f0000000-0000-4000-8000-00000000b003',
  'f0000000-0000-4000-8000-00000000b002',
  'f0000000-0000-4000-8000-00000000b001',
  'lead',
  timestamptz '2026-07-15 12:00:00+00',
  'seed',
  'stale-abs-matches-wrong-tz-civil'
);

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values (
  'f0000000-0000-4000-8000-00000000b002',
  'reschedule',
  '7701',
  jsonb_build_object(
    'fromDate', '2026-07-15',
    'fromTime', '10:00',
    'toDate', '2026-07-15',
    'toTime', '12:00'
  ),
  'tz-hist-b-civil-reschedule',
  timestamptz '2026-07-10 12:00:00+00'
)
on conflict (dedupe_key) do nothing;

-- Keep Europe/Lisbon active (migration TZ gate). Coincidence under UTC civil is
-- only diagnostic: abs 12:00Z == UTC wall 12:00, but Lisbon summer civil is 11:00Z.
do $$
declare
  v_n integer;
begin
  select count(*) into v_n
  from public.projects1_order_assignments
  where id = 'f0000000-0000-4000-8000-00000000b003';
  if v_n is distinct from 1 then
    raise exception 'scenario_09b setup abort: assignment rows=%', v_n;
  end if;
end;
$$;

select
  a.scheduled_at,
  o.preferred_time,
  s.payload->>'timezone' as settings_tz,
  (a.scheduled_at at time zone 'Europe/Lisbon')::text as abs_as_lisbon,
  (a.scheduled_at at time zone 'UTC')::text as abs_as_utc
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
cross join lateral (
  select payload from public.projects1_ops_settings where status = 'active' limit 1
) s
where a.id = 'f0000000-0000-4000-8000-00000000b003';
