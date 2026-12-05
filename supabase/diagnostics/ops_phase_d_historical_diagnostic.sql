-- =============================================================================
-- SELECT-only historical diagnostic for Phase A+B (before Phase D)
-- Does not mutate data. Does NOT require Phase D helpers / permanent objects.
-- Safe for isolated local clusters; do not create objects on remote TEST.
-- =============================================================================

-- A) Multi-lead per order
select
  a.order_id,
  count(*) as lead_rows,
  array_agg(a.staff_id order by a.created_at) as lead_staff_ids,
  o.assigned_staff_id,
  o.status,
  o.service_date,
  o.preferred_time
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where a.role = 'lead'
group by a.order_id, o.assigned_staff_id, o.status, o.service_date, o.preferred_time
having count(*) > 1;

-- B) Stale leads (lead ≠ assigned) on blocking statuses
select a.*, o.assigned_staff_id, o.status, o.service_date, o.preferred_time
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where a.role = 'lead'
  and o.status in ('new', 'confirmed')
  and a.staff_id is distinct from o.assigned_staff_id;

-- C) Lead rows while assigned_staff_id is null (active)
select a.*, o.status
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where a.role = 'lead'
  and o.assigned_staff_id is null
  and o.status in ('new', 'confirmed');

-- D) assigned_staff_id without lead row
select o.id, o.assigned_staff_id, o.status, o.service_date, o.preferred_time
from public.projects1_orders o
where o.assigned_staff_id is not null
  and o.status in ('new', 'confirmed')
  and not exists (
    select 1
    from public.projects1_order_assignments a
    where a.order_id = o.id
      and a.role = 'lead'
      and a.staff_id = o.assigned_staff_id
  );

-- E) Role mismatch: non-lead assignment equals assigned_staff_id while another lead exists
select a.*, o.assigned_staff_id, o.status
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.assigned_staff_id is not null
  and a.staff_id = o.assigned_staff_id
  and a.role is distinct from 'lead'
  and o.status in ('new', 'confirmed');

-- F) Missing scheduled_at on active assignment roles
select a.*, o.status
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant')
  and a.scheduled_at is null;

-- G) Abs vs Europe/Lisbon civil (product TZ). A+B safe: AT TIME ZONE only.
-- Phase D backfill uses Europe/Lisbon only — not settings.payload timezone.
-- Also surface whether the *latest* schedule op is civil-only (no scheduledAt).
-- Tied created_at among latest assign/reschedule events → Phase D fail-closed.
select
  a.id as assignment_id,
  a.order_id,
  a.staff_id,
  a.role,
  a.scheduled_at,
  o.service_date,
  o.preferred_time,
  'Europe/Lisbon'::text as business_tz,
  (a.scheduled_at at time zone 'Europe/Lisbon')::date as abs_local_date,
  to_char(a.scheduled_at at time zone 'Europe/Lisbon', 'HH24:MI') as abs_local_time,
  (
    select count(*)
    from public.projects1_order_events e
    where e.order_id = a.order_id
      and e.event_type in ('reschedule', 'assign')
      and e.created_at = (
        select max(e2.created_at)
        from public.projects1_order_events e2
        where e2.order_id = a.order_id
          and e2.event_type in ('reschedule', 'assign')
      )
  ) as latest_schedule_op_tie_count,
  (
    select e.payload ? 'scheduledAt'
    from public.projects1_order_events e
    where e.order_id = a.order_id
      and e.event_type in ('reschedule', 'assign')
    order by e.created_at desc
    limit 1
  ) as latest_schedule_op_has_scheduled_at,
  (
    select e.event_type
    from public.projects1_order_events e
    where e.order_id = a.order_id
      and e.event_type in ('reschedule', 'assign')
    order by e.created_at desc
    limit 1
  ) as latest_schedule_op
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant')
  and a.scheduled_at is not null
  and o.service_date is not null
  and o.preferred_time is not null
  and (
    (a.scheduled_at at time zone 'Europe/Lisbon')::date is distinct from o.service_date
    or to_char(a.scheduled_at at time zone 'Europe/Lisbon', 'HH24:MI')
         is distinct from o.preferred_time
  );

-- G2) Orders with tied latest schedule-event timestamps (D will abort).
select
  e.order_id,
  e.created_at as tied_created_at,
  count(*) as tie_count
from public.projects1_order_events e
where e.event_type in ('reschedule', 'assign')
  and e.created_at = (
    select max(e2.created_at)
    from public.projects1_order_events e2
    where e2.order_id = e.order_id
      and e2.event_type in ('reschedule', 'assign')
  )
group by e.order_id, e.created_at
having count(*) > 1;

-- G3) Latest event has scheduledAt matching assignment abs, but abs ≠ Lisbon civil.
-- Phase D backfill refuses (absolute must agree with current Europe/Lisbon civil).
select
  a.id as assignment_id,
  a.order_id,
  a.staff_id,
  a.role,
  a.scheduled_at,
  o.service_date,
  o.preferred_time,
  (a.scheduled_at at time zone 'Europe/Lisbon')::date as abs_local_date,
  to_char(a.scheduled_at at time zone 'Europe/Lisbon', 'HH24:MI') as abs_local_time,
  (
    select e.payload->>'scheduledAt'
    from public.projects1_order_events e
    where e.order_id = a.order_id
      and e.event_type in ('reschedule', 'assign')
    order by e.created_at desc
    limit 1
  ) as latest_event_scheduled_at
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant')
  and a.scheduled_at is not null
  and o.service_date is not null
  and o.preferred_time is not null
  and exists (
    select 1
    from public.projects1_order_events e
    where e.order_id = a.order_id
      and e.event_type in ('reschedule', 'assign')
      and e.created_at = (
        select max(e2.created_at)
        from public.projects1_order_events e2
        where e2.order_id = a.order_id
          and e2.event_type in ('reschedule', 'assign')
      )
      and nullif(trim(e.payload->>'scheduledAt'), '') is not null
      and nullif(trim(e.payload->>'scheduledAt'), '')::timestamptz
          is not distinct from a.scheduled_at
  )
  and (
    (a.scheduled_at at time zone 'Europe/Lisbon')::date is distinct from o.service_date
    or to_char(a.scheduled_at at time zone 'Europe/Lisbon', 'HH24:MI')
         is distinct from o.preferred_time
  );

-- H) Correct unassigned active orders (baseline healthy)
select o.id, o.status, o.service_date, o.preferred_time
from public.projects1_orders o
where o.status in ('new', 'confirmed')
  and o.assigned_staff_id is null
  and not exists (
    select 1 from public.projects1_order_assignments a where a.order_id = o.id
  );

-- I) Duration signals incomplete / invalid (jsonb_typeof only — no unsafe casts)
select
  a.id as assignment_id,
  a.order_id,
  a.staff_id,
  a.role,
  o.hours,
  o.massage_minutes,
  o.pricing_snapshot,
  case
    when o.pricing_snapshot ? 'estimatedVisitMinutes'
         and jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') not in ('number', 'null')
      then 'invalid_estimatedVisitMinutes'
    when o.pricing_snapshot ? 'totalSessionMinutes'
         and jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') not in ('number', 'null')
      then 'invalid_totalSessionMinutes'
    when (
        o.pricing_snapshot ? 'billablePersonMinutes'
        or o.pricing_snapshot ? 'billableHours'
        or o.pricing_snapshot ? 'totalPersonMinutes'
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') = 'number'
        and (o.pricing_snapshot->'estimatedVisitMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') = 'number'
        and (o.pricing_snapshot->'totalSessionMinutes')::text::numeric > 0
      )
      then 'person_hours_without_visit'
    when o.hours is null
      and o.massage_minutes is null
      and not (
        jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') = 'number'
        and (o.pricing_snapshot->'estimatedVisitMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') = 'number'
        and (o.pricing_snapshot->'totalSessionMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'hours') = 'number'
        and (o.pricing_snapshot->'hours')::text::numeric > 0
      )
      then 'missing_duration'
    else null
  end as duration_issue
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant')
  and (
    (
      o.pricing_snapshot ? 'estimatedVisitMinutes'
      and jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') not in ('number', 'null')
    )
    or (
      o.pricing_snapshot ? 'totalSessionMinutes'
      and jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') not in ('number', 'null')
    )
    or (
      (
        o.pricing_snapshot ? 'billablePersonMinutes'
        or o.pricing_snapshot ? 'billableHours'
        or o.pricing_snapshot ? 'totalPersonMinutes'
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') = 'number'
        and (o.pricing_snapshot->'estimatedVisitMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') = 'number'
        and (o.pricing_snapshot->'totalSessionMinutes')::text::numeric > 0
      )
    )
    or (
      o.hours is null
      and o.massage_minutes is null
      and not (
        jsonb_typeof(o.pricing_snapshot->'estimatedVisitMinutes') = 'number'
        and (o.pricing_snapshot->'estimatedVisitMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'totalSessionMinutes') = 'number'
        and (o.pricing_snapshot->'totalSessionMinutes')::text::numeric > 0
      )
      and not (
        jsonb_typeof(o.pricing_snapshot->'hours') = 'number'
        and (o.pricing_snapshot->'hours')::text::numeric > 0
      )
    )
  );

-- J) Potential overlap among active assignees (legacy hours-based windows)
with windows as (
  select
    a.id as assignment_id,
    a.order_id,
    a.staff_id,
    a.scheduled_at as start_at,
    coalesce(o.hours, 0) * 60 as dur_min
  from public.projects1_order_assignments a
  join public.projects1_orders o on o.id = a.order_id
  where o.status in ('new', 'confirmed')
    and a.role in ('lead', 'specialist', 'assistant')
    and a.scheduled_at is not null
    and coalesce(o.hours, 0) > 0
)
select
  w1.staff_id,
  w1.order_id as order_a,
  w2.order_id as order_b,
  w1.start_at as start_a,
  w2.start_at as start_b,
  w1.dur_min as dur_a,
  w2.dur_min as dur_b
from windows w1
join windows w2
  on w1.staff_id = w2.staff_id
 and w1.assignment_id < w2.assignment_id
 and w1.start_at < (w2.start_at + make_interval(mins => w2.dur_min))
 and w2.start_at < (w1.start_at + make_interval(mins => w1.dur_min));
