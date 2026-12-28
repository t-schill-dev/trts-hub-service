-- Client files (0126): a client can rename a file their team uploaded, and add links (a shared drive folder, a
-- video, a page) to Files beside the uploads. The owner sees both in the client's Files and can remove a link.
-- Renaming keeps the file type: the ending (.pdf, .docx) stays, so the download still opens the same way.
-- A new link tells the owner once (bell), like an upload. Nothing here changes an existing row.

create table portal.client_links (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references portal.organizations(id) on delete cascade,
  project_id uuid references portal.projects(id) on delete set null,
  title text not null check (length(btrim(title)) between 1 and 200),
  url text not null check (url ~ '^https://[^\s]+$' and length(url) <= 2000),
  added_by_person uuid references portal.people(id) on delete set null,
  added_by_admin uuid references portal.admins(id) on delete set null,
  created_at timestamptz not null,
  removed_at timestamptz
);
create index client_links_org on portal.client_links (organization_id) where removed_at is null;
alter table portal.client_links enable row level security;

create function portal.link_json(l portal.client_links, me uuid) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', l.id, 'title', l.title, 'url', l.url, 'addedAt', l.created_at,
    'addedBy', case when l.added_by_person is not null
                    then (select nullif(pe.display_name, '') from portal.people pe where pe.id = l.added_by_person) end,
    'addedByRole', case when l.added_by_person is not null then 'client' else 'owner' end,
    'mine', me is not null and l.added_by_person = me,
    'projectId', l.project_id);
$$;

-- p: personId, documentId, name, now. Any file in the team's "From you" folder that is ready and not read-only.
create function portal.client_rename_document(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  new_name text := btrim(coalesce(p ->> 'name', ''));
  ending text;
  d portal.documents;
begin
  if new_name = '' or length(new_name) > 200 then perform portal.err('invalid_input'); end if;
  select dd.* into d
    from portal.documents dd
    join portal.people pe on pe.organization_id = dd.organization_id
    join portal.organizations o on o.id = dd.organization_id and o.status = 'active'
   where dd.id = (p ->> 'documentId')::uuid and pe.id = person and pe.active
     and dd.status = 'ready' and dd.folder = 'from_client' and not dd.read_only
   for update of dd;
  if not found then perform portal.err('not_found'); end if;
  ending := substring(d.display_name from '(\.[A-Za-z0-9]{1,8})$');
  if ending is not null and lower(right(new_name, length(ending))) <> lower(ending) then
    new_name := left(new_name, 200 - length(ending)) || ending;
  end if;
  if new_name = d.display_name then return jsonb_build_object('name', new_name); end if;
  update portal.documents set display_name = new_name where id = d.id;
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (d.organization_id, person, 'file_renamed_by_client', 'document', d.id,
          jsonb_build_object('from', d.display_name, 'to', new_name));
  return jsonb_build_object('name', new_name);
end;
$$;

-- p: personId. The team's links, newest first.
create function portal.client_list_links(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  org uuid;
begin
  select pe.organization_id into org
    from portal.people pe join portal.organizations o on o.id = pe.organization_id and o.status = 'active'
   where pe.id = person and pe.active;
  if org is null then perform portal.err('not_found'); end if;
  return coalesce((select jsonb_agg(portal.link_json(l, person) order by l.created_at desc, l.id)
                     from portal.client_links l where l.organization_id = org and l.removed_at is null), '[]'::jsonb);
end;
$$;

-- p: personId, title, url, now.
create function portal.client_add_link(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  pr portal.projects;
  l portal.client_links;
  ttl text := btrim(coalesce(p ->> 'title', ''));
  link text := btrim(coalesce(p ->> 'url', ''));
begin
  select * into pr from portal.person_project(person);
  if pr.id is null then perform portal.err('not_found'); end if;
  if ttl = '' or length(ttl) > 200 or link !~ '^https://[^\s]+$' or length(link) > 2000 then perform portal.err('invalid_input'); end if;
  insert into portal.client_links (organization_id, project_id, title, url, added_by_person, created_at)
  values (pr.organization_id, pr.id, ttl, link, person, portal.p_now(p))
  returning * into l;
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (pr.organization_id, person, 'link_added_by_client', 'link', l.id, jsonb_build_object('label', ttl));
  perform portal.notify_owners(pr.organization_id, 'link_added', portal.org_name(pr.organization_id) || ' added a link in Files', l.id);
  return portal.link_json(l, person);
end;
$$;

-- p: personId, linkId, now. A client removes a link their team added.
create function portal.client_remove_link(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  person uuid := (p ->> 'personId')::uuid;
  l portal.client_links;
begin
  select ll.* into l
    from portal.client_links ll
    join portal.people pe on pe.organization_id = ll.organization_id
   where ll.id = (p ->> 'linkId')::uuid and pe.id = person and pe.active
     and ll.removed_at is null and ll.added_by_person is not null
   for update of ll;
  if not found then perform portal.err('not_found'); end if;
  update portal.client_links set removed_at = portal.p_now(p) where id = l.id;
  insert into portal.activity_log (organization_id, actor_person_id, event, target_type, target_id, details)
  values (l.organization_id, person, 'link_removed_by_client', 'link', l.id, jsonb_build_object('label', l.title));
  return jsonb_build_object('ok', true);
end;
$$;

-- p: adminId, organizationId. Staff (owner and assistant) read a client's links.
create function portal.admin_list_links(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return coalesce((select jsonb_agg(portal.link_json(l, null) order by l.created_at desc, l.id)
                     from portal.client_links l
                    where l.organization_id = (p ->> 'organizationId')::uuid and l.removed_at is null), '[]'::jsonb);
end;
$$;

-- p: adminId, linkId, now. The owner removes a link.
create function portal.admin_remove_link(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  l portal.client_links;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into l from portal.client_links where id = (p ->> 'linkId')::uuid and removed_at is null for update;
  if not found then perform portal.err('not_found'); end if;
  update portal.client_links set removed_at = portal.p_now(p) where id = l.id;
  insert into portal.activity_log (organization_id, actor_admin_id, event, target_type, target_id, details)
  values (l.organization_id, (p ->> 'adminId')::uuid, 'link_removed', 'link', l.id, jsonb_build_object('label', l.title));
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
