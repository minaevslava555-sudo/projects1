-- Restore busy ranges from authoritative schedule+duration (test repair only).
-- Use after scenario_03 when migration aborted and you need a clean DB again.

update public.projects1_ops_staff_busy b
set during = public.projects1_ops_make_busy_range(
  a.scheduled_at,
  a.scheduled_at + make_interval(
    mins => public.projects1_ops_order_duration_minutes(
      o.hours, o.massage_minutes, o.pricing_snapshot
    )
  )
)
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where b.order_id = a.order_id
  and b.staff_id = a.staff_id
  and o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant')
  and a.scheduled_at is not null
  and public.projects1_ops_order_duration_minutes(
        o.hours, o.massage_minutes, o.pricing_snapshot
      ) is not null;

select count(*) as busy_rows from public.projects1_ops_staff_busy;
