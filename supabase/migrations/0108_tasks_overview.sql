-- The Tasks page and the status strip on Today: every open task, plus the ones finished in the last 7 days
-- (with when), so the page can show a "done this week" count and a bar for each day. Read only; no table changes.
create or replace function portal.crm_tasks_overview(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('tasks', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', t.id, 'title', t.title, 'dueOn', t.due_on, 'done', t.done_at is not null, 'doneAt', t.done_at,
      'organizationId', o.id, 'organizationName', o.name)
      order by (t.done_at is not null), t.due_on nulls last, t.created_at)
    from portal.crm_tasks t
    left join portal.organizations o on o.id = t.organization_id
    where t.done_at is null or t.done_at > portal.p_now(p) - interval '7 days'
  ), '[]'::jsonb));
$$;

-- ---------------------------------------------------------------- grants (last, as in every migration)
do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'portal'
  loop
    execute format('revoke all on function %s from public', fn.sig);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', fn.sig);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', fn.sig);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on all tables in schema portal from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on all tables in schema portal to service_role;
  end if;
end
$$;
