-- Folders and filters (0112). A folder is a Gmail label: made, shown and removed through Gmail, so it also exists in
-- Gmail. This table is only the hub's copy of the user labels (id and name), refreshed on every sync. A filter is a hub
-- rule: if a NEW message's sender or subject contains some text, put it in a folder, star it, mark it read or take it
-- out of the inbox. Rules run on new mail only (never on the first 30-day read) and the change is made in Gmail.
-- Also: mail_store_messages now returns which messages were new, and the list and read functions know folders.

create table portal.mail_labels (
  id text primary key check (length(id) <= 64),
  name text not null check (length(name) between 1 and 200),
  updated_at timestamptz not null default now()
);
alter table portal.mail_labels enable row level security;

create table portal.mail_rules (
  id uuid primary key default gen_random_uuid(),
  name text not null default '' check (length(name) <= 100),
  field text not null check (field in ('from', 'subject')),
  match_value text not null check (length(btrim(match_value)) between 1 and 200),
  label_id text check (label_id is null or length(label_id) <= 64),
  star boolean not null default false,
  mark_read boolean not null default false,
  skip_inbox boolean not null default false,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  check (label_id is not null or star or mark_read or skip_inbox)
);
alter table portal.mail_rules enable row level security;

-- The Worker's copy of Gmail's user labels. p: labels [{id, name}]. Labels no longer in Gmail are dropped, and rules
-- that filed into one lose that folder (a rule with nothing left to do is switched off).
create function portal.mail_labels_store(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  keep text[] := coalesce((select array_agg(x ->> 'id') from jsonb_array_elements(coalesce(p -> 'labels', '[]'::jsonb)) x), '{}');
begin
  insert into portal.mail_labels (id, name)
  select left(x ->> 'id', 64), left(x ->> 'name', 200) from jsonb_array_elements(coalesce(p -> 'labels', '[]'::jsonb)) x
  on conflict (id) do update set name = excluded.name, updated_at = now();
  delete from portal.mail_labels where not (id = any (keep));
  update portal.mail_rules r set label_id = null where label_id is not null and not (label_id = any (keep));
  update portal.mail_rules r set enabled = false where label_id is null and not star and not mark_read and not skip_inbox;
  return jsonb_build_object('ok', true);
end;
$$;

-- Change labels on every message of a thread without an admin (the Worker, for rules). p: threadId, add[], remove[].
create function portal.mail_apply_labels(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  tid text := p ->> 'threadId';
  adds text[] := coalesce((select array_agg(left(x, 64)) from jsonb_array_elements_text(coalesce(p -> 'add', '[]'::jsonb)) x), '{}');
  drops text[] := coalesce((select array_agg(left(x, 64)) from jsonb_array_elements_text(coalesce(p -> 'remove', '[]'::jsonb)) x), '{}');
begin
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

-- The enabled rules, in the order they were made. For the Worker.
create function portal.mail_rules_active(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'field', r.field, 'value', r.match_value, 'labelId', r.label_id,
                                               'star', r.star, 'markRead', r.mark_read, 'skipInbox', r.skip_inbox) order by r.created_at), '[]'::jsonb)
    from portal.mail_rules r where r.enabled;
$$;

-- The owner's folders (Gmail user labels).
create function portal.admin_mail_labels(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  return jsonb_build_object('items', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name) order by lower(l.name)) from portal.mail_labels l), '[]'::jsonb));
end;
$$;

-- Remember a label Gmail just made. p: adminId, id, name.
create function portal.admin_mail_label_add(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  insert into portal.mail_labels (id, name) values (left(p ->> 'id', 64), left(p ->> 'name', 200))
  on conflict (id) do update set name = excluded.name, updated_at = now();
  return jsonb_build_object('id', p ->> 'id', 'name', p ->> 'name');
end;
$$;

-- Forget a label Gmail just deleted. p: adminId, id.
create function portal.admin_mail_label_remove(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.mail_labels where id = p ->> 'id';
  update portal.mail_rules set label_id = null where label_id = p ->> 'id';
  update portal.mail_rules set enabled = false where label_id is null and not star and not mark_read and not skip_inbox;
  update portal.mail_messages set labels = array_remove(labels, p ->> 'id') where (p ->> 'id') = any (labels);
  return jsonb_build_object('ok', true);
end;
$$;

-- The owner's filters.
create function portal.admin_mail_rules(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'field', r.field, 'value', r.match_value, 'labelId', r.label_id,
                                        'star', r.star, 'markRead', r.mark_read, 'skipInbox', r.skip_inbox, 'enabled', r.enabled)
                     order by r.created_at)
      from portal.mail_rules r), '[]'::jsonb));
end;
$$;

-- Make or change a filter. p: adminId, id (to change), name, field, value, labelId, star, markRead, skipInbox, enabled.
create function portal.admin_mail_rule_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  rid uuid := nullif(p ->> 'id', '')::uuid;
  lid text := nullif(p ->> 'labelId', '');
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if p ->> 'field' not in ('from', 'subject') or length(btrim(coalesce(p ->> 'value', ''))) = 0 then perform portal.err('invalid_input'); end if;
  if lid is not null and not exists (select 1 from portal.mail_labels where id = lid) then perform portal.err('invalid_input'); end if;
  if lid is null and not coalesce((p ->> 'star')::boolean, false) and not coalesce((p ->> 'markRead')::boolean, false)
     and not coalesce((p ->> 'skipInbox')::boolean, false) then perform portal.err('invalid_input'); end if;
  if rid is null then
    insert into portal.mail_rules (name, field, match_value, label_id, star, mark_read, skip_inbox, enabled)
    values (left(coalesce(p ->> 'name', ''), 100), p ->> 'field', left(btrim(p ->> 'value'), 200), lid,
            coalesce((p ->> 'star')::boolean, false), coalesce((p ->> 'markRead')::boolean, false),
            coalesce((p ->> 'skipInbox')::boolean, false), coalesce((p ->> 'enabled')::boolean, true))
    returning id into rid;
  else
    update portal.mail_rules set name = left(coalesce(p ->> 'name', ''), 100), field = p ->> 'field', match_value = left(btrim(p ->> 'value'), 200),
           label_id = lid, star = coalesce((p ->> 'star')::boolean, false), mark_read = coalesce((p ->> 'markRead')::boolean, false),
           skip_inbox = coalesce((p ->> 'skipInbox')::boolean, false), enabled = coalesce((p ->> 'enabled')::boolean, true)
     where id = rid;
    if not found then perform portal.err('not_found'); end if;
  end if;
  return jsonb_build_object('id', rid);
end;
$$;

create function portal.admin_mail_rule_delete(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.mail_rules where id = (p ->> 'id')::uuid;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function portal.mail_store_messages(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  m jsonb;
  tid text;
  touched text[] := '{}';
  n integer := 0;
  was_new boolean;
  fresh jsonb := '[]'::jsonb;
begin
  for m in select * from jsonb_array_elements(coalesce(p -> 'messages', '[]'::jsonb)) loop
    tid := m ->> 'threadId';
    insert into portal.mail_threads (id, last_message_at) values (tid, (m ->> 'sentAt')::timestamptz) on conflict (id) do nothing;
    insert into portal.mail_messages (id, thread_id, direction, from_name, from_email, to_emails, cc_emails, subject, snippet,
                                      body_text, sent_at, labels, attachment_count)
    values (m ->> 'id', tid, m ->> 'direction', left(coalesce(m ->> 'fromName', ''), 200), left(coalesce(m ->> 'fromEmail', ''), 320),
            coalesce((select array_agg(left(x, 320)) from jsonb_array_elements_text(coalesce(m -> 'to', '[]'::jsonb)) x), '{}'),
            coalesce((select array_agg(left(x, 320)) from jsonb_array_elements_text(coalesce(m -> 'cc', '[]'::jsonb)) x), '{}'),
            left(coalesce(m ->> 'subject', ''), 500), left(coalesce(m ->> 'snippet', ''), 500),
            left(coalesce(m ->> 'body', ''), 100000), (m ->> 'sentAt')::timestamptz,
            coalesce((select array_agg(left(x, 64)) from jsonb_array_elements_text(coalesce(m -> 'labels', '[]'::jsonb)) x), '{}'),
            coalesce((m ->> 'attachments')::integer, 0))
    on conflict (id) do update set labels = excluded.labels, snippet = excluded.snippet
    returning (xmax = 0) into was_new;
    if was_new then
      fresh := fresh || jsonb_build_array(jsonb_build_object('id', m ->> 'id', 'threadId', tid, 'direction', m ->> 'direction',
        'fromName', coalesce(m ->> 'fromName', ''), 'fromEmail', coalesce(m ->> 'fromEmail', ''), 'subject', coalesce(m ->> 'subject', '')));
    end if;
    if not (tid = any (touched)) then touched := touched || tid; end if;
    n := n + 1;
  end loop;
  update portal.mail_threads t
     set subject = coalesce((select s.subject from portal.mail_messages s where s.thread_id = t.id order by s.sent_at limit 1), ''),
         snippet = coalesce((select s.snippet from portal.mail_messages s where s.thread_id = t.id order by s.sent_at desc limit 1), ''),
         last_message_at = coalesce((select max(s.sent_at) from portal.mail_messages s where s.thread_id = t.id), t.last_message_at),
         message_count = (select count(*) from portal.mail_messages s where s.thread_id = t.id),
         has_inbound = exists (select 1 from portal.mail_messages s where s.thread_id = t.id and s.direction = 'in'),
         has_outbound = exists (select 1 from portal.mail_messages s where s.thread_id = t.id and s.direction = 'out'),
         last_direction = (select s.direction from portal.mail_messages s where s.thread_id = t.id order by s.sent_at desc limit 1),
         unread = exists (select 1 from portal.mail_messages s where s.thread_id = t.id and s.direction = 'in' and 'UNREAD' = any (s.labels)),
         updated_at = now()
   where t.id = any (touched);
  return jsonb_build_object('stored', n, 'fresh', fresh);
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
  if want not in ('inbox', 'sent', 'starred', 'trash') and want !~ '^label:[A-Za-z0-9_-]{1,64}$' then perform portal.err('invalid_input'); end if;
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
                         or (want = 'starred' and exists (select 1 from portal.mail_messages m where m.thread_id = t.id and 'STARRED' = any (m.labels)))
                         or (want like 'label:%' and exists (select 1 from portal.mail_messages m where m.thread_id = t.id and substr(want, 7) = any (m.labels)))))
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
    'labels', coalesce((select jsonb_agg(distinct l) from portal.mail_messages m, unnest(m.labels) l
                         where m.thread_id = t.id and l in (select id from portal.mail_labels)), '[]'::jsonb),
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
