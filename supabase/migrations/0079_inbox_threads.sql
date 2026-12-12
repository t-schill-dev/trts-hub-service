-- Inbox (0080): the staff Notifications screen becomes an Inbox with one row per client conversation (a project).
-- No copy of any message: the rows are read from the same four places as before (project Messages, steps,
-- deliverable rounds, requirements) through one function, portal.inbox_events(). Only a staff member's own
-- marks are stored: read or unread (the existing client_item_states and client_inbox_reads, unchanged) and,
-- new here, "done" for a conversation. A conversation marked done leaves my lists until the client writes
-- again (or anyone replies); nobody else's list changes. Clients never reach any of this.
--   Tabs: all | unread | waiting (the newest message is the client's and nobody has answered).
--   Archived clients leave the list; their history stays.

create table portal.inbox_thread_done (
  admin_id uuid not null references portal.admins (id),
  project_id uuid not null references portal.projects (id) on delete cascade,
  done_at timestamptz not null,
  primary key (admin_id, project_id)
);
alter table portal.inbox_thread_done enable row level security;

-- Every comment from the four places with the project it belongs to and the step, deliverable or requirement.
create function portal.inbox_events()
returns table (id uuid, organization_id uuid, project_id uuid, area text, context text, body text, created_at timestamptz,
               from_client boolean, author_name text, target_id uuid)
language sql
stable
set search_path = ''
as $$
  select m.id, m.organization_id, m.project_id, m.area, m.context, m.body, m.created_at, m.author_person_id is not null,
         case when m.author_person_id is not null then nullif(pe.display_name, '') end, m.target_id
    from (
      select c.id, c.organization_id, c.project_id, 'message'::text area, null::text context, c.body, c.created_at, c.author_person_id, null::uuid target_id
        from portal.project_comments c
      union all
      select c.id, c.organization_id, s.project_id, 'step', s.title, c.body, c.created_at, c.author_person_id, s.id
        from portal.step_comments c join portal.steps s on s.id = c.step_id
      union all
      select c.id, c.organization_id, d.project_id, 'deliverable', d.title, c.body, c.created_at, c.author_person_id, d.id
        from portal.round_comments c
        join portal.deliverable_rounds r on r.id = c.round_id
        join portal.deliverables d on d.id = r.deliverable_id
      union all
      select c.id, c.organization_id, q.project_id, 'requirement', left(q.body, 60), c.body, c.created_at, c.author_person_id, q.id
        from portal.requirement_comments c join portal.requirements q on q.id = c.requirement_id
    ) m
    left join portal.people pe on pe.id = m.author_person_id;
$$;

-- The conversations I can see. p: adminId, status (all | unread | waiting), q (text), now.
-- Returns counts for the three tabs (after the search) and up to 100 rows, newest first.
create function portal.admin_inbox_list(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
  want text := coalesce(nullif(p ->> 'status', ''), 'all');
  needle text := lower(btrim(coalesce(p ->> 'q', '')));
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if want not in ('all', 'unread', 'waiting') then perform portal.err('invalid_input'); end if;
  return (
    with ev as (
      select e.*, o.name as org_name, pr.name as project_name,
             coalesce(st.is_read, e.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) as is_read,
             coalesce(st.is_deleted, false) as is_deleted
        from portal.inbox_events() e
        join portal.projects pr on pr.id = e.project_id
        join portal.organizations o on o.id = e.organization_id and o.archived_at is null
        left join portal.client_item_states st on st.admin_id = me and st.comment_id = e.id
        left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = e.organization_id
    ),
    th as (
      select ev.project_id, ev.organization_id, max(ev.org_name) as org_name, max(ev.project_name) as project_name,
             max(ev.created_at) as last_at,
             count(*) filter (where ev.from_client and not ev.is_read and not ev.is_deleted) as unread
        from ev
       group by ev.project_id, ev.organization_id
      having max(ev.created_at) filter (where ev.from_client) > at_time - interval '60 days'
    ),
    seen as (
      select th.*, l.body as last_body, l.from_client as last_from_client, l.area as last_area,
             l.context as last_context, l.author_name as last_author
        from th
        join lateral (select x.* from ev x where x.project_id = th.project_id order by x.created_at desc, x.id limit 1) l on true
        left join portal.inbox_thread_done d on d.admin_id = me and d.project_id = th.project_id
       where (d.done_at is null or d.done_at < th.last_at)
         and (needle = '' or position(needle in lower(th.org_name || ' ' || th.project_name)) > 0
              or exists (select 1 from ev x where x.project_id = th.project_id and position(needle in lower(x.body)) > 0))
    ),
    shown as (
      select * from seen
       where want = 'all' or (want = 'unread' and unread > 0) or (want = 'waiting' and last_from_client)
       order by last_at desc, project_id
       limit 100
    )
    select jsonb_build_object(
      'counts', jsonb_build_object(
        'all', (select count(*) from seen),
        'unread', (select count(*) from seen where unread > 0),
        'waiting', (select count(*) from seen where last_from_client)),
      'items', coalesce((select jsonb_agg(jsonb_build_object(
          'projectId', s.project_id, 'organizationId', s.organization_id, 'organizationName', s.org_name,
          'projectName', s.project_name, 'snippet', left(regexp_replace(s.last_body, '\s+', ' ', 'g'), 160),
          'lastFromClient', s.last_from_client, 'lastAuthorName', s.last_author, 'lastArea', s.last_area,
          'lastAt', s.last_at, 'unread', s.unread) order by s.last_at desc, s.project_id) from shown s), '[]'::jsonb)));
end;
$$;

-- Mark a whole conversation read, or unread (only its newest client message turns unread, so the count is 1).
create function portal.admin_inbox_mark(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  proj uuid := (p ->> 'projectId')::uuid;
  at_time timestamptz := portal.p_now(p);
  want_read boolean := coalesce((p ->> 'read')::boolean, true);
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.projects where id = proj) then perform portal.err('not_found'); end if;
  if want_read then
    insert into portal.client_item_states (admin_id, comment_id, is_read, is_deleted, updated_at)
    select me, e.id, true, false, at_time from portal.inbox_events() e where e.project_id = proj and e.from_client
    on conflict (admin_id, comment_id) do update set is_read = true, updated_at = excluded.updated_at
      where not portal.client_item_states.is_deleted;
  else
    insert into portal.client_item_states (admin_id, comment_id, is_read, is_deleted, updated_at)
    select me, x.id, false, false, at_time
      from (select e.id from portal.inbox_events() e where e.project_id = proj and e.from_client order by e.created_at desc, e.id limit 1) x
    on conflict (admin_id, comment_id) do update set is_read = false, is_deleted = false, updated_at = excluded.updated_at;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Done: the conversation leaves my lists (and counts as read) until something new is written in it. Not done: back again.
create function portal.admin_inbox_done(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  proj uuid := (p ->> 'projectId')::uuid;
  at_time timestamptz := portal.p_now(p);
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if not exists (select 1 from portal.projects where id = proj) then perform portal.err('not_found'); end if;
  if coalesce((p ->> 'done')::boolean, true) then
    insert into portal.inbox_thread_done (admin_id, project_id, done_at) values (me, proj, at_time)
    on conflict (admin_id, project_id) do update set done_at = excluded.done_at;
    perform portal.admin_inbox_mark(p || jsonb_build_object('read', true));
  else
    delete from portal.inbox_thread_done where admin_id = me and project_id = proj;
  end if;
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
