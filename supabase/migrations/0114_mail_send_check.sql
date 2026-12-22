-- Sending mail from the hub (0114). Read-only check run before every send: which recipients are marked do not contact
-- (organizations.do_not_contact, 0059; matched by the contact's or person's email address), and how many messages the
-- mailbox sent in the last 24 hours (for the daily cap). Owner only. Changes nothing.

-- p: adminId, emails[] (all To and Cc addresses).
create function portal.admin_mail_send_check(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  addrs text[] := coalesce((select array_agg(distinct lower(btrim(x))) from jsonb_array_elements_text(coalesce(p -> 'emails', '[]'::jsonb)) x), '{}');
begin
  perform portal.require_owner(me);
  return jsonb_build_object(
    'blocked', coalesce((
      select jsonb_agg(distinct a)
        from unnest(addrs) a
       where exists (select 1 from portal.crm_contacts c join portal.organizations o on o.id = c.organization_id
                      where lower(c.email) = a and o.do_not_contact)
          or exists (select 1 from portal.people x join portal.organizations o on o.id = x.organization_id
                      where lower(x.email) = a and o.do_not_contact)
    ), '[]'::jsonb),
    'sentLast24h', (select count(*) from portal.mail_messages m where m.direction = 'out' and m.sent_at > now() - interval '24 hours')
  );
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
