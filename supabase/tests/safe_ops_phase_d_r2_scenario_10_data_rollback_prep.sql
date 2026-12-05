-- Prep notes for Data Rollback success / refuse tests (manual; see runbook).
-- Does not flip v_perform_data_rollback — copy rollback.sql locally for that.
--
-- SUCCESS path (new isolated DB):
--   1) bootstrap → A → B → seed ≥2 lead assignments on ONE order → D (creates archive)
--   2) SET TIME ZONE 'UTC' during D apply (or default)
--   3) Mutate assignments away from baseline (delete rows) WITHOUT adding new events
--   4) Copy safe_ops_phase_d_rollback.sql → set v_perform_data_rollback := true
--   5) SET TIME ZONE 'America/New_York' then run the copy
--   6) Expect restore of id/order_id/staff_id/role/scheduled_at/created_at/notes
--
-- REFUSE path:
--   After D, insert a new order_event for an archived order_id, then run data rollback
--   Expect: data rollback refused: post-baseline ops events detected
--   Fingerprints must match pre-rollback snapshot.

do $$
declare
  v_archived integer;
  v_markers integer;
  v_multi_lead_orders integer;
begin
  if to_regclass('public.projects1_ops_phase_d_row_archive') is null then
    raise exception
      'scenario_10 prep abort: projects1_ops_phase_d_row_archive missing (apply D first)';
  end if;

  select
    count(*) filter (where source_table = 'projects1_order_assignments'),
    count(*) filter (where source_table = '__baseline_complete__')
  into v_archived, v_markers
  from public.projects1_ops_phase_d_row_archive
  where migration_label = 'phase_d_r2_baseline';

  if v_markers is distinct from 1 then
    raise exception
      'scenario_10 prep abort: expected 1 baseline marker, got %', v_markers;
  end if;
  if v_archived < 1 then
    raise exception
      'scenario_10 prep abort: expected ≥1 archived assignments, got %', v_archived;
  end if;

  -- Require a real multi-lead order in the migration archive (not just any rows).
  select count(*) into v_multi_lead_orders
  from (
    select row_json->>'order_id' as order_id
    from public.projects1_ops_phase_d_row_archive
    where migration_label = 'phase_d_r2_baseline'
      and source_table = 'projects1_order_assignments'
      and row_json->>'role' = 'lead'
    group by row_json->>'order_id'
    having count(*) >= 2
  ) s;

  if v_multi_lead_orders < 1 then
    raise exception
      'scenario_10 prep abort: archive has no order with ≥2 lead rows — seed multi-lead before D';
  end if;
end;
$$;

select
  count(*) filter (where source_table = 'projects1_order_assignments') as archived_assignments,
  count(*) filter (where source_table = '__baseline_complete__') as markers,
  (
    select count(*)
    from (
      select row_json->>'order_id' as order_id
      from public.projects1_ops_phase_d_row_archive
      where migration_label = 'phase_d_r2_baseline'
        and source_table = 'projects1_order_assignments'
        and row_json->>'role' = 'lead'
      group by row_json->>'order_id'
      having count(*) >= 2
    ) s
  ) as multi_lead_orders
from public.projects1_ops_phase_d_row_archive
where migration_label = 'phase_d_r2_baseline';
