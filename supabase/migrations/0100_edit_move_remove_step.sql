-- Edit, move and remove an onboarding step, whatever has happened on it. The owner or assistant can always change a
-- step. Removing one that already has history (done or skipped, a document received, a comment, an action sent)
-- needs force = true, which the screen sends only after the person confirms the warning.

create function portal.admin_update_step_details(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.steps;
  org uuid;
  v_title text;
  v_for text;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  v_title := case when p ? 'title' then trim(coalesce(p ->> 'title', '')) else s.title end;
  v_for := case when p ? 'forWhom' then p ->> 'forWhom' else s.for_whom end;
  if v_title = '' or length(v_title) > 200 then perform portal.err('invalid_title'); end if;
  if v_for not in ('client_team', 'approver', 'owner') then perform portal.err('invalid_for_whom'); end if;
  update portal.steps
     set title = v_title,
         for_whom = v_for,
         body = case when p ? 'body' then coalesce(p ->> 'body', '') else body end,
         due_at = case when p ? 'dueOn' then
                    (case when nullif(p ->> 'dueOn', '') is null then null else portal.due_from_kickoff((p ->> 'dueOn')::date, 0) end)
                  else due_at end
   where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_edited', 'step', s.id, jsonb_build_object('title', v_title));
  return jsonb_build_object('ok', true);
end;
$$;

-- Move a step one place up or down, or to a place in the list (drag and drop sends toIndex, counted from 0).
create function portal.admin_move_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  dir text := p ->> 'direction';
  s portal.steps;
  ids uuid[];
  cur integer;
  target integer;
  org uuid;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if dir is null and (p ->> 'toIndex') is null then perform portal.err('invalid_input'); end if;
  if dir is not null and dir not in ('up', 'down') then perform portal.err('invalid_input'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  select array_agg(id order by sort_order) into ids from portal.steps where project_id = s.project_id;
  cur := array_position(ids, s.id) - 1;
  target := case when dir = 'up' then cur - 1 when dir = 'down' then cur + 1 else (p ->> 'toIndex')::integer end;
  target := greatest(0, least(target, array_length(ids, 1) - 1));
  if target = cur then return jsonb_build_object('ok', true); end if;
  ids := array_remove(ids, s.id);
  ids := ids[1:target] || s.id || ids[target + 1:array_length(ids, 1)];
  -- (project_id, sort_order) is unique: park every step on a negative number, then number them 1..n in the new order
  update portal.steps set sort_order = -sort_order where project_id = s.project_id;
  update portal.steps st set sort_order = o.n
    from (select id, row_number() over () as n from unnest(ids) as id) o
   where st.id = o.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_moved', 'step', s.id, jsonb_build_object('title', s.title));
  return jsonb_build_object('ok', true);
end;
$$;

create function portal.admin_remove_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  force boolean := coalesce((p ->> 'force')::boolean, false);
  s portal.steps;
  org uuid;
  had_history boolean;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  s := portal.admin_step_for_update((p ->> 'stepId')::uuid);
  had_history := s.status <> 'open'
    or exists (select 1 from portal.upload_request_items where step_id = s.id and status = 'received')
    or exists (select 1 from portal.step_comments where step_id = s.id)
    or exists (select 1 from portal.actions where step_id = s.id);
  if had_history and not force then perform portal.err('step_has_history'); end if;

  update portal.steps set unlocks_after_step_id = null where unlocks_after_step_id = s.id;
  update portal.actions set step_id = null where step_id = s.id;
  update portal.documents set upload_item_id = null
   where upload_item_id in (select id from portal.upload_request_items where step_id = s.id);
  delete from portal.step_comments where step_id = s.id;
  delete from portal.steps where id = s.id;
  select organization_id into org from portal.projects where id = s.project_id;
  perform portal.log_activity(org, admin_id, 'step_removed', 'step', null,
    jsonb_build_object('title', s.title, 'hadHistory', had_history));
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
