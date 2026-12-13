-- Expected windows per stage (0085). Staff can add a short, plain "expected" window to each stage of a
-- project ("Expected early March"). The client's stage strip shows it. When staff change a window that
-- already had one, the old wording is kept so the client sees one calm line: "This window moved. It was
-- early March." Clearing a window removes it. Stages are the three the client sees: onboarding, project
-- and closed (Wrap-up). Staff write, the API reads for the client by their own project only; RLS is on with
-- no policies, so a client's own queries never read this table.

create table portal.project_phase_windows (
  project_id uuid not null references portal.projects (id) on delete cascade,
  phase text not null check (phase in ('onboarding', 'project', 'closed')),
  window_text text not null check (length(trim(window_text)) between 1 and 80),
  -- the wording before the last change, and when it changed
  previous_text text check (previous_text is null or length(previous_text) between 1 and 80),
  moved_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (project_id, phase)
);
alter table portal.project_phase_windows enable row level security;

create function portal.admin_get_phase_windows(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return portal.phase_windows_json((p ->> 'projectId')::uuid);
end;
$$;

create function portal.phase_windows_json(project uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'phase', w.phase, 'text', w.window_text, 'movedFrom', w.previous_text, 'movedAt', w.moved_at)
         order by case w.phase when 'onboarding' then 1 when 'project' then 2 else 3 end), '[]'::jsonb)
    from portal.project_phase_windows w where w.project_id = phase_windows_json.project;
$$;

-- Set (text given) or clear (empty or missing) the window of one stage.
create function portal.admin_set_phase_window(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  pr portal.projects;
  v_phase text := p ->> 'phase';
  v_text text := nullif(trim(coalesce(p ->> 'text', '')), '');
  old portal.project_phase_windows;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  if v_phase not in ('onboarding', 'project', 'closed') then perform portal.err('invalid_input'); end if;
  select * into old from portal.project_phase_windows where project_id = pr.id and phase = v_phase for update;
  if v_text is null then
    delete from portal.project_phase_windows where project_id = pr.id and phase = v_phase;
  elsif not found then
    insert into portal.project_phase_windows (project_id, phase, window_text, updated_at)
    values (pr.id, v_phase, v_text, portal.p_now(p));
  elsif old.window_text <> v_text then
    update portal.project_phase_windows
       set window_text = v_text, previous_text = old.window_text, moved_at = portal.p_now(p), updated_at = portal.p_now(p)
     where project_id = pr.id and phase = v_phase;
  end if;
  perform portal.log_activity(pr.organization_id, admin_id, 'phase_window_set', 'project', pr.id,
    jsonb_build_object('phase', v_phase));
  return portal.phase_windows_json(pr.id);
end;
$$;

-- What the client's stage strip needs: the stage they are in, the windows, and their email choice (0086).
create function portal.client_stage_plan(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person_id uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
begin
  select * into pr from portal.person_project(person_id);
  if pr.id is null then return jsonb_build_object('project', null); end if;
  return jsonb_build_object('project', jsonb_build_object('phase', pr.phase),
                            'windows', portal.phase_windows_json(pr.id));
end;
$$;

-- Same grants block as every earlier migration: only the API's service role may use these.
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
