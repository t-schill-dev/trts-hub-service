-- The client's own checklist (0127): the client team ticks off each document asked for, as their own to-do list
-- ("we have this one ready"). The tick is the client's alone: no staff function reads this table, nothing is sent to
-- the owner, and it never marks an item Received. The owner still marks each item Received (or it arrives by upload).
-- One tick per item for the whole client team, so everyone on the team sees the same list.

create table portal.client_item_ticks (
  item_id uuid primary key references portal.upload_request_items(id) on delete cascade,
  organization_id uuid not null references portal.organizations(id) on delete cascade,
  ticked_by_person uuid references portal.people(id) on delete set null,
  ticked_at timestamptz not null
);
alter table portal.client_item_ticks enable row level security;

-- p: personId. The ids of the items the team ticked, for items of its open projects.
create function portal.client_list_ticks(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(t.item_id order by t.ticked_at), '[]'::jsonb)
    from portal.people pe
    join portal.client_item_ticks t on t.organization_id = pe.organization_id
   where pe.id = (p ->> 'personId')::uuid and pe.active;
$$;

-- p: personId, itemId, ticked (boolean), now. Only an item of a document request in the person's own open project.
create function portal.client_set_tick(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  item uuid := (p ->> 'itemId')::uuid;
  pr portal.projects;
begin
  select * into pr from portal.person_project(person);
  if pr.id is null then perform portal.err('not_found'); end if;
  if not exists (select 1 from portal.upload_request_items i join portal.steps s on s.id = i.step_id
                  where i.id = item and s.project_id = pr.id and s.for_whom = 'client_team') then
    perform portal.err('not_found');
  end if;
  if coalesce((p ->> 'ticked')::boolean, false) then
    insert into portal.client_item_ticks (item_id, organization_id, ticked_by_person, ticked_at)
    values (item, pr.organization_id, person, portal.p_now(p))
    on conflict (item_id) do nothing;
  else
    delete from portal.client_item_ticks where item_id = item;
  end if;
  return jsonb_build_object('ok', true);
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
