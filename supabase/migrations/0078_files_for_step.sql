-- Files context: which step a file is for, and what is still needed. DRAFT until the owner approves.
-- Replaces the two file list functions from 0044 (same fields, plus forStep and forStepId) and adds two
-- read functions that list the document requests still waiting on the client. No table or row changes;
-- row-level security is unchanged (service role only, client functions check the person's organization).
--  - forStep: the title of the step the file answers: the upload request it was added to, or the Services
--    agreement step for a signed agreement. Null for files with no step.
--  - outstanding: items of the project's upload requests with status still_needed, for the open project.
--    A client sees only their own organization's. Wording stays calm on the client side (web copy).

create or replace function portal.client_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', coalesce(d.uploaded_by_person = pe.id, false), 'purpose', d.purpose,
           'forStepId', st.id, 'forStep', st.title)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    join portal.people pe on pe.organization_id = d.organization_id
    left join portal.people up on up.id = d.uploaded_by_person
    left join portal.projects pr on pr.id = d.project_id
    left join portal.upload_request_items it on it.id = d.upload_item_id
    left join lateral (
      select s.id, s.title from portal.steps s
       where s.id = it.step_id
          or (it.id is null and d.purpose = 'signed_agreement' and s.project_id = d.project_id and s.link_slot = 'agreement')
       order by (s.id = it.step_id) desc nulls last
       limit 1
    ) st on true
   where pe.id = (p ->> 'personId')::uuid and pe.active and d.status = 'ready';
$$;

create or replace function portal.admin_list_documents(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'folder', d.folder, 'name', d.display_name, 'size', d.size_bytes,
           'contentType', d.content_type, 'readOnly', d.read_only, 'addedAt', d.ready_at,
           'projectId', d.project_id, 'projectName', pr.name, 'projectPhase', pr.phase,
           'expiresAt', pr.closed_at + portal.file_retention(), 'expiredAt', d.expired_at,
           'uploadedByRole', case when d.uploaded_by_person is not null then 'client' else 'owner' end,
           'uploadedBy', case when d.uploaded_by_person is not null then coalesce(nullif(up.display_name, ''), up.email) end,
           'mine', d.uploaded_by_admin is not null, 'purpose', d.purpose,
           'forStepId', st.id, 'forStep', st.title)
         order by d.ready_at desc), '[]'::jsonb)
    from portal.documents d
    left join portal.people up on up.id = d.uploaded_by_person
    left join portal.projects pr on pr.id = d.project_id
    left join portal.upload_request_items it on it.id = d.upload_item_id
    left join lateral (
      select s.id, s.title from portal.steps s
       where s.id = it.step_id
          or (it.id is null and d.purpose = 'signed_agreement' and s.project_id = d.project_id and s.link_slot = 'agreement')
       order by (s.id = it.step_id) desc nulls last
       limit 1
    ) st on true
   where d.organization_id = (p ->> 'organizationId')::uuid and d.status = 'ready'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
$$;

-- What a client's open project still waits on, one line per document asked for.
create function portal.client_list_outstanding_files(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', it.id, 'label', it.label, 'stepId', s.id, 'forStep', s.title, 'projectId', pr.id, 'projectName', pr.name)
         order by s.sort_order, it.sort_order), '[]'::jsonb)
    from portal.people pe
    join portal.projects pr on pr.organization_id = pe.organization_id and pr.phase <> 'closed'
    join portal.steps s on s.project_id = pr.id and s.type = 'upload_request' and s.status = 'open'
    join portal.upload_request_items it on it.step_id = s.id and it.status = 'still_needed'
   where pe.id = (p ->> 'personId')::uuid and pe.active;
$$;

-- The same for staff: one client's open projects.
create function portal.admin_list_outstanding_files(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', it.id, 'label', it.label, 'stepId', s.id, 'forStep', s.title, 'projectId', pr.id, 'projectName', pr.name)
         order by s.sort_order, it.sort_order), '[]'::jsonb)
    from portal.projects pr
    join portal.steps s on s.project_id = pr.id and s.type = 'upload_request' and s.status = 'open'
    join portal.upload_request_items it on it.step_id = s.id and it.status = 'still_needed'
   where pr.organization_id = (p ->> 'organizationId')::uuid and pr.phase <> 'closed'
     and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active);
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
end
$$;
