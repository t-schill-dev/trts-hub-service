-- Stage change emails, the client's choice (0086). Off by default. Each person chooses for themselves:
--   off    no email when the stage changes (the default)
--   act    an email only when something is waiting for them in the new stage
--   every  an email at every stage change
-- One notification per person per stage change at most (the notification key is the stage and the project),
-- sent by the same worker that sends the other event emails; never to anyone who has not chosen it, and
-- never to staff. The wording has no urgency: it says the project moved to a stage and links to the portal.

alter table portal.people
  add column stage_email text not null default 'off' check (stage_email in ('off', 'act', 'every'));

create function portal.client_get_stage_email(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  return (select jsonb_build_object('choice', pe.stage_email) from portal.people pe
           where pe.id = (p ->> 'personId')::uuid and pe.active);
end;
$$;

create function portal.client_set_stage_email(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare pe portal.people;
begin
  if p ->> 'choice' not in ('off', 'act', 'every') then perform portal.err('invalid_input'); end if;
  update portal.people set stage_email = p ->> 'choice', updated_at = portal.p_now(p)
   where id = (p ->> 'personId')::uuid and active returning * into pe;
  if not found then perform portal.err('forbidden'); end if;
  perform portal.log_person_activity(pe.organization_id, pe.id, 'stage_email_setting', 'person', pe.id,
    jsonb_build_object('choice', pe.stage_email));
  return jsonb_build_object('choice', pe.stage_email);
end;
$$;

create function portal.trg_stage_changed() returns trigger
language plpgsql
set search_path = ''
as $$
declare
  pe record;
  label text := case new.phase when 'onboarding' then 'Onboarding' when 'project' then 'Project' else 'Wrap-up' end;
  wanted boolean;
begin
  if new.phase is not distinct from old.phase then return new; end if;
  for pe in
    select x.id, x.stage_email from portal.people x
     where x.organization_id = new.organization_id and x.active and x.invited_at is not null and x.stage_email <> 'off'
  loop
    wanted := pe.stage_email = 'every';
    if not wanted then
      -- "Only when I need to act": something is open for this person in the new stage. The approver also
      -- has the first review of the Project stage waiting.
      wanted := exists (select 1 from portal.client_step_rows(new, pe.id) r
                         where r.for_you and r.state in ('not_started', 'in_progress'))
             or (new.phase = 'project' and new.approver_person_id = pe.id);
    end if;
    if wanted then
      perform portal.notify_org(new.organization_id, 'stage_' || new.phase,
        'Your project is now in the ' || label || ' stage', '/', new.id, pe.id);
    end if;
  end loop;
  return new;
end;
$$;
create trigger projects_stage_changed after update of phase on portal.projects
  for each row execute function portal.trg_stage_changed();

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
