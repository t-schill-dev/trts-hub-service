-- Inbox private notes (0081): a staff member can leave a note on a client conversation that no client can ever read.
-- Uses the existing portal.private_notes table (0003: owner and assistant notes, never shown to clients, row level
-- security on, no policy, no grant to anon or signed-in roles). This adds who wrote a note, makes sure the
-- safeguards are in place even where an earlier hand-made change removed them, and adds one function.
-- A note is tied to a project (the conversation) and shows in that conversation for staff only.
-- No client function reads this table; the inbox_events() function used by the inbox does not include it.

alter table portal.private_notes add column if not exists author_admin_id uuid references portal.admins (id);
alter table portal.private_notes enable row level security;
create index if not exists private_notes_project_idx on portal.private_notes (project_id, created_at);

-- Any active staff member (owner or assistant) adds a note to a conversation. p: adminId, projectId, body, now.
create function portal.admin_inbox_add_note(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  text_body text := btrim(coalesce(p ->> 'body', ''));
  pr portal.projects;
  note_id uuid;
begin
  if not portal.is_active_admin(me) then perform portal.err('forbidden'); end if;
  if text_body = '' or length(text_body) > 4000 then perform portal.err('invalid_input'); end if;
  select * into pr from portal.projects where id = (p ->> 'projectId')::uuid;
  if not found then perform portal.err('not_found'); end if;
  insert into portal.private_notes (organization_id, project_id, body, author_admin_id, created_at)
  values (pr.organization_id, pr.id, text_body, me, portal.p_now(p))
  returning id into note_id;
  return jsonb_build_object('noteId', note_id);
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
