-- Intake answers (0084). The Tally intake form posts a signed webhook; the API checks the signature,
-- cleans the text and calls portal.crm_intake_answers, which matches the respondent by email and saves:
--   * the submission itself (portal.intake_submissions: staff only; one row per Tally event id, so a
--     redelivered event is stored once),
--   * a private note on the organization, "What their project is about", with the answers in plain text,
--   * a short timeline entry ("Intake form answered") with no answers in it.
-- Answers are untrusted text: the API strips markup and control characters and limits sizes before this
-- point; the checks here are the last line. RLS is on with no policies, so a client's own queries can
-- never read a submission or a private note (the API's service role is the only reader).

create table portal.intake_submissions (
  id uuid primary key default gen_random_uuid(),
  -- Tally's event id: the replay key.
  event_id text not null unique check (length(event_id) between 1 and 200),
  organization_id uuid not null references portal.organizations (id),
  contact_id uuid references portal.crm_contacts (id),
  form_id text check (form_id is null or length(form_id) <= 200),
  -- [{ "label": text, "value": text }], cleaned by the API
  answers jsonb not null check (jsonb_typeof(answers) = 'array' and jsonb_array_length(answers) <= 80 and length(answers::text) <= 60000),
  created_at timestamptz not null default now()
);
create index intake_submissions_org_idx on portal.intake_submissions (organization_id, created_at desc);
alter table portal.intake_submissions enable row level security;

-- Events that matched nobody (or were seen before) are remembered by id only, so a retry is cheap and
-- nothing about the respondent is kept.
create table portal.intake_events_seen (
  event_id text primary key check (length(event_id) between 1 and 200),
  matched boolean not null,
  created_at timestamptz not null default now()
);
alter table portal.intake_events_seen enable row level security;

create function portal.crm_intake_answers(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_event text := p ->> 'eventId';
  v_email text := lower(trim(coalesce(p ->> 'email', '')));
  org_id uuid;
  contact_id uuid;
  v_note text := nullif(left(trim(coalesce(p ->> 'note', '')), 9500), '');
begin
  if v_event is null or length(v_event) = 0 or v_email = '' or jsonb_typeof(p -> 'answers') is distinct from 'array' then
    raise exception 'portal:invalid_input';
  end if;
  if exists (select 1 from portal.intake_events_seen where event_id = v_event) then
    return jsonb_build_object('stored', false, 'replay', true);
  end if;

  select c.organization_id, c.id into org_id, contact_id from portal.crm_contacts c
   where c.email = v_email order by c.created_at limit 1;
  if org_id is null then
    select x.organization_id into org_id from portal.people x where x.email = v_email limit 1;
  end if;

  insert into portal.intake_events_seen (event_id, matched) values (v_event, org_id is not null);
  if org_id is null then
    return jsonb_build_object('stored', false, 'matched', false);
  end if;

  insert into portal.intake_submissions (event_id, organization_id, contact_id, form_id, answers)
  values (v_event, org_id, contact_id, left(p ->> 'formId', 200), p -> 'answers');
  if v_note is not null then
    insert into portal.private_notes (organization_id, body)
    values (org_id, 'What their project is about' || E'\n\n' || v_note);
  end if;
  insert into portal.crm_timeline (organization_id, kind, title)
  values (org_id, 'note', 'Intake form answered');
  perform portal.log_activity(org_id, null, 'intake_answered', 'organization', org_id);
  return jsonb_build_object('stored', true, 'matched', true, 'organizationId', org_id);
end;
$$;

-- The saved submissions of one organization, newest first, for staff.
create function portal.admin_intake_answers(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('submissions', coalesce((
    select jsonb_agg(jsonb_build_object('id', s.id, 'createdAt', s.created_at, 'answers', s.answers)
                     order by s.created_at desc)
      from portal.intake_submissions s where s.organization_id = (p ->> 'organizationId')::uuid), '[]'::jsonb));
end;
$$;

-- Same grants block as every earlier migration: only the API's service role may use these.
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
