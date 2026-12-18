-- Onboarding templates next to the project templates. A template now has a stage: 'project' (one step list per
-- service, as before) or 'onboarding' (a named list of onboarding steps, offered in the Add client and Start project
-- wizards). Both are kept in the same tables; the built-in default onboarding list still has no service and is not
-- affected. Listing takes an optional stage (default 'project'), saving takes one for a new template.
create or replace function portal.admin_list_templates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('templates', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', t.id, 'name', t.name, 'service', t.service, 'stage', t.stage, 'description', t.description,
             'stepCount', (select count(*) from portal.step_template_items i where i.template_id = t.id),
             'updatedAt', t.updated_at) order by t.service, t.created_at)
      from portal.step_templates t where t.service is not null and t.active
         and t.stage = coalesce(nullif(p ->> 'stage', ''), 'project')), '[]'::jsonb));
end;
$$;

create or replace function portal.admin_save_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  tpl_id uuid := nullif(p ->> 'templateId', '')::uuid;
  item jsonb;
  n integer := 0;
  stg text := coalesce(nullif(p ->> 'stage', ''), 'project');
begin
  if stg not in ('onboarding', 'project') then perform portal.err('invalid_input'); end if;
  perform portal.require_owner(admin_id);
  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    perform portal.err('invalid_steps');
  end if;
  if tpl_id is null then
    if exists (select 1 from portal.step_templates where active and lower(service) = lower(trim(p ->> 'service'))) then
      perform portal.err('already_exists');
    end if;
    insert into portal.step_templates (name, stage, is_default, service, description)
    values (trim(p ->> 'service'), stg, false, trim(p ->> 'service'), coalesce(trim(p ->> 'description'), ''))
    returning id into tpl_id;
  else
    perform 1 from portal.step_templates where id = tpl_id and service is not null and active for update;
    if not found then perform portal.err('not_found'); end if;
    if exists (select 1 from portal.step_templates
                where active and id <> tpl_id and lower(service) = lower(trim(p ->> 'service'))) then
      perform portal.err('already_exists');
    end if;
    update portal.step_templates
       set name = trim(p ->> 'service'), service = trim(p ->> 'service'),
           description = coalesce(trim(p ->> 'description'), ''), updated_at = portal.p_now(p)
     where id = tpl_id;
    delete from portal.step_template_items where template_id = tpl_id;
  end if;
  for item in select value from jsonb_array_elements(p -> 'items') loop
    n := n + 1;
    insert into portal.step_template_items
      (template_id, sort_order, type, for_whom, title, body, default_link, link_slot, reminder_days_before, due_day_offset)
    values (tpl_id, n, item ->> 'type', coalesce(item ->> 'forWhom', 'client_team'), item ->> 'title',
            coalesce(item ->> 'body', ''), nullif(trim(coalesce(item ->> 'link', '')), ''), item ->> 'linkSlot',
            case when item ? 'reminderDaysBefore' then nullif(item ->> 'reminderDaysBefore', '')::integer else 2 end,
            nullif(item ->> 'dueDayOffset', '')::integer);
  end loop;
  perform portal.log_activity(null, admin_id, 'template_saved', 'step_template', tpl_id);
  return jsonb_build_object('id', tpl_id);
end;
$$;

-- Same grants block as every earlier migration: only the API's service role may use these.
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
