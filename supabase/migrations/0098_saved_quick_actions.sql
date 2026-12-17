-- Saved quick actions: the owner's own shortcuts on the Quick actions screen. NOT applied yet: waits for the owner's OK.
-- A shortcut is only a saved TEXT recipe: a name, a kind (note, task or follow-up), the words to use and, for a task or a
-- follow-up, how many days from today the date should be. Using one fills the same box the owner types in; the owner still
-- picks the contact, sees the plain-sentence preview and presses Apply. It never runs anything on its own, adds no new kind
-- of change, and stores no contact data. Owner only. RLS on with no policy. Every UPDATE and DELETE has a WHERE clause.
-- Grants are last, as in every migration.

create table portal.quick_actions (
  id uuid primary key default gen_random_uuid(),
  label text not null check (length(trim(label)) between 1 and 60),
  kind text not null check (kind in ('note', 'task', 'followup')),
  body text not null default '' check (length(body) <= 500),
  due_in_days integer check (due_in_days between 0 and 365),
  created_by uuid not null references portal.admins (id),
  created_at timestamptz not null default now(),
  -- a note has no date; a task or follow-up may have one
  check (kind <> 'note' or due_in_days is null),
  -- a note and a task need words; a follow-up may be date only
  check (kind = 'followup' or length(trim(body)) > 0)
);
alter table portal.quick_actions enable row level security;

create function portal.admin_quick_actions_list(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', q.id, 'label', q.label, 'kind', q.kind, 'body', q.body, 'dueInDays', q.due_in_days)
                     order by q.created_at)
      from portal.quick_actions q), '[]'::jsonb);
end;
$$;

create function portal.admin_quick_action_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  qid uuid := nullif(p ->> 'id', '')::uuid;
  new_id uuid;
begin
  perform portal.require_owner(admin_id);
  if qid is null then
    if (select count(*) from portal.quick_actions) >= 30 then perform portal.err('quick_action_limit'); end if;
    insert into portal.quick_actions (label, kind, body, due_in_days, created_by)
    values (p ->> 'label', p ->> 'kind', coalesce(p ->> 'body', ''), nullif(p ->> 'dueInDays', '')::integer, admin_id)
    returning id into new_id;
    return jsonb_build_object('id', new_id);
  end if;
  update portal.quick_actions
     set label = p ->> 'label', kind = p ->> 'kind', body = coalesce(p ->> 'body', ''),
         due_in_days = nullif(p ->> 'dueInDays', '')::integer
   where id = qid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('id', qid);
end;
$$;

create function portal.admin_quick_action_delete(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.quick_actions where id = (p ->> 'id')::uuid;
  if not found then perform portal.err('not_found'); end if;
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
