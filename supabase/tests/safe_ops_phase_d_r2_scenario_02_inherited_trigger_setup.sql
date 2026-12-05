-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect ACL abort.
-- Inherited TRIGGER on busy via parent → service_role (and direct TRIGGER to anon).
-- Expect: phase_d ACL abort (...TRIGGER... or browser role ... privilege...).

do $$
begin
  create role phase_d_scen_parent nologin;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_parent from service_role;
revoke all on table public.projects1_ops_staff_busy from phase_d_scen_parent;
revoke trigger on table public.projects1_ops_staff_busy from anon;

grant trigger on table public.projects1_ops_staff_busy to phase_d_scen_parent;
grant phase_d_scen_parent to service_role;
grant trigger on table public.projects1_ops_staff_busy to anon;

select
  has_table_privilege('service_role', 'public.projects1_ops_staff_busy', 'TRIGGER') as service_trigger,
  has_table_privilege('anon', 'public.projects1_ops_staff_busy', 'TRIGGER') as anon_trigger;

-- CLEANUP after abort:
-- revoke phase_d_scen_parent from service_role;
-- revoke all on table public.projects1_ops_staff_busy from phase_d_scen_parent;
-- revoke trigger on table public.projects1_ops_staff_busy from anon;
