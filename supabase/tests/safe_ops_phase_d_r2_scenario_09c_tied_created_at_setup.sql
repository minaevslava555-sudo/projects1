-- SETUP ONLY — S8c independent case (fresh A+B DB, no D yet).
-- Two schedule events with identical created_at → D fail-closed (no UUID ordering).
-- Expect D: ambiguous schedule event order (tied created_at)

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
  'f0000000-0000-4000-8000-00000000c001',
  'TzHistStaffC',
  'specialist',
  '77003',
  true
)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status,
  assigned_staff_id
) values (
  'f0000000-0000-4000-8000-00000000c002',
  'TzHistOrdC',
  '+772',
  'cleaning',
  40,
  '2026-07-15',
  '11:00',
  2,
  'confirmed',
  'f0000000-0000-4000-8000-00000000c001'
)
on conflict (id) do update
set service_date = excluded.service_date,
    preferred_time = excluded.preferred_time,
    status = excluded.status,
    assigned_staff_id = excluded.assigned_staff_id,
    hours = excluded.hours;

delete from public.projects1_order_events
where order_id = 'f0000000-0000-4000-8000-00000000c002';
delete from public.projects1_order_assignments
where order_id = 'f0000000-0000-4000-8000-00000000c002';

-- Abs matches Lisbon civil for 11:00 summer (= 10:00Z) — still must abort on ties.
insert into public.projects1_order_assignments (
  id, order_id, staff_id, role, scheduled_at, created_by, notes
) values (
  'f0000000-0000-4000-8000-00000000c003',
  'f0000000-0000-4000-8000-00000000c002',
  'f0000000-0000-4000-8000-00000000c001',
  'lead',
  timestamptz '2026-07-15 10:00:00+00',
  'seed',
  'tied-created-at-schedule-events'
);

insert into public.projects1_order_events (
  order_id, event_type, actor_telegram_id, payload, dedupe_key, created_at
) values
(
  'f0000000-0000-4000-8000-00000000c002',
  'assign',
  '7702',
  jsonb_build_object(
    'scheduledAt', '2026-07-15T10:00:00.000Z',
    'staffId', 'f0000000-0000-4000-8000-00000000c001'
  ),
  'tz-hist-c-assign',
  timestamptz '2026-07-10 12:00:00+00'
),
(
  'f0000000-0000-4000-8000-00000000c002',
  'reschedule',
  '7702',
  jsonb_build_object(
    'fromDate', '2026-07-15',
    'fromTime', '10:00',
    'toDate', '2026-07-15',
    'toTime', '11:00'
  ),
  'tz-hist-c-civil-reschedule',
  timestamptz '2026-07-10 12:00:00+00'
)
on conflict (dedupe_key) do nothing;

do $$
declare
  v_ties integer;
begin
  select count(*) into v_ties
  from public.projects1_order_events e
  where e.order_id = 'f0000000-0000-4000-8000-00000000c002'
    and e.event_type in ('reschedule', 'assign')
    and e.created_at = timestamptz '2026-07-10 12:00:00+00';
  if v_ties is distinct from 2 then
    raise exception 'scenario_09c setup abort: expected 2 tied events, got %', v_ties;
  end if;
end;
$$;
