-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect schema-rollback refuse.
-- Drops busy while leaving __baseline_complete__ marker intact.
-- Expect: phase_d reapply abort: baseline marker present but projects1_ops_staff_busy missing...
-- Does NOT invent a new baseline. Archive rows must remain after abort.

select count(*) as marker_before
from public.projects1_ops_phase_d_row_archive
where source_table = '__baseline_complete__'
  and migration_label = 'phase_d_r2_baseline';

drop table if exists public.projects1_ops_staff_busy;

select to_regclass('public.projects1_ops_staff_busy') as busy_regclass;
select count(*) as marker_after_drop
from public.projects1_ops_phase_d_row_archive
where source_table = '__baseline_complete__';

-- Recovery after abort requires coordinated redeploy (not this setup).
-- Do not delete archive. Fresh D apply will keep failing until busy/archive policy is handled.
