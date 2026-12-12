-- Automations: more triggers and actions (0087). NOT applied yet: waits for the owner's decision card.
-- Apply after 0086. Replaces functions only where noted; no existing row changes. Everything new starts Off.
--
--  1. Four new triggers:
--       file_uploaded    a client file is ready (a client upload, never one the owner added)
--       step_overdue     a step waiting on the client has passed its date. It follows the follow-up timing row
--                        "step_nudge" (days after the date, a contact can have their own or none). One event per
--                        step ever, so a step can be nudged once.
--       client_message   a client wrote in the project conversation
--       stage_completed  the last open step of a project is done
--  2. Two new actions:
--       change_stage            move the project to the Project stage (the same function as the button; it
--                               refuses while steps are open, and the run log says so)
--       add_steps_from_template the Worker adds the steps of a step list (src/lib/automationTemplates.ts)
--     A rule keeps its action's settings in action_config.
--  3. Once-only: for the new triggers the queue key is rule + the event's own key, so one item can never send the
--     same email twice, however often the 5-minute schedule runs. Older triggers keep their keys.
--  4. A starter email for the gentle nudge, and the timing row step_nudge.
-- Every UPDATE has a WHERE clause (the API layer refuses one without).

-- ---------------------------------------------------------------- widen

alter table portal.automation_events drop constraint if exists automation_events_kind_check;
alter table portal.automation_events add constraint automation_events_kind_check
  check (kind in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed',
                  'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet',
                  'file_uploaded', 'step_overdue', 'client_message', 'stage_completed'));

alter table portal.automation_rules drop constraint if exists automation_rules_trigger_check;
alter table portal.automation_rules add constraint automation_rules_trigger_check
  check (trigger in ('lead_stage', 'call_booked', 'proposal_sent', 'step_done', 'deliverable_approved', 'project_closed',
                     'invoice_sent', 'invoice_paid', 'call_cancelled', 'call_missed', 'deal_quiet',
                     'file_uploaded', 'step_overdue', 'client_message', 'stage_completed'));

alter table portal.automation_rules drop constraint if exists automation_rules_action_check;
alter table portal.automation_rules add constraint automation_rules_action_check
  check (action in ('send_email', 'create_task', 'notify_owner', 'change_stage', 'add_steps_from_template'));

alter table portal.automation_rules add column if not exists action_config jsonb not null default '{}'::jsonb;
alter table portal.automation_rules drop constraint if exists rules_config_matches_action;
alter table portal.automation_rules add constraint rules_config_matches_action check (
  jsonb_typeof(action_config) = 'object'
  and (action <> 'change_stage' or action_config ->> 'phase' = 'project')
  and (action <> 'add_steps_from_template' or action_config ->> 'templateId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'));

alter table portal.automation_log drop constraint if exists automation_log_result_check;
alter table portal.automation_log add constraint automation_log_result_check
  check (result in ('sent', 'task_created', 'owner_notified', 'skipped', 'failed', 'stage_changed', 'steps_added'));

insert into portal.follow_up_timing (key, label, what, days, factory_days, sort)
values ('step_nudge', 'A step is waiting on the client', 'One gentle nudge email, counted from the step date', 2, 2, 9)
on conflict (key) do nothing;

insert into portal.automation_templates (name, subject, body)
select 'Gentle nudge about a waiting step', 'A step is ready for you when you have a moment',
       E'Hello {firstName},\n\nThere is a step waiting for you in your portal for {organization}. Whenever you have a moment, you can open it and take it from there.\n\nIf something is unclear or the timing does not suit you, reply to this email and we will sort it out together. There is no rush on your side.\n\nWarm regards,\n{ownerName}'
 where not exists (select 1 from portal.automation_templates t where t.name = 'Gentle nudge about a waiting step');

-- ---------------------------------------------------------------- recording the new events

create or replace function portal.trg_auto_file() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'ready' and new.folder = 'from_client' and new.uploaded_by_person is not null
     and (tg_op = 'INSERT' or old.status is distinct from 'ready') then
    perform portal.emit_automation_event('file_uploaded', new.organization_id, new.id::text,
      jsonb_build_object('projectId', new.project_id), coalesce(new.ready_at, now()));
  end if;
  return new;
end;
$$;
drop trigger if exists automation_file on portal.documents;
create trigger automation_file after insert or update of status on portal.documents
  for each row execute function portal.trg_auto_file();

create or replace function portal.trg_auto_client_message() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.author_person_id is not null then
    perform portal.emit_automation_event('client_message', new.organization_id, new.id::text,
      jsonb_build_object('projectId', new.project_id), new.created_at);
  end if;
  return new;
end;
$$;
drop trigger if exists automation_client_message on portal.project_comments;
create trigger automation_client_message after insert on portal.project_comments
  for each row execute function portal.trg_auto_client_message();

-- Same as 0059, plus: when the last open step of a project is done, "stage_completed" (once per project and stage).
create or replace function portal.trg_auto_step() returns trigger
language plpgsql
set search_path = ''
as $$
declare pr portal.projects;
begin
  if new.status = 'done' and old.status is distinct from 'done' then
    select * into pr from portal.projects where id = new.project_id;
    if pr.id is not null then
      perform portal.emit_automation_event('step_done', pr.organization_id, new.id::text, '{}'::jsonb);
      if pr.phase <> 'closed' and not exists (select 1 from portal.steps x where x.project_id = pr.id and x.status = 'open') then
        perform portal.emit_automation_event('stage_completed', pr.organization_id, pr.id::text || ':' || pr.phase,
          jsonb_build_object('projectId', pr.id, 'phase', pr.phase));
      end if;
    end if;
  end if;
  return new;
end;
$$;

-- Steps waiting on the client that are past their date by the nudge days. Called by the Worker before it reads
-- events. Only while a rule for it is On, and only steps from the last 14 days (an old backlog is not nudged when a
-- rule is first switched on). The event key is the step, so a step is recorded once and nudged once.
create or replace function portal.automation_detect_overdue(p jsonb) returns integer
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  s record;
  days integer;
  made integer := 0;
begin
  if not exists (select 1 from portal.automation_rules r where r.enabled and r.archived_at is null and r.trigger = 'step_overdue') then
    return 0;
  end if;
  for s in
    select st.id as step_id, st.due_at, pr.id as project_id, pr.organization_id
      from portal.steps st
      join portal.projects pr on pr.id = st.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id
     where st.status = 'open' and st.due_at is not null and st.for_whom <> 'owner'
       and st.due_at <= at_time and st.due_at > at_time - interval '14 days'
       and o.lifecycle = 'client' and o.archived_at is null
       and portal.step_state(st) in ('not_started', 'in_progress')
  loop
    days := portal.follow_up_days(s.organization_id, 'step_nudge');
    continue when days is null;
    if s.due_at + make_interval(days => days) <= at_time then
      perform portal.emit_automation_event('step_overdue', s.organization_id, s.step_id::text,
        jsonb_build_object('projectId', s.project_id, 'stepId', s.step_id), s.due_at);
      made := made + 1;
    end if;
  end loop;
  return made;
end;
$$;

-- ---------------------------------------------------------------- the queue key

create or replace function portal.automation_enqueue(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  it jsonb;
  r portal.automation_rules;
  ev portal.automation_events;
  key text;
  qid uuid;
  made integer := 0;
begin
  for it in select value from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    select * into r from portal.automation_rules where id = (it ->> 'ruleId')::uuid and enabled and archived_at is null;
    select * into ev from portal.automation_events where seq = (it ->> 'eventSeq')::bigint;
    continue when r.id is null or ev.seq is null;
    -- once per rule and item for the item-based triggers; older triggers keep their keys (one email per rule and contact)
    key := case when ev.kind in ('file_uploaded', 'step_overdue', 'client_message', 'stage_completed')
                  then 'item:' || r.id::text || ':' || ev.event_key
                when r.action = 'send_email' then 'email:' || r.id::text || ':' || ev.organization_id::text
                else 'event:' || r.id::text || ':' || ev.seq::text end;
    insert into portal.automation_queue (rule_id, event_seq, organization_id, run_key, fire_at)
    values (r.id, ev.seq, ev.organization_id, key, (it ->> 'fireAt')::timestamptz)
    on conflict (run_key) do nothing
    returning id into qid;
    if qid is not null then made := made + 1;
    else perform portal.automation_log_row(r, ev.organization_id, 'skipped', 'already_done', null);
    end if;
    qid := null;
  end loop;
  for it in select value from jsonb_array_elements(coalesce(p -> 'skipped', '[]'::jsonb)) loop
    select * into r from portal.automation_rules where id = (it ->> 'ruleId')::uuid;
    select * into ev from portal.automation_events where seq = (it ->> 'eventSeq')::bigint;
    continue when r.id is null or ev.seq is null;
    perform portal.automation_log_row(r, ev.organization_id, 'skipped', left(it ->> 'reason', 60), null);
  end loop;
  update portal.automation_settings
     set last_event_seq = greatest(last_event_seq, coalesce((p ->> 'upToSeq')::bigint, 0)), updated_at = portal.p_now(p) where id;
  return jsonb_build_object('queued', made);
end;
$$;

-- ---------------------------------------------------------------- what is due

-- Same as 0069, plus: the step is checked again for "step_overdue", and the two new actions. A change of stage is
-- done here. Adding steps from a list is handed to the Worker as {kind: 'apply_template', ...} next to the emails
-- (an email has no kind); the Worker reports back with automation_result.
create or replace function portal.automation_due(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  today date := (at_time at time zone 'America/New_York')::date;
  q portal.automation_queue;
  r portal.automation_rules;
  ev portal.automation_events;
  o portal.organizations;
  dl portal.crm_deals;
  why text;
  mail jsonb := '[]'::jsonb;
  who jsonb;
  tpl portal.automation_templates;
  pid uuid;
  owner_id uuid;
begin
  if portal.automation_in_window(at_time) is not true then return '[]'::jsonb; end if;
  if (select paused from portal.automation_settings) then return '[]'::jsonb; end if;
  update portal.automation_queue set state = 'skipped'
   where state in ('queued', 'failed') and fire_at < at_time - interval '7 days';

  for q in
    select * from portal.automation_queue
     where (state in ('queued', 'failed') or (state = 'sending' and claimed_at < at_time - interval '15 minutes'))
       and tries < 3 and fire_at <= at_time
     order by fire_at, id limit 50
     for update skip locked
  loop
    select * into r from portal.automation_rules where id = q.rule_id;
    select * into ev from portal.automation_events where seq = q.event_seq;
    select * into o from portal.organizations where id = q.organization_id;
    select * into dl from portal.crm_deals d where d.organization_id = q.organization_id order by d.created_at desc limit 1;
    why := null;
    if not r.enabled or r.archived_at is not null then why := 'rule_off';
    elsif ev.kind = 'call_booked' then
      if not exists (select 1 from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid' and b.status = 'booked') then why := 'call_cancelled';
      elsif (select b.starts_at from portal.crm_bookings b where b.uid = ev.detail ->> 'bookingUid') + make_interval(days => r.wait_days) > at_time then
        continue;
      end if;
    elsif ev.kind in ('call_cancelled', 'call_missed') then
      if exists (select 1 from portal.crm_bookings b where b.organization_id = q.organization_id and b.status = 'booked' and b.starts_at > at_time) then why := 'already_rebooked'; end if;
    elsif ev.kind = 'deal_quiet' then
      if dl.id is distinct from (ev.detail ->> 'dealId')::uuid or dl.stage is distinct from ev.detail ->> 'stage' then why := 'stage_changed';
      elsif portal.deal_last_activity(dl.id) > (ev.detail ->> 'lastActivityAt')::timestamptz then why := 'no_longer_quiet';
      elsif dl.follow_up_on is not null and dl.follow_up_on >= today then why := 'follow_up_date_set';
      end if;
    elsif ev.kind = 'step_overdue' then
      -- the step must still be open, and still waiting on the client
      if not exists (select 1 from portal.steps st
                      join portal.projects pr on pr.id = st.project_id and pr.phase <> 'closed'
                     where st.id = (ev.detail ->> 'stepId')::uuid and st.status = 'open'
                       and portal.step_state(st) in ('not_started', 'in_progress')) then why := 'step_no_longer_waiting';
      end if;
    end if;
    if why is null and r.cond_stage is not null and r.cond_stage is distinct from dl.stage then why := 'stage_changed'; end if;
    if why is null and r.timing_key is not null and r.trigger <> 'deal_quiet' and portal.follow_up_days(q.organization_id, r.timing_key) is null then why := 'no_follow_up'; end if;
    if why is null and r.action = 'send_email' then why := portal.automation_email_block(q.organization_id); end if;
    if why is not null then
      update portal.automation_queue set state = 'skipped' where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'skipped', why, q.id);
      continue;
    end if;

    if r.action = 'create_task' then
      insert into portal.crm_tasks (organization_id, title, due_on)
      values (q.organization_id, left(replace(r.task_title, '{organization}', o.name), 300), today);
      update portal.automation_queue set state = 'done', tries = tries + 1, claimed_at = at_time where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'task_created', null, q.id);
    elsif r.action = 'notify_owner' then
      perform portal.notify_owners(q.organization_id, 'automation', left('Automation: ' || r.name || ' (' || o.name || ')', 200), q.id);
      update portal.automation_queue set state = 'done', tries = tries + 1, claimed_at = at_time where id = q.id;
      perform portal.automation_log_row(r, q.organization_id, 'owner_notified', null, q.id);
    elsif r.action in ('change_stage', 'add_steps_from_template') then
      -- the project the event is about, else the newest project of the contact that is not closed
      pid := coalesce(
        (select pr.id from portal.projects pr where pr.id = nullif(ev.detail ->> 'projectId', '')::uuid and pr.organization_id = q.organization_id),
        (select pr.id from portal.projects pr where pr.organization_id = q.organization_id and pr.phase <> 'closed' order by pr.created_at desc limit 1));
      if pid is null then
        update portal.automation_queue set state = 'skipped' where id = q.id;
        perform portal.automation_log_row(r, q.organization_id, 'skipped', 'no_project', q.id);
        continue;
      end if;
      if r.action = 'change_stage' then
        select a.id into owner_id from portal.admins a where a.active and a.role = 'owner' order by a.created_at limit 1;
        begin
          perform portal.admin_move_to_project_phase(jsonb_build_object('projectId', pid, 'adminId', owner_id));
          why := null;
        exception when others then
          why := left(regexp_replace(sqlerrm, '^portal:', ''), 60);
        end;
        update portal.automation_queue set state = case when why is null then 'done' else 'skipped' end,
               tries = tries + 1, claimed_at = at_time where id = q.id;
        perform portal.automation_log_row(r, q.organization_id, case when why is null then 'stage_changed' else 'skipped' end, why, q.id);
      else
        if jsonb_array_length(mail) >= 25 then continue; end if;
        update portal.automation_queue set state = 'sending', tries = tries + 1, claimed_at = at_time where id = q.id;
        mail := mail || jsonb_build_object(
          'id', q.id, 'kind', 'apply_template', 'projectId', pid,
          'templateId', r.action_config ->> 'templateId', 'organizationName', o.name);
      end if;
    else
      if jsonb_array_length(mail) >= 25 then continue; end if;
      select * into tpl from portal.automation_templates where id = r.template_id;
      who := portal.automation_recipient(q.organization_id);
      update portal.automation_queue set state = 'sending', tries = tries + 1, claimed_at = at_time where id = q.id;
      mail := mail || jsonb_build_object(
        'id', q.id, 'toEmail', who ->> 'email', 'toName', who ->> 'name', 'organizationName', o.name,
        'subject', tpl.subject, 'body', tpl.body);
    end if;
  end loop;
  return mail;
end;
$$;

-- The Worker's report on one claimed item. New: "permanent" (do not retry, for "not available") and "reason".
create or replace function portal.automation_result(p jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare
  q portal.automation_queue;
  r portal.automation_rules;
begin
  select * into q from portal.automation_queue where id = (p ->> 'queueId')::uuid for update;
  if not found or q.state <> 'sending' then return; end if;
  select * into r from portal.automation_rules where id = q.rule_id;
  if coalesce((p ->> 'sent')::boolean, false) then
    update portal.automation_queue set state = 'done' where id = q.id;
    perform portal.automation_log_row(r, q.organization_id, case when r.action = 'add_steps_from_template' then 'steps_added' else 'sent' end, null, q.id);
  elsif q.tries >= 3 or coalesce((p ->> 'permanent')::boolean, false) then
    update portal.automation_queue set state = 'gave_up' where id = q.id;
    perform portal.automation_log_row(r, q.organization_id, 'failed',
      coalesce(left(regexp_replace(coalesce(p ->> 'reason', ''), '[^a-z_]', '', 'g'), 60), 'gave_up_after_3_tries'), q.id);
  else
    update portal.automation_queue set state = 'failed' where id = q.id;
  end if;
end;
$$;

-- ---------------------------------------------------------------- the screen

create or replace function portal.admin_save_automation_rule(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  rid uuid := nullif(p ->> 'id', '')::uuid;
  act text := p ->> 'action';
  trg text := p ->> 'trigger';
  stg text := nullif(p ->> 'triggerStage', '');
  tk text := nullif(p ->> 'timingKey', '');
  wait integer := coalesce((p ->> 'waitDays')::integer, 0);
  cfg jsonb := '{}'::jsonb;
begin
  perform portal.require_owner(admin_id);
  if act = 'send_email' and not exists (select 1 from portal.automation_templates t where t.id = nullif(p ->> 'templateId', '')::uuid and t.archived_at is null) then
    perform portal.err('invalid_input');
  end if;
  if act = 'change_stage' then
    if p -> 'actionConfig' ->> 'phase' is distinct from 'project' then perform portal.err('invalid_input'); end if;
    cfg := jsonb_build_object('phase', 'project');
  elsif act = 'add_steps_from_template' then
    if not exists (select 1 from portal.step_templates t
                    where t.id::text = p -> 'actionConfig' ->> 'templateId' and t.active) then
      perform portal.err('invalid_input');
    end if;
    cfg := jsonb_build_object('templateId', p -> 'actionConfig' ->> 'templateId');
  end if;
  if trg = 'deal_quiet' then
    tk := case stg when 'in_conversation' then 'quiet_qualified' when 'proposal_sent' then 'quiet_proposal' else null end;
    if tk is null then perform portal.err('invalid_input'); end if;
    wait := 0;
  elsif trg = 'step_overdue' then
    -- the nudge days come from the timing row, one place for every contact
    tk := 'step_nudge';
    select t.days into wait from portal.follow_up_timing t where t.key = tk;
  elsif tk is not null then
    select t.days into wait from portal.follow_up_timing t where t.key = tk and t.for_rules;
    if not found then perform portal.err('invalid_input'); end if;
  end if;
  if rid is null then
    insert into portal.automation_rules (name, trigger, trigger_stage, wait_days, timing_key, cond_lifecycle, cond_stage, cond_source, cond_tag, action, template_id, task_title, action_config)
    values (trim(p ->> 'name'), trg, stg, wait, tk,
            nullif(p ->> 'condLifecycle', ''), nullif(p ->> 'condStage', ''), nullif(trim(coalesce(p ->> 'condSource', '')), ''), nullif(trim(coalesce(p ->> 'condTag', '')), ''),
            act, case when act = 'send_email' then (p ->> 'templateId')::uuid end,
            case when act = 'create_task' then trim(p ->> 'taskTitle') end, cfg)
    returning id into rid;
  else
    update portal.automation_rules
       set name = trim(p ->> 'name'), trigger = trg, trigger_stage = stg, wait_days = wait, timing_key = tk,
           cond_lifecycle = nullif(p ->> 'condLifecycle', ''),
           cond_stage = nullif(p ->> 'condStage', ''), cond_source = nullif(trim(coalesce(p ->> 'condSource', '')), ''),
           cond_tag = nullif(trim(coalesce(p ->> 'condTag', '')), ''), action = act,
           template_id = case when act = 'send_email' then (p ->> 'templateId')::uuid end,
           task_title = case when act = 'create_task' then trim(p ->> 'taskTitle') end,
           action_config = cfg
     where id = rid and archived_at is null;
    if not found then perform portal.err('not_found'); end if;
  end if;
  perform portal.log_activity(null, admin_id, 'automation_rule_saved', 'automation_rule', rid);
  return portal.admin_automations(p);
end;
$$;

-- Same as 0071, plus each rule's actionConfig, the step list's name for display, and the step lists to choose from.
create or replace function portal.admin_automations(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'paused', (select paused from portal.automation_settings),
    'lostKeepDays', (select lost_keep_days from portal.automation_settings),
    'rules', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', r.id, 'name', r.name, 'enabled', r.enabled, 'trigger', r.trigger, 'triggerStage', r.trigger_stage,
          'waitDays', r.wait_days, 'condLifecycle', r.cond_lifecycle, 'condStage', r.cond_stage,
          'condSource', r.cond_source, 'condTag', r.cond_tag, 'action', r.action, 'templateId', r.template_id,
          'templateName', t.name, 'taskTitle', r.task_title, 'timingKey', r.timing_key,
          'actionConfig', r.action_config,
          'actionTemplateName', case when r.action = 'add_steps_from_template'
             then (select st.name from portal.step_templates st where st.id::text = r.action_config ->> 'templateId') end,
          'lastRunAt', (select max(l.created_at) from portal.automation_log l where l.rule_id = r.id))
        order by r.created_at, r.id)
        from portal.automation_rules r left join portal.automation_templates t on t.id = r.template_id
       where r.archived_at is null), '[]'::jsonb),
    'templates', coalesce((
      select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'subject', t.subject, 'body', t.body,
          'usedBy', (select count(*) from portal.automation_rules r where r.template_id = t.id and r.archived_at is null))
        order by t.created_at, t.id)
        from portal.automation_templates t where t.archived_at is null), '[]'::jsonb),
    -- the step lists a rule can add to a project
    'stepLists', coalesce((select jsonb_agg(jsonb_build_object('id', st.id, 'name', st.name) order by st.name, st.id)
        from portal.step_templates st where st.active), '[]'::jsonb),
    'log', coalesce((
      select jsonb_agg(jsonb_build_object('id', x.id, 'ruleName', x.rule_name, 'organizationId', x.organization_id,
          'contact', x.organization_name, 'trigger', x.trigger, 'action', x.action, 'result', x.result, 'reason', x.reason, 'at', x.created_at)
        order by x.id desc)
        from (select * from portal.automation_log order by id desc limit 100) x), '[]'::jsonb));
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
