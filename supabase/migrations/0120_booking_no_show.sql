-- "No show" on a booked call. NOT applied yet: waits for the owner's decision card.
--
--  1. A booking can now be marked "no_show" (the Cal.com webhook still only ever writes booked / cancelled).
--  2. admin_mark_booking_no_show (owner only), for one booked call whose start time has passed:
--       - marks the call "no_show" (it leaves the Today calls list),
--       - adds a note to the timeline ("No show: <call title>"),
--       - adds a follow-up task on Today for the same day,
--       - records the existing "call_missed" automation event for that call, so the "Rebook after a missed call" rule
--         (Off until the owner turns it on, waits the "call_rebook" days) can send one rebooking email.
--     Pressing it twice does nothing the second time.
--  3. The rebooking email now includes the public booking link. Only a template still worded as shipped in 0069 is
--     changed; one the owner has edited is left alone.
--
-- Nothing here is readable by a client: no new tables, functions are for the API's service role only.

alter table portal.crm_bookings drop constraint if exists crm_bookings_status_check;
alter table portal.crm_bookings add constraint crm_bookings_status_check check (status in ('booked', 'cancelled', 'no_show'));

create function portal.admin_mark_booking_no_show(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  b portal.crm_bookings;
  at_time timestamptz := portal.p_now(p);
  org_name text;
begin
  perform portal.require_owner(admin_id);
  select * into b from portal.crm_bookings where uid = p ->> 'uid' for update;
  if not found then perform portal.err('not_found'); end if;
  if b.status = 'no_show' then return jsonb_build_object('ok', true); end if;
  if b.status <> 'booked' then perform portal.err('conflict'); end if;
  if b.starts_at > at_time then perform portal.err('conflict'); end if; -- not before the call has started
  select o.name into org_name from portal.organizations o where o.id = b.organization_id;

  update portal.crm_bookings set status = 'no_show' where uid = b.uid;
  insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
  values (b.organization_id, 'note', left('No show: ' || b.title, 300), admin_id);
  insert into portal.crm_tasks (organization_id, title, due_on, created_by)
  values (b.organization_id, left('Follow up after no show: ' || org_name, 300), (at_time at time zone 'America/New_York')::date, admin_id);
  perform portal.emit_automation_event('call_missed', b.organization_id, b.uid, jsonb_build_object('bookingUid', b.uid, 'startsAt', b.starts_at), at_time);
  perform portal.log_activity(b.organization_id, admin_id, 'booking_no_show', 'organization', b.organization_id);
  return jsonb_build_object('ok', true);
end;
$$;

update portal.automation_templates
   set body = E'Hello {firstName},\n\nWe did not manage to connect for our call. That happens, and it is completely fine.\n\nIf you would still like to talk, you can pick a new time that suits you here: https://cal.com/saige-schill/discovery-call?source=email\n\nIf now is not the right moment, you do not need to do anything.\n\nWarm regards,\n{ownerName}'
 where name = 'Rebooking after a call that did not happen'
   and body = E'Hello {firstName},\n\nWe did not manage to connect for our call. That happens, and it is completely fine.\n\nIf you would still like to talk, you can pick a new time that suits you on my calendar. If now is not the right moment, you do not need to do anything.\n\nWarm regards,\n{ownerName}';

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
