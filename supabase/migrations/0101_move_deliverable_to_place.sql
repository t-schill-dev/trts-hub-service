-- Drag and drop for deliverables: move to a place in the list (toIndex, counted from 0) as well as one place up or
-- down. The design document stays first and an approved deliverable stays where it is, so a deliverable can only land
-- among the ones that are not approved yet.
create or replace function portal.admin_move_deliverable(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  d portal.deliverables;
  dir text := p ->> 'direction';
  ids uuid[];
  cur integer;
  target integer;
  lowest integer;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if dir is null and (p ->> 'toIndex') is null then perform portal.err('invalid_input'); end if;
  if dir is not null and dir not in ('up', 'down') then perform portal.err('invalid_input'); end if;
  select * into d from portal.deliverables where id = (p ->> 'deliverableId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if d.kind = 'design_document' or d.status = 'approved' then perform portal.err('invalid_input'); end if;
  select array_agg(id order by sort_order) into ids from portal.deliverables where project_id = d.project_id;
  cur := array_position(ids, d.id) - 1;
  target := case when dir = 'up' then cur - 1 when dir = 'down' then cur + 1 else (p ->> 'toIndex')::integer end;
  -- the first place a deliverable may take is right after the design document and every approved one
  select count(*) into lowest from portal.deliverables where project_id = d.project_id and (kind = 'design_document' or status = 'approved');
  if target < lowest or target > array_length(ids, 1) - 1 then perform portal.err('invalid_input'); end if;
  if target = cur then return portal.deliverables_of(d.project_id); end if;
  ids := array_remove(ids, d.id);
  ids := ids[1:target] || d.id || ids[target + 1:array_length(ids, 1)];
  -- the order key is deferred, so the new numbers can be written in one go
  update portal.deliverables x set sort_order = o.n, updated_at = portal.p_now(p)
    from (select id, row_number() over () as n from unnest(ids) as id) o
   where x.id = o.id;
  perform portal.log_activity(d.organization_id, admin_id, 'deliverable_moved', 'deliverable', d.id,
    jsonb_build_object('title', d.title, 'direction', coalesce(dir, 'to')));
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
