-- The owner can mark a deliverable approved by hand (the client said yes by phone or email). The client's own approval does the
-- same thing by itself. An open round is closed without a decision record, because no client person made one.
create or replace function portal.admin_approve_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.status = 'approved' then return portal.deliverables_of(d.project_id); end if;
  -- the design document or a module needs something to approve: at least one posted round
  if not exists (select 1 from portal.deliverable_rounds where deliverable_id = d.id) then perform portal.err('invalid_input'); end if;
  update portal.deliverable_rounds set frozen_at = portal.p_now(p) where deliverable_id = d.id and frozen_at is null;
  update portal.deliverables set status = 'approved', approved_at = portal.p_now(p), updated_at = portal.p_now(p) where id = d.id;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_approved_by_owner', 'deliverable', d.id,
    jsonb_build_object('title', d.title));
  return portal.deliverables_of(d.project_id);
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
