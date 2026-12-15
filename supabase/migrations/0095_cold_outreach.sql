-- Cold outreach drafts. NOT applied yet: waits for the owner's OK. Apply after 0094.
-- The Reach out button on Today picks leads from the "not contacted" column (deal stage To contact) and, once the
-- owner approves the list, writes ONE first-touch draft per lead into portal.staff_drafts (kind 'outreach').
-- Nothing here sends anything: the owner reviews each draft and sends it by hand. Guards, all enforced here:
--   * pause switch (outreach_settings.paused), On at the start so nothing is drafted until the owner switches it;
--   * daily cap (outreach_settings.daily_cap, 10 by default, 1 to 25), counted per US Eastern day;
--   * suppression: organizations.do_not_contact (0059) keeps a lead off every list, and archived leads too;
--   * once per lead: staff_drafts_once (kind, organization, period_key 'first-touch') means a lead is never drafted twice;
--   * the opt-out line is added to every body in save_draft, so a draft cannot be saved without it.
-- Adds one table (one row), one allowed draft kind, and five functions. Every UPDATE has a WHERE clause.

alter table portal.staff_drafts drop constraint staff_drafts_kind_check;
alter table portal.staff_drafts add constraint staff_drafts_kind_check
  check (kind in ('welcome', 'weekly_update', 'outreach'));

create table portal.outreach_settings (
  id boolean primary key default true check (id),
  paused boolean not null default true,
  daily_cap integer not null default 10 check (daily_cap between 1 and 25),
  opt_out_line text not null default 'If you would rather not hear from me, just reply "no thanks" and I will not write again.'
    check (length(trim(opt_out_line)) between 1 and 500),
  updated_at timestamptz not null default now()
);
insert into portal.outreach_settings default values;
alter table portal.outreach_settings enable row level security;

-- Drafts written today (US Eastern day) by the button.
create function portal.outreach_used_today(at_time timestamptz) returns integer
language sql
stable
set search_path = ''
as $$
  select count(*)::integer from portal.staff_drafts d
   where d.kind = 'outreach'
     and (d.created_at at time zone 'America/New_York')::date = (at_time at time zone 'America/New_York')::date;
$$;

-- Everything the popup needs: the switches, what is left of today's cap, and the recommended leads.
-- A recommended lead is an active lead with a main contact who has an email, whose deal is still in To contact,
-- not marked do not contact, and not drafted before. "fit" says why, from what the CRM already holds.
create function portal.admin_outreach_overview(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  s portal.outreach_settings;
  used integer;
  left_today integer;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  select * into s from portal.outreach_settings;
  used := portal.outreach_used_today(portal.p_now(p));
  left_today := greatest(s.daily_cap - used, 0);
  return jsonb_build_object(
    'paused', s.paused, 'dailyCap', s.daily_cap, 'usedToday', used, 'leftToday', left_today, 'optOutLine', s.opt_out_line,
    'notContacted', (select count(*) from portal.organizations o
                      where o.lifecycle = 'lead' and o.archived_at is null and o.do_not_contact = false
                        and exists (select 1 from portal.crm_deals dl where dl.organization_id = o.id and dl.stage = 'to_contact')),
    'candidates', coalesce((
      select jsonb_agg(c.j order by c.created_at, c.id) from (
        select o.id, dl.created_at,
               jsonb_build_object(
                 'organizationId', o.id, 'organizationName', o.name, 'contactName', ct.name, 'contactEmail', ct.email,
                 'title', ct.title, 'source', o.source, 'tags', to_jsonb(o.tags), 'need', dl.need,
                 'fit', concat_ws('. ',
                   case when cardinality(o.tags) > 0 then 'Tagged ' || array_to_string(o.tags, ', ') end,
                   case when o.source is not null then 'Came from ' || o.source end,
                   case when dl.need is not null and length(trim(dl.need)) > 0 then 'Need noted: ' || left(dl.need, 160) end,
                   case when ct.title is not null then 'Contact is ' || ct.title end)) as j
          from portal.organizations o
          join lateral (select * from portal.crm_deals x where x.organization_id = o.id and x.stage = 'to_contact'
                         order by x.created_at limit 1) dl on true
          join lateral (select * from portal.crm_contacts x where x.organization_id = o.id and x.email is not null
                         order by x.is_main desc, x.created_at limit 1) ct on true
         where o.lifecycle = 'lead' and o.archived_at is null and o.do_not_contact = false
           and not exists (select 1 from portal.staff_drafts d where d.kind = 'outreach' and d.organization_id = o.id)
         order by dl.created_at, o.id
         limit greatest(least(left_today, 10), 0)
      ) c), '[]'::jsonb));
end;
$$;

-- Pause switch, daily cap and opt-out line. Owner only.
create function portal.admin_outreach_settings_set(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.outreach_settings
     set paused = coalesce((p ->> 'paused')::boolean, paused),
         daily_cap = coalesce((p ->> 'dailyCap')::integer, daily_cap),
         opt_out_line = coalesce(nullif(trim(p ->> 'optOutLine'), ''), opt_out_line),
         updated_at = portal.p_now(p)
   where id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Save one first-touch draft. Owner only. Refuses while paused, past the cap, for a lead that is not on the list
-- (suppressed, archived, drafted before, no contact email, not in To contact). The opt-out line is added here.
create function portal.admin_outreach_save_draft(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  org uuid := (p ->> 'organizationId')::uuid;
  s portal.outreach_settings;
  o portal.organizations;
  ct portal.crm_contacts;
  new_id uuid;
  full_body text;
begin
  perform portal.require_owner(admin_id);
  select * into s from portal.outreach_settings;
  if s.paused then perform portal.err('outreach_paused'); end if;
  if portal.outreach_used_today(portal.p_now(p)) >= s.daily_cap then perform portal.err('outreach_cap'); end if;
  select * into o from portal.organizations where id = org;
  if not found or o.lifecycle <> 'lead' or o.archived_at is not null then perform portal.err('not_found'); end if;
  if o.do_not_contact then perform portal.err('do_not_contact'); end if;
  if not exists (select 1 from portal.crm_deals dl where dl.organization_id = org and dl.stage = 'to_contact') then perform portal.err('not_found'); end if;
  select * into ct from portal.crm_contacts x where x.organization_id = org and x.email is not null order by x.is_main desc, x.created_at limit 1;
  if not found then perform portal.err('invalid_input'); end if;
  full_body := btrim(p ->> 'body') || E'\n\n' || s.opt_out_line;
  insert into portal.staff_drafts (kind, organization_id, period_key, title, subject, body, details)
  values ('outreach', org, 'first-touch', 'First note to ' || o.name, left(btrim(p ->> 'subject'), 200), full_body,
          jsonb_build_object('to', ct.email, 'contactName', ct.name, 'fit', p ->> 'fit', 'research', coalesce(p -> 'research', '[]'::jsonb),
                             'writtenBy', coalesce(p ->> 'writtenBy', 'template')))
  on conflict (kind, organization_id, period_key) do nothing
  returning id into new_id;
  if new_id is null then perform portal.err('conflict'); end if;
  update portal.organizations set origin = 'outbound' where id = org and origin is null;
  perform portal.log_activity(org, admin_id, 'outreach_drafted', 'draft', new_id, jsonb_build_object('writtenBy', coalesce(p ->> 'writtenBy', 'template')));
  return jsonb_build_object('id', new_id);
end;
$$;

-- The owner marked an outreach draft Sent: the lead moves from To contact to Contacted, the same way a move on the
-- board does (history, log, automations). Any other kind of draft, or a lead that is no longer in To contact, is left alone.
create function portal.admin_outreach_sent(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.staff_drafts;
  deal uuid;
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.staff_drafts where id = (p ->> 'draftId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if d.kind <> 'outreach' then return jsonb_build_object('moved', false); end if;
  select dl.id into deal from portal.crm_deals dl where dl.organization_id = d.organization_id and dl.stage = 'to_contact' order by dl.created_at limit 1;
  if deal is null then return jsonb_build_object('moved', false); end if;
  perform portal.crm_move_stage(jsonb_build_object('adminId', admin_id, 'dealId', deal, 'stage', 'contacted', 'now', p ->> 'now'));
  return jsonb_build_object('moved', true);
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
