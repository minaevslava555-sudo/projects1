-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect busy invariant abort.
-- Corrupts one existing busy.during by +1 hour (keeps finite [) bounds).
-- Expect: phase_d reapply abort: incomplete or mismatched busy invariant...
-- After abort: fingerprint busy/archive/assignments must equal pre-setup snapshot
-- (migration rolls back; this setup itself changed busy — restore with scenario_03_restore.sql).

update public.projects1_ops_staff_busy b
set during = tstzrange(lower(b.during) + interval '1 hour', upper(b.during) + interval '1 hour', '[)')
where ctid = (
  select b2.ctid
  from public.projects1_ops_staff_busy b2
  join public.projects1_orders o on o.id = b2.order_id
  where o.status in ('new', 'confirmed')
  limit 1
);

select order_id, staff_id, during
from public.projects1_ops_staff_busy
order by order_id, staff_id
limit 5;
