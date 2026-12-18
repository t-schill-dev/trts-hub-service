-- A deliverable round can be a file or a link for any review and approve deliverable, not only the final delivery.
create or replace function portal.admin_post_round(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  pr portal.projects;
  doc_id uuid := nullif(p ->> 'documentId', '')::uuid;
  link text := nullif(btrim(coalesce(p ->> 'linkUrl', '')), '');
  doc portal.documents;
  n integer;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  select * into pr from portal.projects where id = d.project_id;
  if pr.phase <> 'project' then perform portal.err('wrong_phase'); end if;
  if d.status = 'approved' then perform portal.err('already_approved'); end if;
  if d.status = 'in_review' then perform portal.err('not_your_turn'); end if;
  if exists (select 1 from portal.deliverables x where x.project_id = d.project_id and x.sort_order < d.sort_order and x.status <> 'approved') then
    perform portal.err('deliverable_locked');
  end if;
  if num_nonnulls(doc_id, link) <> 1 then perform portal.err('invalid_input'); end if;
  if link is not null then
    if link !~ '^https://' or length(link) > 500 then perform portal.err('invalid_input'); end if;
  else
    select * into doc from portal.documents
     where id = doc_id and organization_id = d.organization_id and folder = 'from_owner' and status = 'ready' and expired_at is null;
    if not found then perform portal.err('not_found'); end if;
  end if;
  n := coalesce((select max(r.round_no) from portal.deliverable_rounds r where r.deliverable_id = d.id), 0) + 1;
  insert into portal.deliverable_rounds (organization_id, deliverable_id, round_no, document_id, link_url, note, due_on, extra_round, posted_by_admin, posted_at)
  values (d.organization_id, d.id, n, doc_id, link, coalesce(btrim(p ->> 'note'), ''),
          portal.add_business_days((portal.p_now(p) at time zone 'America/New_York')::date, d.review_days),
          n > pr.included_rounds, admin_id, portal.p_now(p));
  update portal.deliverables set status = 'in_review', updated_at = portal.p_now(p) where id = d.id;
  perform portal.log_activity(d.organization_id, admin_id, 'round_posted', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'round', n, 'extra', n > pr.included_rounds, 'link', link is not null));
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
