-- A "No show" stage, after "Get to know call" (stage word: no_show, in the Lead group). NOT applied yet: waits for the owner's decision card.
--
--  1. The stage word no_show is allowed on deals, on automation rules ("when a contact moves to..." and the stage
--     condition), in the stage label ("No show"), the category (Lead), the board move and the bulk move.
--  2. The "No show" button on a booked call (0120) now also moves a New, Contacted or Get to know call deal to No show,
--     when no other call is booked, and writes the stage line on the timeline. It replaces the function from 0120.
--  3. A manual move to No show (the board, the contact page) records the same "call missed" event, so the rebooking
--     rule works the same way for a hand move and for the button. Moving a contact out of No show before the email
--     is due stops that email ("stage changed" in the log). A new Cal.com booking moves No show back to Get to know call.
--  4. Nothing is sent by this migration: the "Rebook after a missed call" rule stays as the owner has it (Off by default).

alter table portal.crm_deals drop constraint crm_deals_stage_check;
alter table portal.crm_deals add constraint crm_deals_stage_check check (stage in
  ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'proposal_sent',
   'won', 'nurture', 'lost', 'rfp_applied', 'rfp_expired'));

alter table portal.automation_rules drop constraint automation_rules_trigger_stage_check;
alter table portal.automation_rules add constraint automation_rules_trigger_stage_check check (trigger_stage is null or trigger_stage in
  ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost'));
alter table portal.automation_rules drop constraint automation_rules_cond_stage_check;
alter table portal.automation_rules add constraint automation_rules_cond_stage_check check (cond_stage is null or cond_stage in
  ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost'));


create or replace function portal.crm_stage_label(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case stage
    when 'to_contact' then 'New' when 'contacted' then 'Contacted'
    when 'meeting_scheduled' then 'Call booked' when 'no_show' then 'No show' when 'in_conversation' then 'Qualified'
    when 'proposal_sent' then 'Proposal sent' when 'won' then 'Won' when 'nurture' then 'Nurture'
    when 'rfp_applied' then 'RFP applied' when 'rfp_expired' then 'RFP expired'
    when 'partner_referral' then 'Partner / referral' else 'Lost' end;
$$;

create or replace function portal.crm_stage_category(stage text) returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when stage in ('to_contact', 'contacted', 'meeting_scheduled', 'no_show') then 'lead'
    when stage in ('in_conversation', 'proposal_sent', 'rfp_applied') then 'opportunity'
    when stage = 'won' then 'client'
    when stage = 'nurture' then 'later'
    else 'closed' end;
$$;

create or replace function portal.crm_move_stage(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
  new_stage text := p ->> 'stage';
  reason text := nullif(left(trim(coalesce(p ->> 'lostReason', '')), 500), '');
  rfp boolean;
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then
    raise exception 'portal:not_found';
  end if;
  if new_stage is null or new_stage not in
     ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'proposal_sent',
      'won', 'nurture', 'lost', 'rfp_applied', 'rfp_expired') then
    raise exception 'portal:invalid_input';
  end if;
  select portal.tags_have_rfp(o.tags) into rfp from portal.organizations o where o.id = d.organization_id;
  if new_stage in ('rfp_applied', 'rfp_expired') and not coalesce(rfp, false) then
    raise exception 'portal:invalid_input';
  end if;
  if coalesce(rfp, false) and new_stage not in ('rfp_applied', 'rfp_expired', 'won', 'lost') then
    raise exception 'portal:invalid_input';
  end if;
  if new_stage = 'lost' and reason is null then
    raise exception 'portal:invalid_input';
  end if;
  if new_stage = d.stage and (new_stage <> 'lost' or reason is not distinct from d.lost_reason) then
    return jsonb_build_object('stage', d.stage);
  end if;

  update portal.crm_deals set
    stage = new_stage,
    won_at = case when new_stage = 'won' then portal.p_now(p) else null end,
    lost_at = case when new_stage in ('lost', 'rfp_expired') then coalesce(d.lost_at, portal.p_now(p)) else null end,
    lost_reason = case when new_stage = 'lost' then reason else null end
  where id = d.id;
  if new_stage <> d.stage then
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by)
    values (d.id, d.stage, new_stage, admin_id);
    -- A hand move to No show records the same event as the button, so the rebooking rule treats both alike.
    if new_stage = 'no_show' then
      perform portal.emit_automation_event('call_missed', d.organization_id, d.organization_id::text || ':' || extract(epoch from portal.p_now(p))::bigint::text,
        jsonb_build_object('noShow', true), portal.p_now(p));
    end if;
  end if;
  insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
  values (d.organization_id, 'stage_change',
          'Stage: ' || portal.crm_stage_label(d.stage) || ' to ' || portal.crm_stage_label(new_stage),
          case when new_stage = 'lost' then 'Reason: ' || reason end, admin_id);
  perform portal.log_activity(d.organization_id, admin_id, 'deal_stage_changed', 'deal', d.id,
    jsonb_build_object('from', d.stage, 'to', new_stage));
  return jsonb_build_object('stage', new_stage);
end;
$$;

create or replace function portal.crm_move_stages(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  v_stage text := p ->> 'stage';
  ids uuid[];
  i uuid;
  n integer := 0;
begin
  perform portal.require_owner(admin_id);
  if v_stage is null or v_stage not in ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'nurture') then
    perform portal.err('invalid_input');
  end if;
  ids := array(select distinct x::uuid from jsonb_array_elements_text(coalesce(p -> 'dealIds', '[]'::jsonb)) x);
  if cardinality(ids) = 0 or cardinality(ids) > 200 then perform portal.err('invalid_input'); end if;
  foreach i in array ids loop
    perform portal.crm_move_stage(jsonb_build_object('adminId', admin_id, 'dealId', i, 'stage', v_stage, 'now', p ->> 'now'));
    n := n + 1;
  end loop;
  return jsonb_build_object('moved', n, 'stage', v_stage);
end;
$$;

create or replace function portal.trg_auto_stage() returns trigger
language plpgsql
set search_path = ''
as $$
declare org uuid;
begin
  if coalesce(current_setting('portal.importing', true), '') = 'on' then
    return new;
  end if;
  select organization_id into org from portal.crm_deals where id = new.deal_id;
  if org is not null and new.to_stage in ('to_contact', 'contacted', 'meeting_scheduled', 'no_show', 'in_conversation', 'proposal_sent', 'won', 'nurture', 'lost') then
    perform portal.emit_automation_event('lead_stage', org, new.id::text, jsonb_build_object('stage', new.to_stage), new.created_at);
  end if;
  return new;
end;
$$;

create or replace function portal.crm_calcom_event(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  ev text := p ->> 'event';
  b_uid text := p ->> 'uid';
  v_email text := lower(trim(coalesce(p ->> 'attendeeEmail', '')));
  v_name text := trim(coalesce(p ->> 'attendeeName', ''));
  org_id uuid;
  deal portal.crm_deals;
  existing portal.crm_bookings;
  new_status text := case when ev = 'BOOKING_CANCELLED' then 'cancelled' else 'booked' end;
  starts timestamptz := (p ->> 'startsAt')::timestamptz;
  created_lead boolean := false;
  ticked boolean := false;
  when_text text;
  note_text text := nullif(left(trim(coalesce(p ->> 'notes', '')), 3900), '');
begin
  if ev not in ('BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED')
     or b_uid is null or starts is null or v_email = '' then
    raise exception 'portal:invalid_input';
  end if;

  select * into existing from portal.crm_bookings where uid = b_uid;
  if found and existing.status = new_status and existing.starts_at = starts then
    return jsonb_build_object('stored', false);
  end if;

  -- Who is it? A contact or a portal person with this email, else a new lead.
  select c.organization_id into org_id from portal.crm_contacts c
   where c.email = v_email order by c.created_at limit 1;
  if org_id is null then
    select x.organization_id into org_id from portal.people x where x.email = v_email limit 1;
  end if;
  if org_id is null then
    if length(v_name) = 0 then v_name := split_part(v_email, '@', 1); end if;
    insert into portal.organizations (name, lifecycle, source, origin)
    values (left(v_name, 200), 'lead', nullif(left(trim(coalesce(p ->> 'source', '')), 60), ''), 'inbound')
    returning id into org_id;
    insert into portal.crm_contacts (organization_id, name, email, is_main)
    values (org_id, left(coalesce(nullif(v_name, ''), v_email), 200), v_email, true);
    perform portal.crm_flag_possible_duplicate(org_id, v_email, left(v_name, 200));
    insert into portal.crm_deals (organization_id, title, need)
    values (org_id, left(v_name, 200), note_text)
    returning * into deal;
    insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values (deal.id, null, 'to_contact');
    insert into portal.crm_timeline (organization_id, kind, title) values (org_id, 'lead_created', 'Lead created from a Cal.com booking');
    created_lead := true;
  end if;

  insert into portal.crm_bookings (uid, organization_id, title, starts_at, ends_at, status)
  values (b_uid, org_id, left(coalesce(p ->> 'title', 'Call'), 300), starts, (p ->> 'endsAt')::timestamptz, new_status)
  on conflict (uid) do update
    set organization_id = excluded.organization_id, title = excluded.title, starts_at = excluded.starts_at,
        ends_at = excluded.ends_at, status = excluded.status;

  -- A reschedule replaces the old booking.
  if nullif(p ->> 'rescheduleUid', '') is not null and (p ->> 'rescheduleUid') <> b_uid then
    update portal.crm_bookings set status = 'cancelled' where uid = p ->> 'rescheduleUid';
  end if;

  when_text := to_char(starts at time zone 'America/New_York', 'Dy Mon FMDD, FMHH12:MI AM') || ' Eastern';
  insert into portal.crm_timeline (organization_id, kind, title, body)
  values (org_id, 'booking',
    case ev when 'BOOKING_CANCELLED' then 'Call cancelled: ' when 'BOOKING_RESCHEDULED' then 'Call rescheduled: ' else 'Call booked: ' end || when_text,
    case when ev = 'BOOKING_CANCELLED' then null else note_text end);

  -- A New, Contacted or No show deal moves to Call booked.
  if ev <> 'BOOKING_CANCELLED' then
    for deal in
      select * from portal.crm_deals
       where organization_id = org_id and stage in ('to_contact', 'contacted', 'no_show')
       order by created_at limit 1
    loop
      update portal.crm_deals set stage = 'meeting_scheduled' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage)
      values (deal.id, deal.stage, 'meeting_scheduled');
    end loop;
  end if;

  -- A cancelled call with no other call booked: a Call booked deal goes back to Contacted.
  if ev = 'BOOKING_CANCELLED' and not exists (
       select 1 from portal.crm_bookings x
        where x.organization_id = org_id and x.status = 'booked' and x.starts_at > now()) then
    for deal in
      select * from portal.crm_deals
       where organization_id = org_id and stage = 'meeting_scheduled'
       order by created_at limit 1
    loop
      update portal.crm_deals set stage = 'contacted' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage)
      values (deal.id, deal.stage, 'contacted');
      insert into portal.crm_timeline (organization_id, kind, title)
      values (org_id, 'stage_change', 'Stage: Call booked to Contacted (call cancelled)');
    end loop;
  end if;

  -- A signed client's booking ticks their "Book your kickoff" step (a cancelled one undoes its own tick).
  ticked := portal.crm_kickoff_from_booking(org_id, b_uid, ev, nullif(p ->> 'rescheduleUid', ''), portal.p_now(p), starts, (p ->> 'endsAt')::timestamptz);

  perform portal.log_activity(org_id, null, 'calcom_' || lower(replace(ev, 'BOOKING_', '')), 'organization', org_id);
  return jsonb_build_object('stored', true, 'organizationId', org_id, 'createdLead', created_lead, 'kickoffTicked', ticked);
end;
$$;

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
      if exists (select 1 from portal.crm_bookings b where b.organization_id = q.organization_id and b.status = 'booked' and b.starts_at > at_time) then why := 'already_rebooked';
      -- a No show rebooking stops when the contact was moved out of No show by hand
      elsif ev.kind = 'call_missed' and ev.detail ->> 'noShow' = 'true' and dl.stage is distinct from 'no_show' then why := 'stage_changed';
      end if;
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

-- The "No show" button on one booked call (owner only, after the call has started).
create or replace function portal.admin_mark_booking_no_show(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  b portal.crm_bookings;
  at_time timestamptz := portal.p_now(p);
  org_name text;
  deal portal.crm_deals;
  moved boolean := false;
begin
  perform portal.require_owner(admin_id);
  select * into b from portal.crm_bookings where uid = p ->> 'uid' for update;
  if not found then perform portal.err('not_found'); end if;
  if b.status = 'no_show' then return jsonb_build_object('ok', true); end if;
  if b.status <> 'booked' then perform portal.err('conflict'); end if;
  if b.starts_at > at_time then perform portal.err('conflict'); end if;
  select o.name into org_name from portal.organizations o where o.id = b.organization_id;

  update portal.crm_bookings set status = 'no_show' where uid = b.uid;
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (b.organization_id, 'note', left('No show: ' || b.title, 300), admin_id);
  insert into portal.crm_tasks (organization_id, title, due_on, created_by)
  values (b.organization_id, left('Follow up after no show: ' || org_name, 300), (at_time at time zone 'America/New_York')::date, admin_id);
  -- A New, Contacted or Call booked deal moves to No show, unless another call is still booked.
  if not exists (select 1 from portal.crm_bookings x where x.organization_id = b.organization_id and x.status = 'booked' and x.starts_at > at_time) then
    select * into deal from portal.crm_deals
     where organization_id = b.organization_id and stage in ('to_contact', 'contacted', 'meeting_scheduled') order by created_at limit 1;
    if found then
      moved := true;
      update portal.crm_deals set stage = 'no_show' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage, changed_by) values (deal.id, deal.stage, 'no_show', admin_id);
      insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
      values (b.organization_id, 'stage_change', 'Stage: ' || portal.crm_stage_label(deal.stage) || ' to No show', admin_id);
    end if;
  end if;
  perform portal.emit_automation_event('call_missed', b.organization_id, b.uid,
    jsonb_build_object('bookingUid', b.uid, 'startsAt', b.starts_at, 'noShow', moved), at_time);
  perform portal.log_activity(b.organization_id, admin_id, 'booking_no_show', 'organization', b.organization_id);
  return jsonb_build_object('ok', true);
end;
$$;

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