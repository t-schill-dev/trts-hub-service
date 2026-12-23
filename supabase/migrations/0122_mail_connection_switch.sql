-- Mail connection switch (owner). One flag on the single mail_sync_state row: when paused, the hub does not read from or write to
-- the mailbox (sync, send, labels, actions all refuse), and the Email page shows Not connected. Turning it back on resumes where it
-- left off. Nothing is deleted from the hub or from Gmail. The credentials themselves (Cloudflare binding or QA sign-in secrets)
-- are not touched; this only switches the hub's use of them off and on.

alter table portal.mail_sync_state add column paused boolean not null default false;

create or replace function portal.mail_sync_state_get(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'mailbox', mailbox, 'historyId', history_id, 'pageToken', page_token, 'backfillDone', backfill_done,
    'lastSyncedAt', last_synced_at, 'lastError', last_error, 'paused', paused)
    from portal.mail_sync_state where id;
$$;

-- p: adminId, paused (boolean). Owner only.
create function portal.admin_mail_connection_set(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  want boolean := (p ->> 'paused')::boolean;
begin
  perform portal.require_owner(me);
  if want is null then perform portal.err('invalid_input'); end if;
  update portal.mail_sync_state set paused = want, last_error = case when want then last_error else null end, updated_at = portal.p_now(p) where id;
  return jsonb_build_object('ok', true, 'paused', want);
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
