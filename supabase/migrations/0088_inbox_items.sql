-- Inbox items (0088): the staff Inbox becomes a table of single items (a comment, a message, a task) instead of one
-- row per conversation. Each item has its OWN read and done mark for each staff member. No new table: the marks
-- are kept in portal.client_item_states (0067), keyed by the item's id (a comment id, or a task id; the column has
-- no foreign key). For a client comment or message: is_read is the read mark and is_deleted means "done" (it has
-- always meant "gone from my list"). For a task: done is the task's own done_at (one state for the whole team,
-- owner only, as every task is) and is_read is the staff member's own read mark (a task starts read).
-- Adds editing for what should be editable: tasks made from a message (title, due date, done) and private notes
-- (change or delete). Existing functions (admin_inbox_list, admin_inbox_thread, admin_inbox_mark, admin_inbox_done)
-- stay as they are; the conversation view and "mark all in this thread" still use them.
-- Clients never reach any of this. Nothing here copies a message.

-- p: adminId, tab (all | comments | messages | tasks), filter (open | unread | waiting | done), q, now.
-- "Messages" are what a client wrote in the project's Messages; "Comments" are what they wrote on a step, a
-- deliverable or a requirement; "Tasks" are tasks made from a message. Open = not done. Waiting on you = a client
-- item that is not done and has no staff reply after it in its conversation, or an open task.
-- Returns tab counts (for the chosen filter), filter counts (for the chosen tab) and up to 200 items, newest first.
create function portal.admin_inbox_items(p jsonb) returns jsonb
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
             l.task_id, null::date as due_on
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
             null::uuid as task_id, t.due_on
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
          'read', f.is_read, 'done', f.is_done, 'waiting', f.no_reply and not f.is_done, 'taskId', f.task_id, 'dueOn', f.due_on)
          order by f.created_at desc, f.id)
        from (select * from flagged where in_tab and in_filter order by created_at desc, id limit 200) f), '[]'::jsonb)));
end;
$$;

-- Read or done for ONE item, my own mark. p: adminId, itemId, read (optional), done (optional), now.
-- A comment or message: done also counts as read; not done puts it back and leaves the read mark alone.
-- A task: read is my own mark; done is the task's, for everyone, and only the owner changes it.
create function portal.admin_inbox_item_state(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  item uuid := (p ->> 'itemId')::uuid;
  at_time timestamptz := portal.p_now(p);
  has_read boolean := p ? 'read' and p ->> 'read' is not null;
  has_done boolean := p ? 'done' and p ->> 'done' is not null;
  want_read boolean := (p ->> 'read')::boolean;
  want_done boolean := (p ->> 'done')::boolean;
  is_task boolean;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if not has_read and not has_done then perform portal.err('invalid_input'); end if;
  is_task := exists (select 1 from portal.inbox_task_links where task_id = item);
  if not is_task and not exists (select 1 from portal.inbox_events() e where e.id = item and e.from_client) then
    perform portal.err('not_found');
  end if;
  if is_task and has_done then
    perform portal.require_owner(me);
    update portal.crm_tasks set done_at = case when want_done then at_time else null end where id = item;
  end if;
  insert into portal.client_item_states (admin_id, comment_id, is_read, is_deleted, updated_at)
  values (me, item,
          case when has_read then want_read when has_done and want_done then true else true end,
          case when is_task then false else coalesce(want_done, false) end,
          at_time)
  on conflict (admin_id, comment_id) do update set
    is_read = case when has_read then want_read when has_done and want_done and not is_task then true else portal.client_item_states.is_read end,
    is_deleted = case when is_task then false when has_done then want_done else portal.client_item_states.is_deleted end,
    updated_at = excluded.updated_at;
  return jsonb_build_object('ok', true);
end;
$$;

-- Edit a task made from a message: title, due date (send null to clear it), done. Owner only. p: adminId, taskId, now,
-- and any of title, dueOn, done.
create function portal.admin_inbox_update_task(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  tid uuid := (p ->> 'taskId')::uuid;
  new_title text := btrim(coalesce(p ->> 'title', ''));
begin
  perform portal.require_owner(me);
  if not exists (select 1 from portal.inbox_task_links where task_id = tid) then perform portal.err('not_found'); end if;
  if p ? 'title' and (new_title = '' or length(new_title) > 300) then perform portal.err('invalid_input'); end if;
  update portal.crm_tasks t set
    title = case when p ? 'title' then new_title else t.title end,
    due_on = case when p ? 'dueOn' then nullif(p ->> 'dueOn', '')::date else t.due_on end,
    done_at = case when p ? 'done' and p ->> 'done' is not null then (case when (p ->> 'done')::boolean then portal.p_now(p) else null end) else t.done_at end
   where t.id = tid;
  return jsonb_build_object('ok', true);
end;
$$;

-- Change or delete a private note. Owner only, like writing one. p: adminId, noteId, body (edit) or delete = true.
create function portal.admin_inbox_edit_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  nid uuid := (p ->> 'noteId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
begin
  perform portal.require_owner(me);
  if not exists (select 1 from portal.private_notes where id = nid and project_id is not null) then perform portal.err('not_found'); end if;
  if coalesce((p ->> 'delete')::boolean, false) then
    delete from portal.private_notes where id = nid;
  else
    if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
    update portal.private_notes set body = text_body, updated_at = portal.p_now(p) where id = nid;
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
