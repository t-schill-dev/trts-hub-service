-- One onboarding step added by hand to a project that is already running.
-- The owner or assistant types a title (and, if they like, a type, who it is for, a link, a due date and a note);
-- it goes at the end of the list. Templates stay a way to set a project up; this is for the one extra step.
create function portal.admin_add_step(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  v_title text := trim(coalesce(p ->> 'title', ''));
  v_type text := coalesce(nullif(p ->> 'type', ''), 'acknowledge');
  v_for text := coalesce(nullif(p ->> 'forWhom', ''), 'client_team');
  v_link text := nullif(trim(coalesce(p ->> 'link', '')), '');
  v_due date := nullif(p ->> 'dueOn', '')::date;
  at_time timestamptz := portal.p_now(p);
  next_order integer;
  new_id uuid;
begin
  if admin_id is not null and not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if pr.phase = 'closed' then perform portal.err('wrong_phase'); end if;
  if v_title = '' or length(v_title) > 200 then perform portal.err('invalid_title'); end if;
  if v_type not in ('upload_request', 'external_link', 'acknowledge', 'approval', 'info') then perform portal.err('invalid_type'); end if;
  if v_for not in ('client_team', 'approver', 'owner') then perform portal.err('invalid_for_whom'); end if;
  if v_link is not null and v_type <> 'external_link' then perform portal.err('wrong_step_type'); end if;

  select coalesce(max(sort_order), 0) + 1 into next_order from portal.steps where project_id = pr.id;
  insert into portal.steps (project_id, type, for_whom, title, body, link, sort_order, status, completed_at, due_at)
  values (pr.id, v_type, v_for, v_title, coalesce(p ->> 'body', ''), v_link, next_order,
          case when v_type = 'info' then 'done' else 'open' end,
          case when v_type = 'info' then at_time end,
          case when v_due is not null then portal.due_from_kickoff(v_due, 0) end)
  returning id into new_id;
  perform portal.log_activity(pr.organization_id, admin_id, 'step_added', 'step', new_id, jsonb_build_object('title', v_title));
  return jsonb_build_object('id', new_id);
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
