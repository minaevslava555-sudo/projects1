-- SETUP ONLY — then re-apply safe_ops_phase_d_migration.sql and expect ACL abort.
-- Inherited table + column grants via parent role → service_role.
-- Expect: phase_d ACL abort (column/table privilege on busy or events).
-- After abort: fingerprints must match pre-apply snapshot; then run cleanup below.

do $$
begin
  create role phase_d_scen_parent nologin;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_parent from service_role;
revoke all on table public.projects1_ops_staff_busy from phase_d_scen_parent;
revoke all on table public.projects1_order_events from phase_d_scen_parent;
revoke all on table public.projects1_orders from phase_d_scen_parent;

grant insert (order_id, staff_id, during) on table public.projects1_ops_staff_busy to phase_d_scen_parent;
grant insert (order_id, event_type, payload, dedupe_key) on table public.projects1_order_events to phase_d_scen_parent;
grant update (pricing_snapshot) on table public.projects1_orders to phase_d_scen_parent;
grant phase_d_scen_parent to service_role;

select
  has_column_privilege('service_role', 'public.projects1_ops_staff_busy', 'during', 'INSERT') as busy_insert,
  has_column_privilege('service_role', 'public.projects1_order_events', 'event_type', 'INSERT') as event_insert,
  has_column_privilege('service_role', 'public.projects1_orders', 'pricing_snapshot', 'UPDATE') as pricing_update;

-- CLEANUP (after failed migration abort — run manually):
-- revoke phase_d_scen_parent from service_role;
-- revoke all on table public.projects1_ops_staff_busy from phase_d_scen_parent;
-- revoke all on table public.projects1_order_events from phase_d_scen_parent;
-- revoke all on table public.projects1_orders from phase_d_scen_parent;
