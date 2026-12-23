-- Change one email signature from Settings. Owner only. Needs 0117 first. Applies to uat first, with the owner's OK.
-- Only the name and the two texts change; the key stays, so the three signatures (general, friendly, trauma) keep their place.

create function portal.admin_mail_signature_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if length(trim(coalesce(p ->> 'name', ''))) not between 1 and 60
     or length(coalesce(p ->> 'html', '')) not between 1 and 8000
     or length(coalesce(p ->> 'plain', '')) not between 1 and 2000 then
    perform portal.err('invalid_input');
  end if;
  update portal.mail_signatures
     set name = trim(p ->> 'name'), html = p ->> 'html', plain = p ->> 'plain', updated_at = portal.p_now(p)
   where key = p ->> 'key';
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('key', p ->> 'key');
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
