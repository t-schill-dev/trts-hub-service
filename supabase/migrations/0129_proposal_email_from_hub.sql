-- Sending the proposal from the hub (the Deal card: add the proposal file, Create draft, Send).
--  - Uploading the proposal file no longer marks the deal "Proposal sent": only sending it does. (Before, migration
--    0029 marked it sent the moment the file was uploaded, before any email went out.)
--  - admin_mail_attachment: a stored file the owner attaches to an email (owner only, ready files only).
--  - admin_record_proposal_email: after the hub sent the proposal, the deal is marked sent (moved to Proposal sent
--    from In conversation) and the CRM timeline keeps who it went to, the subject and the file names.

create or replace function portal.finish_upload(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  d portal.documents;
  agreement portal.steps;
begin
  perform portal.pending_upload(p);
  select * into d from portal.documents where id = (p ->> 'documentId')::uuid and status = 'pending' for update;
  if not found then perform portal.err('not_found'); end if;
  update portal.documents set status = 'ready', ready_at = portal.p_now(p) where id = d.id;
  if d.upload_item_id is not null then
    update portal.upload_request_items
       set status = 'received', received_at = coalesce(received_at, portal.p_now(p)), document_id = d.id
     where id = d.upload_item_id;
    perform portal.sync_upload_step((select step_id from portal.upload_request_items where id = d.upload_item_id),
                                    d.uploaded_by_admin);
  end if;
  insert into portal.activity_log (organization_id, actor_admin_id, actor_person_id, event, target_type, target_id, details)
  values (d.organization_id, d.uploaded_by_admin, d.uploaded_by_person, 'file_uploaded', 'document', d.id,
          jsonb_build_object('folder', d.folder, 'sizeBytes', d.size_bytes, 'purpose', d.purpose));

  if d.purpose = 'signed_agreement' then
    select s.* into agreement from portal.steps s
      join portal.projects pr on pr.id = s.project_id
     where pr.organization_id = d.organization_id and s.link_slot = 'agreement' and s.status = 'open'
     limit 1 for update of s;
    if found then
      update portal.steps
         set status = 'done', completed_by = null, completed_by_admin = d.uploaded_by_admin,
             completed_at = portal.p_now(p)
       where id = agreement.id;
      perform portal.log_activity(d.organization_id, d.uploaded_by_admin, 'step_done', 'step', agreement.id,
        jsonb_build_object('title', agreement.title, 'reason', 'signed_agreement_uploaded'));
    end if;
  end if;
  return jsonb_build_object('ok', true);
end;
$$;


create function portal.admin_mail_attachment(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  d portal.documents;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into d from portal.documents where id = (p ->> 'documentId')::uuid and status = 'ready';
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('key', d.r2_key, 'name', d.display_name, 'contentType', d.content_type,
                            'sizeBytes', d.size_bytes, 'organizationId', d.organization_id);
end;
$$;

create function portal.admin_record_proposal_email(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.crm_deals;
  recipients text := (select string_agg(x, ', ') from jsonb_array_elements_text(coalesce(p -> 'to', '[]'::jsonb)) x);
  files text := (select string_agg(x, ', ') from jsonb_array_elements_text(coalesce(p -> 'files', '[]'::jsonb)) x);
begin
  perform portal.require_owner(admin_id);
  select * into d from portal.crm_deals where id = (p ->> 'dealId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.proposal_sent_at is null and d.stage in ('in_conversation', 'proposal_sent') then
    update portal.crm_deals set proposal_sent_at = portal.p_now(p) where id = d.id returning * into d;
  end if;
  if d.stage = 'in_conversation' then
    perform portal.crm_move_stage(jsonb_build_object('adminId', admin_id, 'dealId', d.id, 'stage', 'proposal_sent', 'now', p ->> 'now'));
  end if;
  insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id, created_at)
  values (d.organization_id, 'email', 'Proposal emailed from the hub',
          left(concat_ws(E'\n', 'To: ' || recipients, 'Subject: ' || nullif(p ->> 'subject', ''),
                         'Attached: ' || coalesce(files, 'nothing')), 4000),
          admin_id, portal.p_now(p));
  perform portal.log_activity(d.organization_id, admin_id, 'proposal_emailed', 'deal', d.id,
    jsonb_build_object('to', coalesce(p -> 'to', '[]'::jsonb), 'subject', p ->> 'subject',
                       'files', coalesce(p -> 'files', '[]'::jsonb), 'threadId', p ->> 'threadId'));
  return jsonb_build_object('proposalSentAt', d.proposal_sent_at);
end;
$$;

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
