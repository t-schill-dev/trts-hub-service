-- Four kinds of step, named by what the client does:
--   info           Information: nothing to do (may carry a link or a file)
--   approval       Review and approve: the client opens it, then Approve or Request changes (absorbs 'acknowledge')
--   upload_request Send documents: closes by itself when the last item arrives (sync_upload_step)
--   external_link  Client action: sign, pay, book or other; the link slot sets the wording
-- A step the client asked changes on stays open and waits on the owner until the owner sends it again.
alter table portal.steps add column changes_requested_at timestamptz;
update portal.steps set type = 'approval' where type = 'acknowledge';
update portal.step_template_items set type = 'approval' where type = 'acknowledge';

-- Finishing a step clears an open change request.
create function portal.steps_clear_change_request() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status <> 'open' then new.changes_requested_at := null; end if;
  return new;
end;
$$;
create trigger steps_clear_change_request before insert or update on portal.steps
  for each row execute function portal.steps_clear_change_request();

create or replace function portal.step_state(s portal.steps) returns text
language sql
stable
set search_path = ''
as $$
  select case
    when s.status = 'done' then 'done'
    when s.status = 'skipped' then 'skipped'
    when portal.step_locked(s) then 'locked'
    -- the client asked for changes to an approval: the owner's turn until it is sent again
    when s.type = 'approval' and s.changes_requested_at is not null then 'waiting_on_owner'
    when s.for_whom = 'owner' then 'waiting_on_owner'
    -- the owner still has to add the link, or list the documents needed
    when s.type = 'external_link' and s.link is null then 'waiting_on_owner'
    when s.type = 'upload_request' and not exists (
      select 1 from portal.upload_request_items i where i.step_id = s.id) then 'waiting_on_owner'
    when s.type = 'external_link' and s.client_opened_at is not null then 'waiting_on_owner'
    when s.type = 'upload_request' and exists (
      select 1 from portal.upload_request_items i where i.step_id = s.id and i.status = 'received')
      then 'in_progress'
    else 'not_started'
  end;
$$;

create or replace function portal.step_json(s portal.steps) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', s.id, 'type', s.type, 'forWhom', s.for_whom, 'title', s.title, 'body', s.body,
    'link', s.link, 'linkSlot', s.link_slot, 'sortOrder', s.sort_order, 'dueAt', s.due_at,
    'status', s.status, 'state', portal.step_state(s),
    'completedAt', s.completed_at,
    'completedByName', (select nullif(x.display_name, '') from portal.people x where x.id = s.completed_by),
    'completedByOwner', s.completed_by_admin is not null,
    'signingProvider', s.signing_provider, 'linkSentAt', s.link_sent_at,
    'clientOpenedAt', s.client_opened_at, 'changesRequested', s.changes_requested_at is not null, 'unlocksAfterStepId', s.unlocks_after_step_id,
    'items', case when s.type = 'upload_request' then portal.upload_items_json(s.id) else '[]'::jsonb end);
$$;

create or replace function portal.client_steps(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then
    return jsonb_build_object('phase', null, 'steps', '[]'::jsonb);
  end if;
  return jsonb_build_object(
    'phase', pr.phase,
    'steps', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', (r.step).id, 'type', (r.step).type, 'title', (r.step).title, 'body', (r.step).body,
          'link', (r.step).link, 'linkSlot', (r.step).link_slot, 'state', r.state, 'forYou', r.for_you, 'changesRequested', (r.step).changes_requested_at is not null,
          'signingProvider', (r.step).signing_provider,
          'completedAt', (r.step).completed_at,
          'completedByName', (select nullif(x.display_name, '') from portal.people x
                               where x.id = (r.step).completed_by),
          'lockedByTitle', case when r.state = 'locked' then
              (select b.title from portal.steps b where b.id = (r.step).unlocks_after_step_id) end,
          'lockedBySlot', case when r.state = 'locked' then
              (select b.link_slot from portal.steps b where b.id = (r.step).unlocks_after_step_id) end,
          'items', case when (r.step).type = 'upload_request'
                        then portal.upload_items_json((r.step).id) else '[]'::jsonb end)
        order by (r.step).sort_order)
      from portal.client_step_rows(pr, person_id) r), '[]'::jsonb));
end;
$$;

create or replace function portal.admin_add_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  v_title text := trim(coalesce(p ->> 'title', ''));
  v_type text := coalesce(nullif(p ->> 'type', ''), 'approval');
  v_for text := coalesce(nullif(p ->> 'forWhom', ''), 'client_team');
  v_link text := nullif(trim(coalesce(p ->> 'link', '')), '');
  v_slot text := case when p ->> 'type' = 'external_link' then nullif(p ->> 'linkSlot', '') end;
  v_due date := nullif(p ->> 'dueOn', '')::date;
  at_time timestamptz := portal.p_now(p);
  next_order integer;
  new_id uuid;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  if v_title = '' or length(v_title) > 200 then perform portal.err('invalid_title'); end if;
  if v_type not in ('upload_request', 'external_link', 'acknowledge', 'approval', 'info') then perform portal.err('invalid_type'); end if;
  if v_for not in ('client_team', 'approver', 'owner') then perform portal.err('invalid_for_whom'); end if;
  if v_slot is not null and v_slot not in ('agreement', 'deposit_invoice', 'kickoff') then perform portal.err('invalid_input'); end if;
  if v_link is not null and v_type not in ('external_link', 'info', 'approval') then perform portal.err('wrong_step_type'); end if;

  select coalesce(max(sort_order), 0) + 1 into next_order from portal.steps where project_id = pr.id;
  insert into portal.steps (project_id, type, for_whom, title, body, link, link_slot, signing_provider, link_sent_at, sort_order, status, completed_at, due_at)
  values (pr.id, v_type, v_for, v_title, coalesce(p ->> 'body', ''), v_link, v_slot,
          case when v_slot = 'agreement' and v_link is not null then 'pandadoc' end,
          case when v_slot = 'agreement' and v_link is not null then at_time end, next_order,
          case when v_type = 'info' then 'done' else 'open' end,
          case when v_type = 'info' then at_time end,
          case when v_due is not null then portal.due_from_kickoff(v_due, 0) end)
  returning id into new_id;
  perform portal.log_activity(pr.organization_id, admin_id, 'step_added', 'step', new_id, jsonb_build_object('title', v_title));
  return jsonb_build_object('id', new_id);
end;
$$;

create or replace function portal.admin_update_step_details(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  v_title text;
  v_for text;
  v_link text;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  v_title := case when p ? 'title' then trim(coalesce(p ->> 'title', '')) else s.title end;
  v_for := case when p ? 'forWhom' then p ->> 'forWhom' else s.for_whom end;
  v_link := case when p ? 'link' then nullif(trim(coalesce(p ->> 'link', '')), '') else s.link end;
  if v_link is distinct from s.link and s.type not in ('external_link', 'info', 'approval') then perform portal.err('wrong_step_type'); end if;
  if v_title = '' or length(v_title) > 200 then perform portal.err('invalid_title'); end if;
  if v_for not in ('client_team', 'approver', 'owner') then perform portal.err('invalid_for_whom'); end if;
  update portal.steps
     set title = v_title,
         for_whom = v_for,
         link = v_link,
         body = case when p ? 'body' then coalesce(p ->> 'body', '') else body end,
         due_at = case when p ? 'dueOn' then
                    (case when nullif(p ->> 'dueOn', '') is null then null else portal.due_from_kickoff((p ->> 'dueOn')::date, 0) end)
                  else due_at end
   where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_edited', 'step', s.id, jsonb_build_object('title', v_title));
  return jsonb_build_object('ok', true);
end;
$$;

-- The client approves, or asks for changes with a note. Only an open approval step that is theirs.
create function portal.client_decide_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  decision text := p ->> 'decision';
  note text := nullif(trim(coalesce(p ->> 'comment', '')), '');
  s portal.steps;
  org uuid;
begin
  if decision not in ('approve', 'changes') then perform portal.err('invalid_input'); end if;
  s := portal.client_step_for_update(person_id, (p ->> 'stepId')::uuid);
  if s.type <> 'approval' then perform portal.err('wrong_step_type'); end if;
  if s.status <> 'open' then perform portal.err('step_not_open'); end if;
  if portal.step_locked(s) then perform portal.err('step_locked'); end if;
  select organization_id into org from portal.projects where id = s.project_id;
  if decision = 'approve' then
    update portal.steps
       set status = 'done', completed_by = person_id, completed_by_admin = null, completed_at = portal.p_now(p)
     where id = s.id;
    perform portal.log_person_activity(org, person_id, 'step_approved', 'step', s.id, jsonb_build_object('title', s.title));
  else
    if note is null or length(note) > 2000 then perform portal.err('invalid_input'); end if;
    insert into portal.step_comments (step_id, organization_id, author_person_id, body)
    values (s.id, org, person_id, note);
    update portal.steps set changes_requested_at = portal.p_now(p), comments_on = true where id = s.id;
    perform portal.log_person_activity(org, person_id, 'step_changes_requested', 'step', s.id, jsonb_build_object('title', s.title));
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- The owner has changed what the client asked about and sends it for review again.
create function portal.admin_resubmit_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  if s.type <> 'approval' then perform portal.err('wrong_step_type'); end if;
  update portal.steps set changes_requested_at = null where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_resubmitted', 'step', s.id, jsonb_build_object('title', s.title));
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
