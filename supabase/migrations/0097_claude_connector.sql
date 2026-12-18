-- Claude connector (MCP) support. NOT applied yet: waits for the owner's OK. Apply after 0096.
-- Claude, connected to the hub as a custom connector, can (1) read the leads reserved for a Claude chat and (2) leave a
-- status report. A report from Claude NEVER changes the hub by itself: it lands in portal.outreach_pending_reports as
-- "waiting", and only the owner pressing Apply on Today runs it (through admin_outreach_report from 0096). Reason: email
-- text is untrusted, and one bad reply must not be able to mark a contact do not contact.
-- Also: a connector switch (Off at the start, and the connector refuses every call while it is Off), and a cap of 50 waiting
-- reports. Adds one column, one table, five functions. Every UPDATE has a WHERE clause.

alter table portal.outreach_settings add column connector_on boolean not null default false;

create table portal.outreach_pending_reports (
  id uuid primary key default gen_random_uuid(),
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 30),
  source text not null default 'claude_connector' check (length(source) between 1 and 40),
  status text not null default 'waiting' check (status in ('waiting', 'applied', 'rejected')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references portal.admins (id)
);
create index outreach_pending_waiting_idx on portal.outreach_pending_reports (created_at desc) where status = 'waiting';
alter table portal.outreach_pending_reports enable row level security;

-- Connector switch and how many reports wait. Everyone on staff can read; only the owner sets it.
create function portal.admin_outreach_connector_get(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'connectorOn', (select connector_on from portal.outreach_settings),
    'waiting', (select count(*) from portal.outreach_pending_reports where status = 'waiting'));
end;
$$;

create function portal.admin_outreach_connector_set(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.outreach_settings set connector_on = coalesce((p ->> 'on')::boolean, connector_on), updated_at = portal.p_now(p) where id;
  return portal.admin_outreach_connector_get(p);
end;
$$;

-- What the connector hands to Claude: the leads reserved for a Claude chat whose draft is still open and not yet in Gmail.
create function portal.admin_outreach_reserved(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  s portal.outreach_settings;
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  select * into s from portal.outreach_settings;
  if not s.connector_on then perform portal.err('connector_off'); end if;
  return jsonb_build_object('optOutLine', s.opt_out_line, 'leads', coalesce((
    select jsonb_agg(jsonb_build_object(
             'organizationId', d.organization_id, 'organizationName', o.name, 'contactName', d.details ->> 'contactName',
             'contactEmail', d.details ->> 'to', 'fit', d.details ->> 'fit') order by d.created_at, d.id)
      from portal.staff_drafts d join portal.organizations o on o.id = d.organization_id
     where d.kind = 'outreach' and d.status = 'draft' and d.details ->> 'writtenBy' = 'claude_chat'
       and coalesce((d.details ->> 'inGmail')::boolean, false) = false and o.do_not_contact = false), '[]'::jsonb));
end;
$$;

-- The connector leaves a report. It only ever waits. Owner account, switch On, at most 50 waiting.
create function portal.admin_outreach_pending_add(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  new_id uuid;
begin
  perform portal.require_owner(admin_id);
  if not (select connector_on from portal.outreach_settings) then perform portal.err('connector_off'); end if;
  if (select count(*) from portal.outreach_pending_reports where status = 'waiting') >= 50 then perform portal.err('too_many_rows'); end if;
  insert into portal.outreach_pending_reports (items) values (p -> 'items') returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

-- The waiting reports, each line with the organization name and what its draft is now, so the preview is plain.
create function portal.admin_outreach_pending_list(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('reports', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id, 'createdAt', r.created_at, 'source', r.source,
      'items', (select coalesce(jsonb_agg(
                  it || jsonb_build_object(
                    'organizationName', coalesce(o.name, 'Unknown lead'),
                    'draftStatus', d.status) order by ord), '[]'::jsonb)
                  from jsonb_array_elements(r.items) with ordinality as e(it, ord)
                  left join portal.organizations o on o.id = case when (it ->> 'organizationId') ~* '^[0-9a-f-]{36}$' then (it ->> 'organizationId')::uuid end
                  left join portal.staff_drafts d on d.kind = 'outreach' and d.organization_id = o.id and d.period_key = 'first-touch')
    ) order by r.created_at desc)
      from portal.outreach_pending_reports r where r.status = 'waiting'), '[]'::jsonb));
end;
$$;

-- Apply or reject one waiting report. Owner only. Apply runs the 0096 report; either way the report is closed.
create function portal.admin_outreach_pending_resolve(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  r portal.outreach_pending_reports;
  action text := p ->> 'action';
  result jsonb := jsonb_build_object('applied', 0, 'skipped', '[]'::jsonb);
begin
  perform portal.require_owner(admin_id);
  if action is null or action not in ('apply', 'reject') then perform portal.err('invalid_input'); end if;
  select * into r from portal.outreach_pending_reports where id = (p ->> 'id')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if r.status <> 'waiting' then perform portal.err('conflict'); end if;
  if action = 'apply' then
    result := portal.admin_outreach_report(jsonb_build_object('adminId', admin_id, 'items', r.items, 'now', p ->> 'now'));
  end if;
  update portal.outreach_pending_reports
     set status = case action when 'apply' then 'applied' else 'rejected' end, resolved_at = portal.p_now(p), resolved_by = admin_id
   where id = r.id;
  return result;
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
