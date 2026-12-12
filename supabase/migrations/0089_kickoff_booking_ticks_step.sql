-- Kickoff booking ticks the "Book your kickoff" step (A4 / plan item Q9). NOT applied yet: waits for the owner's OK.
-- Apply after 0088. One new function and one replaced function; no table or column changes, no data is touched.
--
--  1. portal.crm_kickoff_from_booking: when a CLIENT (not a lead) books a call through the Cal.com webhook, the open
--     "Book your kickoff" step (link slot kickoff) of their newest project that is not closed is marked done, as the
--     owner would by hand. It is skipped while the step is still locked (the deposit is not paid) or when the step is
--     already done, skipped or missing. The step is recorded as completed by the owner (the same convention as the
--     "change stage" automation), and the activity log says "step_done_by_booking" with the booking id, so it is clear
--     it was the booking and not a person.
--  2. A cancelled booking reopens the step only if that booking ticked it, nobody changed the step since, and no other
--     call is booked for the client. A reschedule keeps the tick (the new booking takes over the record).
--  3. crm_calcom_event is the 0040 version plus one call to the new function at the end. Everything else is unchanged.
-- Tick and undo run inside the same transaction as the booking, so a retried webhook cannot leave one without the other.
-- Every UPDATE has a WHERE clause.

create or replace function portal.crm_kickoff_from_booking(org uuid, b_uid text, ev text, reschedule_uid text, at_time timestamptz, b_starts timestamptz, b_ends timestamptz)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  st portal.steps;
  act portal.activity_log;
  owner_id uuid;
begin
  if ev = 'BOOKING_CANCELLED' then
    -- Undo only our own tick: the activity row names this booking and the step still shows that exact completion.
    select * into act from portal.activity_log a
     where a.organization_id = org and a.event = 'step_done_by_booking' and a.details ->> 'bookingUid' = b_uid
     order by a.created_at desc limit 1;
    if not found then return false; end if;
    if exists (select 1 from portal.crm_bookings x
                where x.organization_id = org and x.status = 'booked' and x.uid <> b_uid and x.starts_at > at_time) then
      return false;
    end if;
    update portal.steps
       set status = 'open', completed_by = null, completed_by_admin = null, completed_at = null, client_opened_at = null
     where id = act.target_id and status = 'done' and completed_at = (act.details ->> 'completedAt')::timestamptz;
    if not found then return false; end if;
    perform portal.log_activity(org, null, 'step_reopened_by_booking', 'step', act.target_id, jsonb_build_object('bookingUid', b_uid));
    insert into portal.crm_timeline (organization_id, kind, title)
    values (org, 'booking', 'Kickoff step reopened: the booked call was cancelled');
    return true;
  end if;

  -- Only the 60-minute kickoff booking counts (owner, 12 Dec): shorter calls such as the 30-minute discovery call do not tick.
  if b_starts is null or b_ends is null or b_ends - b_starts < interval '55 minutes' then return false; end if;

  -- Only a signed client: leads, past clients and archived contacts are left alone.
  if not exists (select 1 from portal.organizations o where o.id = org and o.lifecycle = 'client' and o.archived_at is null) then
    return false;
  end if;

  select s.* into st
    from portal.steps s
    join portal.projects pr on pr.id = s.project_id and pr.organization_id = org and pr.phase <> 'closed'
   where s.link_slot = 'kickoff' and s.status = 'open' and not portal.step_locked(s)
   order by pr.created_at desc, s.sort_order limit 1;
  if not found then
    -- A reschedule: the new booking takes over the record of the tick the old one made.
    if reschedule_uid is not null then
      select * into act from portal.activity_log a
       where a.organization_id = org and a.event = 'step_done_by_booking' and a.details ->> 'bookingUid' = reschedule_uid
       order by a.created_at desc limit 1;
      if found then
        perform portal.log_activity(org, null, 'step_done_by_booking', 'step', act.target_id,
          jsonb_set(act.details, '{bookingUid}', to_jsonb(b_uid)));
      end if;
    end if;
    return false;
  end if;

  select a.id into owner_id from portal.admins a where a.active and a.role = 'owner' order by a.created_at limit 1;
  if owner_id is null then return false; end if;

  update portal.steps
     set status = 'done', completed_by = null, completed_by_admin = owner_id, completed_at = at_time
   where id = st.id and status = 'open';
  perform portal.log_activity(org, null, 'step_done_by_booking', 'step', st.id,
    jsonb_build_object('title', st.title, 'bookingUid', b_uid, 'completedAt', at_time));
  insert into portal.crm_timeline (organization_id, kind, title)
  values (org, 'booking', left('Kickoff step ticked: ' || st.title, 300));
  return true;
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

  -- A New or Contacted deal moves to Call booked.
  if ev <> 'BOOKING_CANCELLED' then
    for deal in
      select * from portal.crm_deals
       where organization_id = org_id and stage in ('to_contact', 'contacted')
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
