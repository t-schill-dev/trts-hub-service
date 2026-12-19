-- Mail sync (0110): the hub's copy of the Workspace mailbox, read-only. The Worker reads Gmail on a schedule and stores
-- plain text here. Nothing is sent, deleted or changed in Gmail. Attachments are not stored (only a count); they open
-- from Gmail. Mail is private to the owner: the list and read functions check require_owner. The sync functions have no
-- admin argument; like job_report they are only reachable with the service key, from the Worker.
-- Three tables: one row of sync state, threads and messages. Threads are matched to contacts later (organization_id stays
-- empty until the rules layer, step 4 of docs/phases/email-steps-and-rules-2026-12-08.md).

create table portal.mail_sync_state (
  id boolean primary key default true check (id),
  mailbox text,
  -- Gmail's history position: new mail is read from here on. Set when the first full read starts.
  history_id text,
  -- While the first read of the last 30 days is running: where it is (Gmail's page token).
  page_token text,
  backfill_done boolean not null default false,
  last_synced_at timestamptz,
  last_error text check (last_error is null or length(last_error) <= 60),
  updated_at timestamptz not null default now()
);
alter table portal.mail_sync_state enable row level security;
insert into portal.mail_sync_state (id) values (true);

create table portal.mail_threads (
  id text primary key check (length(id) <= 64),
  subject text not null default '',
  snippet text not null default '',
  last_message_at timestamptz not null,
  message_count integer not null default 0,
  has_inbound boolean not null default false,
  has_outbound boolean not null default false,
  last_direction text check (last_direction in ('in', 'out')),
  unread boolean not null default false,
  -- Filled later by the matching rules; empty for now.
  organization_id uuid references portal.organizations (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table portal.mail_threads enable row level security;
create index mail_threads_last_message_at_idx on portal.mail_threads (last_message_at desc);

create table portal.mail_messages (
  id text primary key check (length(id) <= 64),
  thread_id text not null references portal.mail_threads (id) on delete cascade,
  direction text not null check (direction in ('in', 'out')),
  from_name text not null default '',
  from_email text not null default '',
  to_emails text[] not null default '{}',
  cc_emails text[] not null default '{}',
  subject text not null default '',
  snippet text not null default '',
  -- Plain text only, cut at 100,000 characters. Email is untrusted data: it is never run or followed.
  body_text text not null default '' check (length(body_text) <= 100000),
  sent_at timestamptz not null,
  labels text[] not null default '{}',
  attachment_count integer not null default 0,
  created_at timestamptz not null default now()
);
alter table portal.mail_messages enable row level security;
create index mail_messages_thread_idx on portal.mail_messages (thread_id, sent_at);

-- Sync state for the Worker. Returns camelCase.
create function portal.mail_sync_state_get(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'mailbox', mailbox, 'historyId', history_id, 'pageToken', page_token, 'backfillDone', backfill_done,
    'lastSyncedAt', last_synced_at, 'lastError', last_error)
    from portal.mail_sync_state where id;
$$;

-- p: any of mailbox, historyId, pageToken, backfillDone, error (reason code, or '' to clear), reset (true: start the
-- first read again), touched (true: stamp last_synced_at), now. A key that is absent is left alone; pageToken '' clears it.
create function portal.mail_sync_state_set(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
begin
  if coalesce((p ->> 'reset')::boolean, false) then
    update portal.mail_sync_state set page_token = null, backfill_done = false, updated_at = at_time where id;
  end if;
  update portal.mail_sync_state
     set mailbox = case when p ? 'mailbox' then nullif(p ->> 'mailbox', '') else mailbox end,
         history_id = case when p ? 'historyId' then nullif(p ->> 'historyId', '') else history_id end,
         page_token = case when p ? 'pageToken' then nullif(p ->> 'pageToken', '') else page_token end,
         backfill_done = case when p ? 'backfillDone' then (p ->> 'backfillDone')::boolean else backfill_done end,
         last_error = case when p ? 'error' then nullif(left(p ->> 'error', 60), '') else last_error end,
         last_synced_at = case when coalesce((p ->> 'touched')::boolean, false) then at_time else last_synced_at end,
         updated_at = at_time
   where id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Store a batch of messages (idempotent: the same message again only refreshes its labels, so a read or unread change
-- arrives). p: messages [{id, threadId, direction, fromName, fromEmail, to[], cc[], subject, snippet, body, sentAt, labels[],
-- attachments}]. Then each touched thread's counts, subject and unread flag are recalculated from its messages.
create function portal.mail_store_messages(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  m jsonb;
  tid text;
  touched text[] := '{}';
  n integer := 0;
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
    on conflict (id) do update set labels = excluded.labels, snippet = excluded.snippet;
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
  return jsonb_build_object('stored', n);
end;
$$;

-- The owner's mail list. p: adminId, folder (inbox: threads with mail received; sent: threads with mail sent), q
-- (subject, snippet or sender), limit (default 50, at most 100), offset.
create function portal.admin_mail_threads(p jsonb) returns jsonb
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
  if want not in ('inbox', 'sent') then perform portal.err('invalid_input'); end if;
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
                 (select m.from_name from portal.mail_messages m where m.thread_id = t.id order by m.sent_at desc limit 1) as "lastFromName",
                 (select m.from_email from portal.mail_messages m where m.thread_id = t.id order by m.sent_at desc limit 1) as "lastFromEmail"
            from portal.mail_threads t
           where ((want = 'inbox' and t.has_inbound) or (want = 'sent' and t.has_outbound))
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
create function portal.admin_mail_thread(p jsonb) returns jsonb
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
