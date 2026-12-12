-- Staff drafts and the Won set-up draft (A5). NOT applied yet: waits for the owner's OK.
-- Apply after 0092. Adds one table (portal.staff_drafts) and five functions, and one trigger on crm_deals.
-- A staff draft is text the owner reviews and sends BY HAND. Nothing here sends an email or a message, creates a
-- project, changes a stage, or shows anything to a client: the table has RLS on with no policy, and no client
-- function reads it.
--
-- When a deal moves to Won (any way: the board, the batch move, a drop), and the contact has no project yet, the
-- trigger writes:
--   1. a "welcome" draft: a short calm welcome text for the owner to edit, plus the set-up it suggests (project
--      name, and the service step list whose service name appears in the deal's title or need, if one does);
--   2. one task on Today: "Review the welcome draft for <name>";
--   3. a line in the activity log ("won_setup_drafted").
-- The project itself is still made by the Invite step (it needs people and an approver). Undo = Discard the draft
-- (admin_resolve_draft with status discarded, which also ticks the task); Restore brings it back.
-- A deal that is already Won again, or whose contact already has a project (the Invite step made it), gets nothing.
-- Every UPDATE has a WHERE clause. Grants are last, as in every migration.

create table portal.staff_drafts (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('welcome', 'weekly_update')),
  organization_id uuid not null references portal.organizations (id),
  project_id uuid references portal.projects (id),
  -- What makes the draft once-only: the deal for a welcome, the week's Friday for a weekly update.
  period_key text not null check (length(period_key) between 1 and 60),
  title text not null check (length(trim(title)) between 1 and 200),
  subject text not null default '' check (length(subject) <= 200),
  body text not null check (length(body) between 1 and 8000),
  details jsonb not null default '{}'::jsonb,
  status text not null default 'draft' check (status in ('draft', 'sent', 'discarded')),
  task_id uuid references portal.crm_tasks (id),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references portal.admins (id)
);
create unique index staff_drafts_once on portal.staff_drafts (kind, organization_id, period_key);
create index staff_drafts_open_idx on portal.staff_drafts (created_at desc) where status = 'draft';
alter table portal.staff_drafts enable row level security;

create or replace function portal.first_name_of(full_name text) returns text
language sql
immutable
set search_path = ''
as $$
  select coalesce(nullif(split_part(btrim(coalesce(full_name, '')), ' ', 1), ''), 'there');
$$;

-- The trigger: a deal just became Won.
create or replace function portal.trg_won_setup() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  org portal.organizations;
  tpl portal.step_templates;
  who text;
  draft_id uuid;
  new_task uuid;
  steps_n integer := 0;
  today date;
  text_body text;
begin
  if new.stage <> 'won' or old.stage = 'won' then return new; end if;
  select * into org from portal.organizations where id = new.organization_id;
  if not found or org.archived_at is not null then return new; end if;
  if exists (select 1 from portal.projects pr where pr.organization_id = org.id) then return new; end if;

  select * into tpl from portal.step_templates t
   where t.service is not null and t.active
     and position(lower(t.service) in lower(new.title || ' ' || coalesce(new.need, ''))) > 0
   order by t.created_at limit 1;
  if tpl.id is not null then
    select count(*) into steps_n from portal.step_template_items i where i.template_id = tpl.id;
  end if;
  select c.name into who from portal.crm_contacts c where c.organization_id = org.id order by c.is_main desc, c.created_at limit 1;

  text_body := 'Hello ' || portal.first_name_of(who) || E',\n\n'
    || 'Thank you for choosing to work with us on ' || new.title || E'. I am glad to get started.\n\n'
    || E'Next, I will set up your project space in the portal. You will get a separate email with a link and a 6-digit sign-in code. '
    || E'Each step shows up there as it comes up, with who it is for and when.\n\n'
    || case when tpl.id is not null then 'The first steps follow our usual plan for ' || tpl.service || E'.\n\n' else '' end
    || E'If you have a question before then, reply to this email and I will get back to you.\n\nWarm regards,';

  insert into portal.staff_drafts (kind, organization_id, period_key, title, subject, body, details)
  values ('welcome', org.id, new.id::text, 'Welcome draft for ' || org.name, 'Welcome, and what happens next', text_body,
          jsonb_build_object('dealId', new.id, 'projectName', new.title,
                             'templateId', tpl.id, 'templateName', tpl.service, 'stepCount', steps_n))
  on conflict (kind, organization_id, period_key) do nothing
  returning id into draft_id;
  if draft_id is null then return new; end if;

  today := (now() at time zone 'America/New_York')::date;
  insert into portal.crm_tasks (organization_id, title, due_on)
  values (org.id, left('Review the welcome draft for ' || org.name, 300), today)
  returning id into new_task;
  update portal.staff_drafts set task_id = new_task where id = draft_id;
  perform portal.log_activity(org.id, null, 'won_setup_drafted', 'deal', new.id,
    jsonb_build_object('draftId', draft_id, 'template', tpl.service));
  return new;
end;
$$;
drop trigger if exists crm_deals_won_setup on portal.crm_deals;
create trigger crm_deals_won_setup after update of stage on portal.crm_deals
  for each row execute function portal.trg_won_setup();

-- Open drafts, newest first. Any staff member can read; the optional "kind" narrows it.
create or replace function portal.admin_list_drafts(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('drafts', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', d.id, 'kind', d.kind, 'organizationId', d.organization_id, 'organizationName', o.name,
             'projectId', d.project_id, 'title', d.title, 'subject', d.subject, 'body', d.body,
             'details', d.details, 'status', d.status, 'createdAt', d.created_at) order by d.created_at desc, d.id)
      from portal.staff_drafts d join portal.organizations o on o.id = d.organization_id
     where d.status = 'draft' and (nullif(p ->> 'kind', '') is null or d.kind = p ->> 'kind')), '[]'::jsonb));
end;
$$;

-- Mark a draft sent (the owner sent it by hand), discard it, or bring it back. Owner only. Nothing is sent here.
create or replace function portal.admin_resolve_draft(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  want text := p ->> 'status';
  d portal.staff_drafts;
begin
  perform portal.require_owner(admin_id);
  if want is null or want not in ('draft', 'sent', 'discarded') then perform portal.err('invalid_input'); end if;
  select * into d from portal.staff_drafts where id = (p ->> 'draftId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.status = want then return jsonb_build_object('status', d.status); end if;
  update portal.staff_drafts
     set status = want,
         resolved_at = case when want = 'draft' then null else portal.p_now(p) end,
         resolved_by = case when want = 'draft' then null else admin_id end
   where id = d.id;
  if d.task_id is not null then
    update portal.crm_tasks set done_at = case when want = 'draft' then null else portal.p_now(p) end where id = d.task_id;
  end if;
  perform portal.log_activity(d.organization_id, admin_id,
    case want when 'sent' then 'draft_marked_sent' when 'discarded' then 'draft_discarded' else 'draft_restored' end,
    'draft', d.id, jsonb_build_object('kind', d.kind));
  return jsonb_build_object('status', want);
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
