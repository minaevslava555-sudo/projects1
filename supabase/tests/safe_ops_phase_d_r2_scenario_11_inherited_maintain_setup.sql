-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect ACL abort.
-- Inherited MAINTAIN (PG17) on projects1_orders via parent role → service_role.
-- Expect: phase_d ACL abort: effective DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN on projects1_orders
-- After abort: full-row order fingerprints must match pre-apply snapshot; then run cleanup below.
-- Does not leave grants on the primary restored DB when cleaned up.

do $$
begin
  create role phase_d_scen_maintain_parent nologin inherit;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_maintain_parent from service_role;
revoke all on table public.projects1_orders from phase_d_scen_maintain_parent;

-- Clear direct forbidden privs on service_role so only inheritance remains.
revoke insert, update, delete, truncate, references, trigger, maintain
  on table public.projects1_orders from service_role;
grant select on table public.projects1_orders to service_role;

grant maintain on table public.projects1_orders to phase_d_scen_maintain_parent;
grant phase_d_scen_maintain_parent to service_role;

select
  has_table_privilege('service_role', 'public.projects1_orders', 'MAINTAIN') as sr_maintain_effective,
  has_table_privilege('service_role', 'public.projects1_orders', 'DELETE') as sr_delete_effective,
  has_table_privilege('phase_d_scen_maintain_parent', 'public.projects1_orders', 'MAINTAIN') as parent_maintain_direct;

-- CLEANUP (after failed migration abort — run manually):
-- revoke phase_d_scen_maintain_parent from service_role;
-- revoke all on table public.projects1_orders from phase_d_scen_maintain_parent;
