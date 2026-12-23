-- Deleting a client failed once newer features added tables that point at the client's steps, projects,
-- documents and people (actions, deliverables, invoices, requirements, notifications and so on): the
-- database refused with a foreign key error. This rewrites admin_delete_client so it removes every
-- table that belongs to the client, children before parents. Same inputs and result as before.
-- Replaces the function only; no existing row is changed.

create or replace function portal.admin_delete_client(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  org_id uuid := (p ->> 'organizationId')::uuid;
  org portal.organizations;
  keys jsonb;
  auths jsonb;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  select * into org from portal.organizations where id = org_id for update;
  if not found then perform portal.err('not_found'); end if;

  perform set_config('portal.allow_purge', 'on', true);
  keys := coalesce((select jsonb_agg(r2_key) from portal.documents where organization_id = org_id), '[]'::jsonb);
  auths := coalesce((select jsonb_agg(auth_user_id) from portal.people
                      where organization_id = org_id and auth_user_id is not null), '[]'::jsonb);

  -- Review rounds, decisions and requirements.
  delete from portal.decisions where organization_id = org_id;
  delete from portal.round_views
   where organization_id = org_id
      or person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.round_comments where organization_id = org_id;
  delete from portal.requirement_attachments where organization_id = org_id;
  delete from portal.requirement_comments where organization_id = org_id;
  delete from portal.requirement_decisions where organization_id = org_id;
  delete from portal.requirements where organization_id = org_id;
  delete from portal.invoices where organization_id = org_id;
  delete from portal.deliverable_rounds where organization_id = org_id;
  delete from portal.deliverables where organization_id = org_id;

  -- Files.
  delete from portal.document_downloads
   where organization_id = org_id
      or person_id in (select id from portal.people where organization_id = org_id);
  update portal.upload_request_items set document_id = null
   where document_id in (select id from portal.documents where organization_id = org_id);
  delete from portal.documents where organization_id = org_id;

  -- Steps, actions and project extras.
  delete from portal.step_comments where organization_id = org_id;
  delete from portal.actions where organization_id = org_id;
  delete from portal.steps where project_id in (select id from portal.projects where organization_id = org_id);
  delete from portal.project_comments where organization_id = org_id;
  delete from portal.weekly_updates where organization_id = org_id;
  delete from portal.staff_drafts where organization_id = org_id;
  delete from portal.ai_drafts where organization_id = org_id;
  delete from portal.private_notes where organization_id = org_id;
  delete from portal.projects where organization_id = org_id;

  -- CRM.
  delete from portal.crm_deal_stage_history
   where deal_id in (select id from portal.crm_deals where organization_id = org_id);
  delete from portal.crm_deals where organization_id = org_id;
  delete from portal.crm_tasks where organization_id = org_id;
  delete from portal.crm_timeline where organization_id = org_id;
  delete from portal.crm_bookings where organization_id = org_id;
  delete from portal.intake_submissions where organization_id = org_id;
  delete from portal.crm_contacts where organization_id = org_id;
  delete from portal.team_messages where organization_id = org_id;

  -- People, notices and logs.
  delete from portal.notifications
   where organization_id = org_id
      or recipient_person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.reminders_sent
   where person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.activity_log
   where organization_id = org_id
      or actor_person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.sign_in_log
   where organization_id = org_id
      or person_id in (select id from portal.people where organization_id = org_id);
  delete from portal.people where organization_id = org_id;
  update portal.organizations set possible_duplicate_of = null where possible_duplicate_of = org_id;
  delete from portal.organizations where id = org_id;
  perform set_config('portal.allow_purge', 'off', true);
  insert into portal.activity_log (actor_admin_id, event, target_type, details)
  values ((p ->> 'adminId')::uuid, 'client_deleted', 'organization',
          jsonb_build_object('name', org.name, 'lifecycle', org.lifecycle));

  return jsonb_build_object('name', org.name, 'r2Keys', keys, 'authUserIds', auths);
end;
$$;
