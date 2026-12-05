-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect ACL abort.
-- Inherited forbidden privileges on Phase A tables via parent → service_role:
--   projects1_staff MAINTAIN
--   projects1_ops_settings TRUNCATE
--   projects1_ops_settings_events UPDATE
-- Expect: phase_d ACL abort (TRUNCATE/REFERENCES/TRIGGER/MAINTAIN or UPDATE/DELETE on events).
-- Before apply: CREATE EXTENSION btree_gist (so abort is ACL-only, not extension).
-- Fingerprints (data/schema/ACL/D-objects) must match pre-apply after abort.
-- Run on a clone — not the primary restored DB. Cleanup after.

do $$
begin
  create role phase_d_scen_phase_a_parent nologin inherit;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_phase_a_parent from service_role;
revoke all on table public.projects1_staff from phase_d_scen_phase_a_parent;
revoke all on table public.projects1_ops_settings from phase_d_scen_phase_a_parent;
revoke all on table public.projects1_ops_settings_events from phase_d_scen_phase_a_parent;

-- Start from Phase A allowlist direct grants, then inheritance for forbidden bits only.
revoke all on table public.projects1_staff from service_role;
revoke all on table public.projects1_ops_settings from service_role;
revoke all on table public.projects1_ops_settings_events from service_role;
grant select, insert, update, delete on table public.projects1_staff to service_role;
grant select, insert, update, delete on table public.projects1_ops_settings to service_role;
grant select, insert on table public.projects1_ops_settings_events to service_role;

grant maintain on table public.projects1_staff to phase_d_scen_phase_a_parent;
grant truncate on table public.projects1_ops_settings to phase_d_scen_phase_a_parent;
grant update on table public.projects1_ops_settings_events to phase_d_scen_phase_a_parent;
grant phase_d_scen_phase_a_parent to service_role;

select
  has_table_privilege('service_role', 'public.projects1_staff', 'MAINTAIN') as staff_maintain,
  has_table_privilege('service_role', 'public.projects1_ops_settings', 'TRUNCATE') as settings_truncate,
  has_table_privilege('service_role', 'public.projects1_ops_settings_events', 'UPDATE') as events_update;

-- CLEANUP (after failed migration abort):
-- revoke phase_d_scen_phase_a_parent from service_role;
-- revoke all on table public.projects1_staff from phase_d_scen_phase_a_parent;
-- revoke all on table public.projects1_ops_settings from phase_d_scen_phase_a_parent;
-- revoke all on table public.projects1_ops_settings_events from phase_d_scen_phase_a_parent;
