-- Lead check for incoming mail (0113). When mail arrives from someone who is not a contact yet, the Worker scores it with
-- plain rules (src/lib/leadScreen.ts) and stores one row per sender here. A likely lead waits in "pending" for the owner
-- on the Leads page of Email. The owner adds it as a lead (a normal lead, same as every other way in), says it is not
-- a lead, or blocks the sender. Clearly automatic senders are stored as "not_lead" at once and can be reopened.
-- Nothing is added to the CRM and nothing is sent without the owner pressing a button.

create table portal.mail_senders (
  email text primary key check (length(email) <= 320),
  name text not null default '' check (length(name) <= 200),
  status text not null default 'pending' check (status in ('pending', 'lead', 'not_lead', 'blocked')),
  auto boolean not null default false,
  score integer not null default 0,
  reasons text[] not null default '{}',
  thread_id text references portal.mail_threads (id) on delete set null,
  subject text not null default '' check (length(subject) <= 500),
  snippet text not null default '' check (length(snippet) <= 500),
  first_seen_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid,
  organization_id uuid references portal.organizations (id) on delete set null
);
alter table portal.mail_senders enable row level security;
create index mail_senders_status_idx on portal.mail_senders (status, score desc);

-- The Worker, for new incoming mail. p: mailbox, senders [{email, name, score, reasons[], auto, threadId, subject, snippet}].
-- A sender who is already a contact (or the mailbox itself) is skipped; one already decided is left as decided.
create function portal.mail_senders_screen(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  s jsonb;
  em text;
  tid text;
  n integer := 0;
begin
  for s in select * from jsonb_array_elements(coalesce(p -> 'senders', '[]'::jsonb)) loop
    em := lower(btrim(coalesce(s ->> 'email', '')));
    if em = '' or em = lower(coalesce(p ->> 'mailbox', '')) then continue; end if;
    if exists (select 1 from portal.crm_contacts c where lower(c.email) = em)
       or exists (select 1 from portal.people x where lower(x.email) = em) then continue; end if;
    tid := nullif(s ->> 'threadId', '');
    if tid is not null and not exists (select 1 from portal.mail_threads where id = tid) then tid := null; end if;
    insert into portal.mail_senders (email, name, status, auto, score, reasons, thread_id, subject, snippet)
    values (em, left(coalesce(s ->> 'name', ''), 200),
            case when coalesce((s ->> 'auto')::boolean, false) then 'not_lead' else 'pending' end,
            coalesce((s ->> 'auto')::boolean, false), coalesce((s ->> 'score')::integer, 0),
            coalesce((select array_agg(left(x, 200)) from jsonb_array_elements_text(coalesce(s -> 'reasons', '[]'::jsonb)) x), '{}'),
            tid, left(coalesce(s ->> 'subject', ''), 500), left(coalesce(s ->> 'snippet', ''), 500))
    on conflict (email) do update
      set thread_id = coalesce(excluded.thread_id, portal.mail_senders.thread_id), subject = excluded.subject, snippet = excluded.snippet
      where portal.mail_senders.status = 'pending';
    n := n + 1;
  end loop;
  return jsonb_build_object('screened', n);
end;
$$;

-- The Leads page. p: adminId, state ('pending' = waiting for you, 'decided' = everything else), limit (default 50, at most 100).
create function portal.admin_mail_leads(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  want text := coalesce(nullif(p ->> 'state', ''), 'pending');
  lim integer := least(greatest(coalesce((p ->> 'limit')::integer, 50), 1), 100);
begin
  perform portal.require_owner(me);
  if want not in ('pending', 'decided') then perform portal.err('invalid_input'); end if;
  return jsonb_build_object(
    'pending', (select count(*) from portal.mail_senders where status = 'pending'),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'email', x.email, 'name', x.name, 'status', x.status, 'auto', x.auto, 'score', x.score, 'reasons', to_jsonb(x.reasons),
               'threadId', x.thread_id, 'subject', x.subject, 'snippet', x.snippet, 'firstSeenAt', x.first_seen_at,
               'decidedAt', x.decided_at, 'organizationId', x.organization_id)
             order by case when want = 'pending' then x.score end desc nulls last, x.first_seen_at desc)
        from (
          select * from portal.mail_senders s
           where (want = 'pending' and s.status = 'pending') or (want = 'decided' and s.status <> 'pending')
           order by case when want = 'pending' then s.score end desc nulls last, coalesce(s.decided_at, s.first_seen_at) desc
           limit lim
        ) x
    ), '[]'::jsonb)
  );
end;
$$;

-- The owner's decision. p: adminId, email, action (add | not_lead | block | reopen); for add also organizationName, contactName, need.
-- Add makes a normal lead (crm_create_lead: from email, inbound) and links the sender's conversations to it.
create function portal.admin_mail_lead_decide(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  me uuid := (p ->> 'adminId')::uuid;
  em text := lower(btrim(coalesce(p ->> 'email', '')));
  act text := p ->> 'action';
  s portal.mail_senders;
  r jsonb;
  org uuid;
  nm text;
begin
  perform portal.require_owner(me);
  select * into s from portal.mail_senders where email = em;
  if not found then perform portal.err('not_found'); end if;
  if act not in ('add', 'not_lead', 'block', 'reopen') then perform portal.err('invalid_input'); end if;
  if act = 'add' then
    if s.status = 'lead' then perform portal.err('invalid_input'); end if;
    nm := left(btrim(coalesce(nullif(p ->> 'contactName', ''), nullif(s.name, ''), split_part(em, '@', 1))), 200);
    r := portal.crm_create_lead(jsonb_build_object(
      'adminId', me,
      'organizationName', left(btrim(coalesce(nullif(p ->> 'organizationName', ''), nullif(s.name, ''), split_part(em, '@', 2))), 200),
      'contactName', nm, 'email', em, 'source', 'email', 'origin', 'inbound',
      'need', left(coalesce(nullif(p ->> 'need', ''), s.subject), 2000)));
    org := (r ->> 'organizationId')::uuid;
    update portal.mail_senders set status = 'lead', decided_at = now(), decided_by = me, organization_id = org where email = em;
    update portal.mail_threads t set organization_id = org
     where exists (select 1 from portal.mail_messages m where m.thread_id = t.id and lower(m.from_email) = em);
    return jsonb_build_object('status', 'lead', 'organizationId', org);
  end if;
  update portal.mail_senders
     set status = case act when 'not_lead' then 'not_lead' when 'block' then 'blocked' else 'pending' end,
         decided_at = case act when 'reopen' then null else now() end,
         decided_by = case act when 'reopen' then null else me end,
         auto = case when act = 'reopen' then false else auto end
   where email = em;
  return jsonb_build_object('status', case act when 'not_lead' then 'not_lead' when 'block' then 'blocked' else 'pending' end);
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
