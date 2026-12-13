-- Daily brief (0088). NOT applied yet: waits for the owner's decision card.
-- Apply after 0087. A plain summary, no AI: what is waiting on the owner, what is waiting on clients, what is due
-- soon. It is shown as a card on Today and, when the owner switches it on (default Off), sent as one email on
-- weekdays from 7:00 US Eastern, to the address in the site config (the Worker adds it; the database never holds
-- one). The functions only read, apart from the one-row settings table that remembers the day it was sent.
-- Adds three columns to portal.automation_settings and five functions. Every UPDATE has a WHERE clause.

alter table portal.automation_settings add column if not exists daily_brief_on boolean not null default false;
alter table portal.automation_settings add column if not exists daily_brief_last_on date;
alter table portal.automation_settings add column if not exists daily_brief_tries integer not null default 0;

-- The brief itself. Names and titles only; never what a client wrote.
create or replace function portal.daily_brief_data(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with t as (select portal.p_now(p) as now_at, (portal.p_now(p) at time zone 'America/New_York')::date as today),
  you_tasks as (
    select k.title, o.name as org, k.due_on
      from portal.crm_tasks k left join portal.organizations o on o.id = k.organization_id, t
     where k.done_at is null and k.due_on is not null and k.due_on <= t.today
     order by k.due_on, k.created_at),
  you_steps as (
    select s.title, o.name as org, s.due_at
      from portal.steps s
      join portal.projects pr on pr.id = s.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id and o.lifecycle = 'client' and portal.org_live(o.id)
     where s.status = 'open' and portal.step_state(s) = 'waiting_on_owner'
     order by s.due_at nulls last, o.name, s.sort_order),
  you_follow as (
    select o.name as org, d.follow_up_on
      from portal.crm_deals d join portal.organizations o on o.id = d.organization_id, t
     where d.follow_up_on is not null and d.follow_up_on <= t.today and d.stage not in ('won', 'lost') and o.archived_at is null
     order by d.follow_up_on),
  you_msgs as (
    select o.name as org, max(c.created_at) as at
      from portal.project_comments c
      join portal.projects pr on pr.id = c.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = c.organization_id and portal.org_live(o.id), t
     where c.author_person_id is not null and c.created_at > t.now_at - interval '7 days'
       and not exists (select 1 from portal.project_comments r
                        where r.project_id = c.project_id and r.author_admin_id is not null and r.created_at > c.created_at)
     group by o.name, c.project_id
     order by max(c.created_at) desc),
  cl_steps as (
    select s.title, o.name as org, s.due_at
      from portal.steps s
      join portal.projects pr on pr.id = s.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id and o.lifecycle = 'client' and portal.org_live(o.id)
     where s.status = 'open' and s.for_whom <> 'owner' and portal.step_state(s) in ('not_started', 'in_progress')
     order by s.due_at nulls last, o.name, s.sort_order),
  cl_review as (
    select d.title, o.name as org
      from portal.deliverables d join portal.organizations o on o.id = d.organization_id
     where d.status = 'in_review' and portal.org_live(o.id)
     order by d.updated_at),
  soon_steps as (
    select s.title, o.name as org, s.due_at
      from portal.steps s
      join portal.projects pr on pr.id = s.project_id and pr.phase <> 'closed'
      join portal.organizations o on o.id = pr.organization_id and portal.org_live(o.id), t
     where s.status = 'open' and s.due_at is not null and s.due_at > t.now_at and s.due_at <= t.now_at + interval '7 days'
     order by s.due_at),
  soon_calls as (
    select k.title, o.name as org, k.starts_at
      from portal.crm_bookings k join portal.organizations o on o.id = k.organization_id, t
     where k.status = 'booked' and k.starts_at > t.now_at and k.starts_at <= t.now_at + interval '3 days'
     order by k.starts_at)
  select jsonb_build_object(
    'waitingOnYou', jsonb_build_object(
      'tasks', jsonb_build_object('count', (select count(*) from you_tasks),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', x.due_on)) from (select * from you_tasks limit 6) x), '[]'::jsonb)),
      'steps', jsonb_build_object('count', (select count(*) from you_steps),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', x.due_at)) from (select * from you_steps limit 6) x), '[]'::jsonb)),
      'followUps', jsonb_build_object('count', (select count(*) from you_follow),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', 'Follow up', 'organization', x.org, 'at', x.follow_up_on)) from (select * from you_follow limit 6) x), '[]'::jsonb)),
      'messages', jsonb_build_object('count', (select count(*) from you_msgs),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', 'New message', 'organization', x.org, 'at', x.at)) from (select * from you_msgs limit 6) x), '[]'::jsonb))),
    'waitingOnClients', jsonb_build_object(
      'steps', jsonb_build_object('count', (select count(*) from cl_steps),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', x.due_at)) from (select * from cl_steps limit 8) x), '[]'::jsonb)),
      'reviews', jsonb_build_object('count', (select count(*) from cl_review),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', null)) from (select * from cl_review limit 6) x), '[]'::jsonb))),
    'dueSoon', jsonb_build_object(
      'steps', jsonb_build_object('count', (select count(*) from soon_steps),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', x.due_at)) from (select * from soon_steps limit 8) x), '[]'::jsonb)),
      'calls', jsonb_build_object('count', (select count(*) from soon_calls),
        'items', coalesce((select jsonb_agg(jsonb_build_object('title', x.title, 'organization', x.org, 'at', x.starts_at)) from (select * from soon_calls limit 6) x), '[]'::jsonb))));
$$;

-- The Today card and the Settings switch: any staff member reads; the answer says whether the email is On.
create or replace function portal.admin_daily_brief(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('emailOn', (select daily_brief_on from portal.automation_settings), 'brief', portal.daily_brief_data(p));
end;
$$;

-- The switch (owner only). Default Off.
create or replace function portal.admin_set_daily_brief(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.automation_settings set daily_brief_on = coalesce((p ->> 'emailOn')::boolean, false), updated_at = portal.p_now(p) where id;
  perform portal.log_activity(null, admin_id, case when (p ->> 'emailOn')::boolean then 'daily_brief_on' else 'daily_brief_off' end, 'automation', null);
  return portal.admin_daily_brief(p);
end;
$$;

-- The Worker's side: claims today's email once (weekdays from 7:00 US Eastern, only while On) and returns the brief,
-- or null. A claim that fails is released for another try, at most 3 in a day.
create or replace function portal.daily_brief_claim(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  s portal.automation_settings;
  at_time timestamptz := portal.p_now(p);
  local_ts timestamp := at_time at time zone 'America/New_York';
begin
  select * into s from portal.automation_settings for update;
  if not s.daily_brief_on then return null; end if;
  if extract(isodow from local_ts) > 5 or extract(hour from local_ts) < 7 then return null; end if;
  if s.daily_brief_last_on = local_ts::date then return null; end if;
  update portal.automation_settings set daily_brief_last_on = local_ts::date, daily_brief_tries = daily_brief_tries + 1 where id;
  return jsonb_build_object('day', local_ts::date, 'brief', portal.daily_brief_data(p));
end;
$$;

create or replace function portal.daily_brief_result(p jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare s portal.automation_settings;
begin
  select * into s from portal.automation_settings for update;
  if coalesce((p ->> 'sent')::boolean, false) or s.daily_brief_tries >= 3 then
    update portal.automation_settings set daily_brief_tries = 0 where id;
  else
    update portal.automation_settings set daily_brief_last_on = null where id;
  end if;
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
