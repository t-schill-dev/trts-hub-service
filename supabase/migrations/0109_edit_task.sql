-- Edit a task: its words, its date and the contact it belongs to. Owner only, like adding one. A finished task can be
-- edited too (nothing about it is locked); the finish time stays as it was.
create or replace function portal.crm_update_task(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org_id uuid := nullif(p ->> 'organizationId', '')::uuid;
  v_title text := trim(coalesce(p ->> 'title', ''));
begin
  perform portal.require_owner(admin_id);
  if v_title = '' or length(v_title) > 300 then perform portal.err('invalid_input'); end if;
  if org_id is not null and not exists (select 1 from portal.organizations where id = org_id) then perform portal.err('not_found'); end if;
  update portal.crm_tasks
     set title = v_title, due_on = nullif(p ->> 'dueOn', '')::date, organization_id = org_id, updated_at = portal.p_now(p)
   where id = (p ->> 'taskId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if org_id is not null then
    perform portal.log_activity(org_id, admin_id, 'crm_task_edited', 'organization', org_id);
  end if;
  return jsonb_build_object('ok', true);
end;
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
