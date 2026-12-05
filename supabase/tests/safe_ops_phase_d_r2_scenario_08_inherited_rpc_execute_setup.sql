-- SETUP ONLY — inherited EXECUTE on activate_ops_settings before applying D (anon).
-- Parent role keeps EXECUTE; grant parent to anon.
-- CREATE OR REPLACE in D preserves ACL; revoke from anon alone must not hide inheritance.
-- Expect after D apply: phase_d ACL abort: browser role anon EXECUTE on admin RPC
--   projects1_activate_ops_settings

do $$
begin
  create role phase_d_scen_rpc_parent nologin;
exception when duplicate_object then null;
end;
$$;

revoke phase_d_scen_rpc_parent from anon;
revoke phase_d_scen_rpc_parent from authenticated;
revoke all on function public.projects1_activate_ops_settings(uuid)
  from phase_d_scen_rpc_parent;

grant execute on function public.projects1_activate_ops_settings(uuid)
  to phase_d_scen_rpc_parent;
grant phase_d_scen_rpc_parent to anon;

do $$
begin
  if not has_function_privilege(
    'anon',
    'public.projects1_activate_ops_settings(uuid)',
    'EXECUTE'
  ) then
    raise exception
      'scenario_08 setup abort: anon effective EXECUTE expected true after inheritance grant';
  end if;
end;
$$;

select has_function_privilege(
  'anon',
  'public.projects1_activate_ops_settings(uuid)',
  'EXECUTE'
) as anon_effective_execute;

-- CLEANUP after abort:
-- revoke phase_d_scen_rpc_parent from anon;
-- revoke all on function public.projects1_activate_ops_settings(uuid)
--   from phase_d_scen_rpc_parent;
