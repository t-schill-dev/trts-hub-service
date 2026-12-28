-- Open a message where it is (0125): every Inbox item and every entry of a conversation now says which step,
-- deliverable or requirement a comment was left on (targetId; null for a project message, a task or a note), so the
-- hub can open the comment in place on the client's project page instead of on the overview. Same functions as
-- 0081 (admin_inbox_thread) and 0088 (admin_inbox_items), with one field added each. Nothing else changes.

create or replace function portal.admin_inbox_items(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  at_time timestamptz := portal.p_now(p);
  want_tab text := coalesce(nullif(p ->> 'tab', ''), 'all');
  want_filter text := coalesce(nullif(p ->> 'filter', ''), 'open');
  needle text := lower(btrim(coalesce(p ->> 'q', '')));
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if want_tab not in ('all', 'comments', 'messages', 'tasks') or want_filter not in ('open', 'unread', 'waiting', 'done') then
    perform portal.err('invalid_input');
  end if;
  return (
    with comments as (
      select e.id, case when e.area = 'message' then 'message' else 'comment' end as kind, e.project_id, e.organization_id,
             o.name as org_name, pr.name as project_name, e.area, e.context, e.body, e.created_at, e.author_name,
             coalesce(st.is_read, e.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) as is_read,
             coalesce(st.is_deleted, false) as is_done,
             not exists (select 1 from portal.inbox_events() x where x.project_id = e.project_id and not x.from_client and x.created_at > e.created_at) as no_reply,
             l.task_id, null::date as due_on, e.target_id
        from portal.inbox_events() e
        join portal.projects pr on pr.id = e.project_id
        join portal.organizations o on o.id = e.organization_id and o.archived_at is null
        left join portal.client_item_states st on st.admin_id = me and st.comment_id = e.id
        left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = e.organization_id
        left join portal.inbox_task_links l on l.comment_id = e.id
       where e.from_client and e.created_at > at_time - interval '60 days'
    ),
    tasks as (
      select t.id, 'task'::text as kind, l.project_id, t.organization_id, o.name as org_name, pr.name as project_name,
             'message'::text as area, null::text as context, t.title as body, t.created_at, null::text as author_name,
             coalesce(st.is_read, true) as is_read, t.done_at is not null as is_done, t.done_at is null as no_reply,
             null::uuid as task_id, t.due_on, null::uuid as target_id
        from portal.inbox_task_links l
        join portal.crm_tasks t on t.id = l.task_id
        join portal.projects pr on pr.id = l.project_id
        join portal.organizations o on o.id = t.organization_id and o.archived_at is null
        left join portal.client_item_states st on st.admin_id = me and st.comment_id = t.id
       where t.done_at is null or t.done_at > at_time - interval '30 days'
    ),
    seen as (
      select u.* from (select * from comments union all select * from tasks) u
       where needle = '' or position(needle in lower(u.org_name || ' ' || u.project_name || ' ' || u.body)) > 0
    ),
    flagged as (
      select s.*,
             (s.kind = want_tab or want_tab = 'all' or (want_tab = 'comments' and s.kind = 'comment')
               or (want_tab = 'messages' and s.kind = 'message') or (want_tab = 'tasks' and s.kind = 'task')) as in_tab,
             case want_filter
               when 'open' then not s.is_done
               when 'unread' then not s.is_done and not s.is_read
               when 'waiting' then not s.is_done and s.no_reply
               else s.is_done end as in_filter
        from seen s
    )
    select jsonb_build_object(
      'tabs', jsonb_build_object(
        'all', (select count(*) from flagged where in_filter),
        'comments', (select count(*) from flagged where in_filter and kind = 'comment'),
        'messages', (select count(*) from flagged where in_filter and kind = 'message'),
        'tasks', (select count(*) from flagged where in_filter and kind = 'task')),
      'filters', jsonb_build_object(
        'open', (select count(*) from flagged where in_tab and not is_done),
        'unread', (select count(*) from flagged where in_tab and not is_done and not is_read),
        'waiting', (select count(*) from flagged where in_tab and not is_done and no_reply),
        'done', (select count(*) from flagged where in_tab and is_done)),
      'items', coalesce((select jsonb_agg(jsonb_build_object(
          'id', f.id, 'kind', f.kind, 'projectId', f.project_id, 'organizationId', f.organization_id,
          'organizationName', f.org_name, 'projectName', f.project_name, 'area', f.area, 'context', f.context,
          'body', left(regexp_replace(f.body, '\s+', ' ', 'g'), 400), 'createdAt', f.created_at, 'authorName', f.author_name,
          'read', f.is_read, 'done', f.is_done, 'waiting', f.no_reply and not f.is_done, 'taskId', f.task_id, 'dueOn', f.due_on, 'targetId', f.target_id)
          order by f.created_at desc, f.id)
        from (select * from flagged where in_tab and in_filter order by created_at desc, id limit 200) f), '[]'::jsonb)));
end;
$$;

create or replace function portal.admin_inbox_thread(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  proj uuid := (p ->> 'projectId')::uuid;
  pr portal.projects;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = proj;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object(
    'projectId', pr.id, 'projectName', pr.name, 'closed', pr.phase = 'closed',
    'organizationId', pr.organization_id,
    'organizationName', (select o.name from portal.organizations o where o.id = pr.organization_id),
    'done', exists (select 1 from portal.inbox_thread_done d where d.admin_id = me and d.project_id = proj),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', t.id, 'kind', t.kind, 'area', t.area, 'context', t.context, 'body', t.body, 'createdAt', t.created_at,
          'authorName', t.author_name, 'read', t.is_read, 'taskId', t.task_id, 'targetId', t.target_id) order by t.created_at, t.id)
        from (
          select * from (
            select e.id, case when e.from_client then 'client' else 'staff' end as kind, e.area, e.context, e.body, e.created_at,
                   e.author_name,
                   case when e.from_client then coalesce(st.is_read, e.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) else true end as is_read,
                   l.task_id, e.target_id
              from portal.inbox_events() e
              left join portal.client_item_states st on st.admin_id = me and st.comment_id = e.id
              left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = e.organization_id
              left join portal.inbox_task_links l on l.comment_id = e.id
             where e.project_id = proj
            union all
            select n.id, 'note', 'note', null, n.body, n.created_at, a.email, true, null::uuid, null::uuid
              from portal.private_notes n left join portal.admins a on a.id = n.author_admin_id
             where n.project_id = proj
          ) u order by u.created_at desc, u.id limit 100
        ) t), '[]'::jsonb));
end;
$$;

-- Grants (same block as every migration)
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
