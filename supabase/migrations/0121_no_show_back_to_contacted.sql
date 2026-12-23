-- "No show" also moves a Call booked deal back to Contacted (when no other call is booked), as a cancelled call does.
-- Replaces the function from 0120. NOT applied yet: waits for the owner's decision card.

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
  -- A Call booked deal goes back to Contacted when no other call is booked (the same as a cancelled call).
  if not exists (select 1 from portal.crm_bookings x where x.organization_id = b.organization_id and x.status = 'booked' and x.starts_at > at_time) then
    select * into deal from portal.crm_deals where organization_id = b.organization_id and stage = 'meeting_scheduled' order by created_at limit 1;
    if found then
      update portal.crm_deals set stage = 'contacted' where id = deal.id;
      insert into portal.crm_deal_stage_history (deal_id, from_stage, to_stage) values (deal.id, 'meeting_scheduled', 'contacted');
      insert into portal.crm_timeline (organization_id, kind, title, actor_admin_id)
      values (b.organization_id, 'stage_change', 'Stage: Call booked to Contacted (no show)', admin_id);
    end if;
  end if;
  perform portal.emit_automation_event('call_missed', b.organization_id, b.uid, jsonb_build_object('bookingUid', b.uid, 'startsAt', b.starts_at), at_time);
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
