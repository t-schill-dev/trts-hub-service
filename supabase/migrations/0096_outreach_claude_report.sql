-- Claude status report for outreach drafts. NOT applied yet: waits for the owner's OK. Apply after 0095.
-- The owner writes first-touch drafts in a Claude chat (Gmail connector saves them to Gmail) and later asks Claude
-- for a status check. Claude answers with a short JSON report; the owner pastes it into the hub, sees what it would
-- change, and presses Apply. This function applies one report. Nothing here sends an email.
-- Per lead (the lead must already have an outreach draft, made by the Reach out window):
--   drafted    the text Claude wrote replaces the placeholder (the opt-out line is added if it is missing);
--   sent       the draft is marked Sent and the lead moves from To contact to Contacted (as on the board);
--   replied    like sent, plus a line in the activity log;
--   opted_out  the contact is marked do not contact and the draft is discarded;
--   bounced    the draft is discarded and the address problem is logged (not do not contact);
--   skipped    the draft is discarded.
-- Each of sent, replied, opted_out and bounced also adds one line to the contact's timeline (kind email, with Claude's
-- short note if there is one), so the contact page and the Last activity date show it. Only the owner's pasted,
-- previewed report can do this; Claude never writes to the hub.
-- Owner only. Every UPDATE has a WHERE clause. Adds one function, no table.

create function portal.admin_outreach_report(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.outreach_settings;
  it jsonb;
  org uuid;
  st text;
  d portal.staff_drafts;
  newbody text;
  applied integer := 0;
  skipped jsonb := '[]'::jsonb;
begin
  perform portal.require_owner(admin_id);
  select * into s from portal.outreach_settings;
  for it in select * from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    org := (it ->> 'organizationId')::uuid;
    st := it ->> 'status';
    select * into d from portal.staff_drafts x where x.kind = 'outreach' and x.organization_id = org and x.period_key = 'first-touch';
    if not found or st is null or st not in ('drafted', 'sent', 'replied', 'opted_out', 'bounced', 'skipped') then
      skipped := skipped || jsonb_build_array(jsonb_build_object('organizationId', org, 'reason', case when not found then 'no_draft' else 'bad_status' end));
      continue;
    end if;

    if st = 'drafted' then
      if d.status <> 'draft' then
        skipped := skipped || jsonb_build_array(jsonb_build_object('organizationId', org, 'reason', 'already_closed'));
        continue;
      end if;
      newbody := btrim(coalesce(it ->> 'body', ''));
      if newbody <> '' then
        if position(s.opt_out_line in newbody) = 0 then newbody := newbody || E'\n\n' || s.opt_out_line; end if;
        update portal.staff_drafts
           set body = left(newbody, 8000),
               subject = coalesce(nullif(left(btrim(coalesce(it ->> 'subject', '')), 200), ''), subject),
               details = details || jsonb_build_object('inGmail', true)
         where id = d.id;
      else
        update portal.staff_drafts set details = details || jsonb_build_object('inGmail', true) where id = d.id;
      end if;
    elsif st in ('sent', 'replied') then
      if d.status = 'draft' then
        update portal.staff_drafts set status = 'sent', resolved_at = portal.p_now(p), resolved_by = admin_id where id = d.id;
        perform portal.admin_outreach_sent(jsonb_build_object('adminId', admin_id, 'draftId', d.id, 'now', p ->> 'now'));
      end if;
      if st = 'replied' then
        update portal.staff_drafts set details = details || jsonb_build_object('replied', true) where id = d.id;
        perform portal.log_activity(org, admin_id, 'outreach_replied', 'draft', d.id, '{}'::jsonb);
      end if;
    else
      if d.status = 'draft' then
        update portal.staff_drafts set status = 'discarded', resolved_at = portal.p_now(p), resolved_by = admin_id where id = d.id;
      end if;
      if st = 'opted_out' then
        update portal.organizations set do_not_contact = true where id = org;
        perform portal.log_activity(org, admin_id, 'do_not_contact_on', 'organization', org, jsonb_build_object('via', 'outreach_report'));
      else
        perform portal.log_activity(org, admin_id, case st when 'bounced' then 'outreach_bounced' else 'outreach_skipped' end, 'draft', d.id, '{}'::jsonb);
      end if;
    end if;
    if st in ('sent', 'replied', 'opted_out', 'bounced') then
      insert into portal.crm_timeline (organization_id, kind, title, body, actor_admin_id)
      values (org, 'email',
              case st when 'sent' then 'First email sent' when 'replied' then 'Reply received' when 'opted_out' then 'Asked not to be contacted' else 'First email bounced' end,
              nullif(left(btrim(coalesce(it ->> 'note', '')), 1000), ''), admin_id);
    end if;
    applied := applied + 1;
  end loop;
  return jsonb_build_object('applied', applied, 'skipped', skipped);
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
