-- Project templates (0083). One step list per service (custom eLearning course, accessibility review,
-- plain-language rewrite), kept in the same tables as the Default steps list so there is one model:
--   portal.step_templates       gets a service label and a short description. The default onboarding list
--                               stays as it is (service is null); a service template has stage 'project'.
--   portal.step_template_items  get due_day_offset: days after the kickoff date the step is due.
-- Applying a template COPIES its items into the project's steps (nothing stays linked) and turns each
-- offset into a real due date from the kickoff date, at noon US Eastern (the portal's reminder clock).
-- Staff only: every function takes the admin id from the API session. RLS is on with no policies, as
-- with the other step list tables, so a client's own queries can never read a template.

alter table portal.step_templates
  add column service text check (service is null or (length(trim(service)) between 1 and 80)),
  add column description text not null default '' check (length(description) <= 1000);
create unique index step_templates_one_per_service on portal.step_templates (lower(service))
  where service is not null and active;

alter table portal.step_template_items
  add column due_day_offset integer check (due_day_offset is null or due_day_offset between 0 and 730);

-- ---------------------------------------------------------------- the three starting templates
with t as (
  insert into portal.step_templates (name, stage, is_default, service, description)
  values
    ('Custom eLearning course', 'project', false, 'Custom eLearning course',
     'Discovery to launch for a custom course.'),
    ('Accessibility review', 'project', false, 'Accessibility review',
     'Review of an existing course or document against accessibility standards, then a findings walkthrough.'),
    ('Plain-language rewrite', 'project', false, 'Plain-language rewrite',
     'Rewrite of existing content in plain language, with one round of review.')
  returning id, service
)
insert into portal.step_template_items (template_id, sort_order, type, for_whom, title, body, due_day_offset)
select t.id, v.sort_order, v.type, v.for_whom, v.title, v.body, v.due
  from t
  join (values
    ('Custom eLearning course', 1, 'info', 'client_team', 'Kickoff', 'We start here. You will see each step as it comes up.', 0),
    ('Custom eLearning course', 2, 'upload_request', 'client_team', 'Share your source material', 'Documents, slides or notes the course should draw on.', 5),
    ('Custom eLearning course', 3, 'approval', 'approver', 'Approve the course outline', 'The outline sets the scope for the build.', 14),
    ('Custom eLearning course', 4, 'approval', 'approver', 'Review the first draft', 'One round of comments on the first draft of the course.', 35),
    ('Custom eLearning course', 5, 'approval', 'approver', 'Review the revised draft', 'The second round of comments, after the first draft changes.', 49),
    ('Custom eLearning course', 6, 'acknowledge', 'client_team', 'Confirm the final course', 'Tell us the final course looks right to you.', 60),
    ('Custom eLearning course', 7, 'info', 'owner', 'Package and hand over the course', 'Export the final files and send them over.', 63),
    ('Accessibility review', 1, 'info', 'client_team', 'Kickoff', 'We start here. You will see each step as it comes up.', 0),
    ('Accessibility review', 2, 'upload_request', 'client_team', 'Share what we are reviewing', 'A link or the files for the course or document.', 3),
    ('Accessibility review', 3, 'info', 'owner', 'Review against the standards', 'The review itself, with notes on each finding.', 14),
    ('Accessibility review', 4, 'info', 'client_team', 'Findings report', 'The report of what we found and how to fix it.', 17),
    ('Accessibility review', 5, 'acknowledge', 'client_team', 'Walk through the findings', 'Tell us you have read the report, and we will answer questions.', 24),
    ('Plain-language rewrite', 1, 'info', 'client_team', 'Kickoff', 'We start here. You will see each step as it comes up.', 0),
    ('Plain-language rewrite', 2, 'upload_request', 'client_team', 'Share the content to rewrite', 'The current text, and who it is written for.', 3),
    ('Plain-language rewrite', 3, 'approval', 'approver', 'Review the rewrite', 'One round of comments on the plain-language version.', 17),
    ('Plain-language rewrite', 4, 'acknowledge', 'client_team', 'Confirm the final version', 'Tell us the final text looks right to you.', 24)
  ) as v (service, sort_order, type, for_whom, title, body, due) on v.service = t.service;

-- ---------------------------------------------------------------- reading and saving (staff)

create function portal.admin_list_templates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('templates', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', t.id, 'name', t.name, 'service', t.service, 'description', t.description,
             'stepCount', (select count(*) from portal.step_template_items i where i.template_id = t.id),
             'updatedAt', t.updated_at) order by t.service, t.created_at)
      from portal.step_templates t where t.service is not null and t.active), '[]'::jsonb));
end;
$$;

create function portal.admin_get_template(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare r jsonb;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  select jsonb_build_object(
    'id', t.id, 'name', t.name, 'service', t.service, 'description', t.description, 'updatedAt', t.updated_at,
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'type', i.type, 'forWhom', i.for_whom, 'title', i.title, 'body', i.body,
        'link', i.default_link, 'linkSlot', i.link_slot,
        'reminderDaysBefore', i.reminder_days_before, 'dueDayOffset', i.due_day_offset) order by i.sort_order)
      from portal.step_template_items i where i.template_id = t.id), '[]'::jsonb))
    into r
    from portal.step_templates t
   where t.id = (p ->> 'templateId')::uuid and t.service is not null and t.active;
  if r is null then perform portal.err('not_found'); end if;
  return r;
end;
$$;

-- Create (no templateId) or replace (templateId) a service template, items and all.
create function portal.admin_save_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  tpl_id uuid := nullif(p ->> 'templateId', '')::uuid;
  item jsonb;
  n integer := 0;
begin
  perform portal.require_owner(admin_id);
  if jsonb_typeof(p -> 'items') is distinct from 'array' or jsonb_array_length(p -> 'items') = 0 then
    perform portal.err('invalid_steps');
  end if;
  if tpl_id is null then
    if exists (select 1 from portal.step_templates where active and lower(service) = lower(trim(p ->> 'service'))) then
      perform portal.err('already_exists');
    end if;
    insert into portal.step_templates (name, stage, is_default, service, description)
    values (trim(p ->> 'service'), 'project', false, trim(p ->> 'service'), coalesce(trim(p ->> 'description'), ''))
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

-- Take a service template out of use (its name is free to use again).
create function portal.admin_delete_template(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  update portal.step_templates set active = false, updated_at = portal.p_now(p)
   where id = (p ->> 'templateId')::uuid and service is not null and active;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------- applying

-- The date a step is due: the kickoff date plus the offset, at noon US Eastern.
create function portal.due_from_kickoff(kickoff date, days integer) returns timestamptz
language sql
immutable
set search_path = ''
as $$
  select case when kickoff is null or days is null then null
              else ((kickoff + days) + time '12:00') at time zone 'America/New_York' end;
$$;

-- Used when a project is created with steps that carry dueDayOffset (the wizards): the steps were just
-- inserted by insert_steps in list order, so item n is the step with sort_order n.
create function portal.set_step_due_dates(p jsonb) returns void
language sql
set search_path = ''
as $$
  update portal.steps s
     set due_at = portal.due_from_kickoff((p ->> 'kickoffDate')::date, nullif(e.item ->> 'dueDayOffset', '')::integer)
    from jsonb_array_elements(p -> 'items') with ordinality as e (item, n)
   where s.project_id = (p ->> 'projectId')::uuid and s.sort_order = e.n
     and e.item ? 'dueDayOffset' and nullif(p ->> 'kickoffDate', '') is not null;
$$;

-- Add a template's steps to a project that already exists. adminId may be null when an automation calls
-- it. The kickoff date defaults to today (US Eastern). A closed project is refused.
create function portal.apply_template_to_project(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  pr portal.projects;
  tpl portal.step_templates;
  at_time timestamptz := portal.p_now(p);
  kickoff date := coalesce(nullif(p ->> 'kickoffDate', '')::date, (at_time at time zone 'America/New_York')::date);
  base integer;
  added integer;
begin
  if p ->> 'adminId' is not null and not portal.is_active_admin((p ->> 'adminId')::uuid) then
    perform portal.err('forbidden');
  end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  select * into tpl from portal.step_templates
   where id = (p ->> 'templateId')::uuid and service is not null and active;
  if not found then perform portal.err('not_found'); end if;

  select coalesce(max(sort_order), 0) into base from portal.steps where project_id = pr.id;
  insert into portal.steps (project_id, type, for_whom, title, body, link, sort_order, status, completed_at,
                            reminder_days_before, due_at)
  select pr.id, i.type, i.for_whom, i.title, i.body, i.default_link, base + row_number() over (order by i.sort_order),
         case when i.type = 'info' then 'done' else 'open' end,
         case when i.type = 'info' then at_time end,
         i.reminder_days_before, portal.due_from_kickoff(kickoff, i.due_day_offset)
    from portal.step_template_items i
   where i.template_id = tpl.id and not i.starts_off;
  get diagnostics added = row_count;
  perform portal.log_activity(pr.organization_id, nullif(p ->> 'adminId', '')::uuid, 'template_applied', 'project', pr.id,
    jsonb_build_object('template', tpl.name, 'steps', added, 'kickoff', kickoff));
  return jsonb_build_object('added', added, 'kickoffDate', kickoff);
end;
$$;

alter table portal.step_templates enable row level security;
alter table portal.step_template_items enable row level security;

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
