-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect extra-busy abort.
-- Inserts a busy row for a synthetic staff/order pair that has no active assignment window.
-- Expect: phase_d reapply abort: extra or mismatched busy rows...

insert into public.projects1_staff (id, full_name, role, telegram_user_id, active)
values (
  'f0000000-0000-4000-8000-00000000e001',
  'ExtraBusyStaff',
  'specialist',
  '88001',
  true
)
on conflict (id) do nothing;

insert into public.projects1_orders (
  id, name, phone, service, price_euro, service_date, preferred_time, hours, status
) values (
  'f0000000-0000-4000-8000-00000000e002',
  'ExtraBusyOrd',
  '+880',
  'cleaning',
  40,
  '2026-11-01',
  '10:00',
  2,
  'cancelled'
)
on conflict (id) do nothing;

-- Cancelled order should not own busy; insert orphan busy anyway (extra).
insert into public.projects1_ops_staff_busy (order_id, staff_id, during)
values (
  'f0000000-0000-4000-8000-00000000e002',
  'f0000000-0000-4000-8000-00000000e001',
  tstzrange(
    timestamptz '2026-11-01 09:00:00+00',
    timestamptz '2026-11-01 11:00:00+00',
    '[)'
  )
)
on conflict (order_id, staff_id) do update
set during = excluded.during;

select order_id, staff_id, during
from public.projects1_ops_staff_busy
where order_id = 'f0000000-0000-4000-8000-00000000e002';

-- CLEANUP after abort (migration rolls back DML inside migration only — this setup remains):
-- delete from public.projects1_ops_staff_busy where order_id = 'f0000000-0000-4000-8000-00000000e002';
