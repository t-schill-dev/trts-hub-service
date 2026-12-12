-- Inbox: message to task, and the thread read (0082).
-- One click on a client message makes a task for the Today list (portal.crm_tasks, the same rows "Add task" makes).
-- A link row remembers which message it came from, so the task can lead back to the conversation. Asking twice
-- for the same message returns the task that already exists. Owner only, as every task is. The link row goes when
-- the task goes (a deleted client takes its tasks). Staff only; clients never reach this table.

create table portal.inbox_task_links (
  task_id uuid primary key references portal.crm_tasks (id) on delete cascade,
  comment_id uuid not null unique,
  project_id uuid not null references portal.projects (id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table portal.inbox_task_links enable row level security;

-- p: adminId, commentId, dueOn (optional), now. Returns the task id and whether it already existed.
create function portal.admin_inbox_make_task(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  ev record;
  have uuid;
  new_id uuid;
begin
  perform portal.require_owner(me);
  select e.*, o.name as org_name into ev
    from portal.inbox_events() e join portal.organizations o on o.id = e.organization_id
   where e.id = (p ->> 'commentId')::uuid and e.from_client;
  if not found then perform portal.err('not_found'); end if;
  select l.task_id into have from portal.inbox_task_links l where l.comment_id = ev.id;
  if have is not null then return jsonb_build_object('id', have, 'existing', true); end if;
  new_id := (portal.crm_add_task(jsonb_build_object(
    'adminId', me, 'organizationId', ev.organization_id,
    'title', left('Reply to ' || ev.org_name || ': ' || left(regexp_replace(ev.body, '\s+', ' ', 'g'), 120), 300),
    'dueOn', nullif(p ->> 'dueOn', '')) ) ->> 'id')::uuid;
  insert into portal.inbox_task_links (task_id, comment_id, project_id, created_at)
  values (new_id, ev.id, ev.project_id, portal.p_now(p));
  return jsonb_build_object('id', new_id, 'existing', false);
end;
$$;

-- Open tasks that came from a message: where to open them. Read by the Today list.
create function portal.admin_inbox_task_links(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('links', coalesce((
    select jsonb_agg(jsonb_build_object('taskId', l.task_id, 'projectId', l.project_id, 'commentId', l.comment_id) order by l.created_at)
      from portal.inbox_task_links l join portal.crm_tasks t on t.id = l.task_id where t.done_at is null), '[]'::jsonb));
end;
$$;

-- One conversation, oldest first (the latest 100 items): client messages and staff replies from all four places,
-- plus the private notes written here (kind 'note', staff only). read is my own mark. taskId is set when a task
-- was made from the message.
create function portal.admin_inbox_thread(p jsonb) returns jsonb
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
          'authorName', t.author_name, 'read', t.is_read, 'taskId', t.task_id) order by t.created_at, t.id)
        from (
          select * from (
            select e.id, case when e.from_client then 'client' else 'staff' end as kind, e.area, e.context, e.body, e.created_at,
                   e.author_name,
                   case when e.from_client then coalesce(st.is_read, e.created_at <= coalesce(r.seen_at, '-infinity'::timestamptz)) else true end as is_read,
                   l.task_id
              from portal.inbox_events() e
              left join portal.client_item_states st on st.admin_id = me and st.comment_id = e.id
              left join portal.client_inbox_reads r on r.admin_id = me and r.organization_id = e.organization_id
              left join portal.inbox_task_links l on l.comment_id = e.id
             where e.project_id = proj
            union all
            select n.id, 'note', 'note', null, n.body, n.created_at, a.email, true, null::uuid
              from portal.private_notes n left join portal.admins a on a.id = n.author_admin_id
             where n.project_id = proj
          ) u order by u.created_at desc, u.id limit 100
        ) t), '[]'::jsonb));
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
