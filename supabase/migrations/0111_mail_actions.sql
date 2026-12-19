-- Mail actions (star, mark read or unread, move to Trash and back) and the Starred and Trash lists.
-- Gmail stays the master: the API changes the thread in Gmail first, then this stores the same labels here, so the list
-- answers at once. No new table. A thread is "in Trash" when every message in it carries the TRASH label.
-- Replaces the two read functions from 0110 (same names, same arguments, more fields).

-- Apply a label change to every message of one thread. p: adminId, threadId, add[], remove[] (labels such as STARRED,
-- UNREAD, TRASH, INBOX). Then the thread's unread flag is recalculated.
create function portal.mail_set_thread_labels(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  tid text := p ->> 'threadId';
  adds text[] := coalesce((select array_agg(left(x, 64)) from jsonb_array_elements_text(coalesce(p -> 'add', '[]'::jsonb)) x), '{}');
  drops text[] := coalesce((select array_agg(left(x, 64)) from jsonb_array_elements_text(coalesce(p -> 'remove', '[]'::jsonb)) x), '{}');
begin
  perform portal.require_owner(me);
  if not exists (select 1 from portal.mail_threads where id = tid) then perform portal.err('not_found'); end if;
  update portal.mail_messages m
     set labels = (select coalesce(array_agg(distinct l), '{}') from unnest(m.labels || adds) l where not (l = any (drops)))
   where m.thread_id = tid;
  update portal.mail_threads t
     set unread = exists (select 1 from portal.mail_messages s where s.thread_id = t.id and s.direction = 'in' and 'UNREAD' = any (s.labels)),
         updated_at = now()
   where t.id = tid;
  return jsonb_build_object('ok', true);
end;
$$;

-- The owner's mail list. p: adminId, folder (inbox, sent, starred or trash), q, limit (default 50, at most 100), offset.
create or replace function portal.admin_mail_threads(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  want text := coalesce(nullif(p ->> 'folder', ''), 'inbox');
  needle text := lower(btrim(coalesce(p ->> 'q', '')));
  lim integer := least(greatest(coalesce((p ->> 'limit')::integer, 50), 1), 100);
  off integer := greatest(coalesce((p ->> 'offset')::integer, 0), 0);
  state portal.mail_sync_state;
begin
  perform portal.require_owner(me);
  if want not in ('inbox', 'sent', 'starred', 'trash') then perform portal.err('invalid_input'); end if;
  select * into state from portal.mail_sync_state where id;
  return jsonb_build_object(
    'mailbox', state.mailbox,
    'lastSyncedAt', state.last_synced_at,
    'lastError', state.last_error,
    'backfillDone', state.backfill_done,
    'items', coalesce((
      select jsonb_agg(row_to_json(x)::jsonb order by x."lastAt" desc)
        from (
          select t.id, t.subject, t.snippet, t.last_message_at as "lastAt", t.message_count as "messageCount", t.unread,
                 t.last_direction as "lastDirection",
                 exists (select 1 from portal.mail_messages m where m.thread_id = t.id and 'STARRED' = any (m.labels)) as starred,
                 (select m.from_name from portal.mail_messages m where m.thread_id = t.id order by m.sent_at desc limit 1) as "lastFromName",
                 (select m.from_email from portal.mail_messages m where m.thread_id = t.id order by m.sent_at desc limit 1) as "lastFromEmail"
            from portal.mail_threads t
           where (
                   (want = 'trash' and not exists (select 1 from portal.mail_messages m where m.thread_id = t.id and not ('TRASH' = any (m.labels))))
                or (want <> 'trash' and exists (select 1 from portal.mail_messages m where m.thread_id = t.id and not ('TRASH' = any (m.labels)))
                    and ((want = 'inbox' and t.has_inbound) or (want = 'sent' and t.has_outbound)
                         or (want = 'starred' and exists (select 1 from portal.mail_messages m where m.thread_id = t.id and 'STARRED' = any (m.labels)))))
                 )
             and (needle = '' or lower(t.subject) like '%' || needle || '%' or lower(t.snippet) like '%' || needle || '%'
                  or exists (select 1 from portal.mail_messages m where m.thread_id = t.id
                              and (lower(m.from_email) like '%' || needle || '%' or lower(m.from_name) like '%' || needle || '%')))
           order by t.last_message_at desc
           limit lim offset off
        ) x
    ), '[]'::jsonb)
  );
end;
$$;

-- One conversation with all its messages, oldest first. p: adminId, threadId.
create or replace function portal.admin_mail_thread(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  t portal.mail_threads;
begin
  perform portal.require_owner(me);
  select * into t from portal.mail_threads where id = p ->> 'threadId';
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object(
    'id', t.id, 'subject', t.subject, 'unread', t.unread,
    'starred', exists (select 1 from portal.mail_messages m where m.thread_id = t.id and 'STARRED' = any (m.labels)),
    'trashed', not exists (select 1 from portal.mail_messages m where m.thread_id = t.id and not ('TRASH' = any (m.labels))),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', m.id, 'direction', m.direction, 'fromName', m.from_name, 'fromEmail', m.from_email,
               'to', to_jsonb(m.to_emails), 'cc', to_jsonb(m.cc_emails), 'subject', m.subject, 'body', m.body_text,
               'sentAt', m.sent_at, 'attachments', m.attachment_count) order by m.sent_at)
        from portal.mail_messages m where m.thread_id = t.id
    ), '[]'::jsonb)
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
