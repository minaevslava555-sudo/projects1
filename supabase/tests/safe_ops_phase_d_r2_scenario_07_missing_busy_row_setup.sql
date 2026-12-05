-- SETUP ONLY — busy TABLE remains; one required busy ROW deleted.
-- Then re-apply safe_ops_phase_d_migration.sql.
-- Expect: phase_d reapply abort: incomplete or mismatched busy invariant...

do $$
declare
  v_deleted integer;
  v_before integer;
  v_after integer;
begin
  select count(*) into v_before from public.projects1_ops_staff_busy;

  delete from public.projects1_ops_staff_busy b
  where ctid = (
    select b2.ctid
    from public.projects1_ops_staff_busy b2
    join public.projects1_orders o on o.id = b2.order_id
    join public.projects1_order_assignments a
      on a.order_id = b2.order_id and a.staff_id = b2.staff_id
    where o.status in ('new', 'confirmed')
      and a.role in ('lead', 'specialist', 'assistant')
    limit 1
  );

  get diagnostics v_deleted = row_count;
  if v_deleted is distinct from 1 then
    raise exception
      'scenario_07 setup abort: expected delete 1 busy row, deleted=% (busy_before=%)',
      v_deleted, v_before;
  end if;

  select count(*) into v_after from public.projects1_ops_staff_busy;
  if v_after is distinct from (v_before - 1) then
    raise exception
      'scenario_07 setup abort: busy_after=% expected %',
      v_after, v_before - 1;
  end if;
end;
$$;

select to_regclass('public.projects1_ops_staff_busy') as busy_table;
select count(*) as busy_rows from public.projects1_ops_staff_busy;
select count(*) as active_assignees
from public.projects1_order_assignments a
join public.projects1_orders o on o.id = a.order_id
where o.status in ('new', 'confirmed')
  and a.role in ('lead', 'specialist', 'assistant');
