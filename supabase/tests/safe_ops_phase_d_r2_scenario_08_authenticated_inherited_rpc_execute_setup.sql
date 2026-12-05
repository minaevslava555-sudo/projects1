-- SETUP ONLY — inherited EXECUTE on activate_ops_settings before applying D (authenticated).
-- Parent role keeps EXECUTE; grant parent to authenticated.
-- CREATE OR REPLACE in D preserves ACL; revoke from authenticated alone must not hide inheritance.
-- Expect after D apply: phase_d ACL abort: browser role authenticated EXECUTE on admin RPC
--   projects1_activate_ops_settings
-- Run on a separate A+B-only DB from the anon scenario_08 fixture.

do $$
begin
  create role phase_d_scen_rpc_parent_auth nologin;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_rpc_parent_auth from anon;
revoke phase_d_scen_rpc_parent_auth from authenticated;
revoke all on function public.projects1_activate_ops_settings(uuid)
  from phase_d_scen_rpc_parent_auth;

grant execute on function public.projects1_activate_ops_settings(uuid)
  to phase_d_scen_rpc_parent_auth;
grant phase_d_scen_rpc_parent_auth to authenticated;

do $$
begin
  if not has_function_privilege(
    'authenticated',
    'public.projects1_activate_ops_settings(uuid)',
    'EXECUTE'
  ) then
    raise exception
      'scenario_08_auth setup abort: authenticated effective EXECUTE expected true after inheritance grant';
  end if;
end;
$$;

select has_function_privilege(
  'authenticated',
  'public.projects1_activate_ops_settings(uuid)',
  'EXECUTE'
) as authenticated_effective_execute;

-- CLEANUP after abort:
-- revoke phase_d_scen_rpc_parent_auth from authenticated;
-- revoke all on function public.projects1_activate_ops_settings(uuid)
--   from phase_d_scen_rpc_parent_auth;
