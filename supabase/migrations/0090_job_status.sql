-- Failure flag for scheduled jobs (A2). NOT applied yet: waits for the owner's OK.
-- Apply after 0089. One new table (one row per job), one new column on the one-row automation_settings, five functions.
--
-- The Worker's 5-minute schedule runs the team alerts, file expiry, event emails, reminders, automations, the daily
-- brief and (once a day) keep-awake. After each tick it reports which of them worked or threw (job_report). A job that
-- threw is flagged on Today until a staff member presses "Got it"; a job that has not reported for too long is flagged
-- as "not running" and clears on its own when it runs again. The table keeps a short reason code only: never an error
-- message, an address or anything a client wrote.
-- One email a day per failed job goes to the owner's address in config/site.json (the Worker sends it; the database
-- only says which jobs are due one, once per day). The switch is on automation_settings and defaults to On because the
-- email goes to the owner only and never to a client.
-- The nightly backup and the restore drill run in GitHub Actions, not in the Worker, so they are not in this table.

create table portal.job_status (
  job text primary key check (job ~ '^[a-z_]{1,40}$'),
  last_ok_at timestamptz,
  last_failed_at timestamptz,
  failures_in_row integer not null default 0 check (failures_in_row >= 0),
  last_reason text check (last_reason is null or length(last_reason) <= 60),
  acknowledged_at timestamptz,
  emailed_on date,
  updated_at timestamptz not null default now()
);
alter table portal.job_status enable row level security;

alter table portal.automation_settings add column if not exists job_alert_email_on boolean not null default true;

-- How long a job may go without a report before it counts as not running. Keep-awake only runs once a day.
create or replace function portal.job_silent_after(job text) returns interval
language sql
immutable
set search_path = ''
as $$
  select case when job = 'keep_awake' then interval '36 hours' else interval '60 minutes' end;
$$;

-- The Worker's report after a tick. Input: results [{job, ok, reason}], now. Returns the jobs to email about today.
create or replace function portal.job_report(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  today date := (at_time at time zone 'America/New_York')::date;
  r jsonb;
  j text;
  ok boolean;
  why text;
  s portal.job_status;
  mail jsonb := '[]'::jsonb;
  email_on boolean := (select job_alert_email_on from portal.automation_settings);
begin
  for r in select value from jsonb_array_elements(coalesce(p -> 'results', '[]'::jsonb)) loop
    j := r ->> 'job';
    continue when j is null or j !~ '^[a-z_]{1,40}$';
    ok := coalesce((r ->> 'ok')::boolean, false);
    why := nullif(left(regexp_replace(coalesce(r ->> 'reason', ''), '[^a-z0-9_]', '', 'g'), 60), '');
    insert into portal.job_status (job) values (j) on conflict (job) do nothing;
    select * into s from portal.job_status where job = j for update;
    if ok then
      -- a quiet success is written at most every 30 minutes, so the table is not rewritten every tick
      if s.failures_in_row > 0 or s.last_ok_at is null or s.last_ok_at < at_time - interval '30 minutes' then
        update portal.job_status set last_ok_at = at_time, failures_in_row = 0, updated_at = at_time where job = j;
      end if;
    else
      update portal.job_status
         set last_failed_at = at_time, failures_in_row = failures_in_row + 1,
             last_reason = coalesce(why, 'error'), updated_at = at_time
       where job = j;
      if email_on and (s.emailed_on is null or s.emailed_on < today) then
        update portal.job_status set emailed_on = today where job = j;
        mail := mail || jsonb_build_object('job', j, 'reason', coalesce(why, 'error'), 'day', today, 'failuresInRow', s.failures_in_row + 1);
      end if;
    end if;
  end loop;
  return jsonb_build_object('email', mail);
end;
$$;

-- The flags for Today and the switch. Any staff member reads.
-- kind "failed": the last run threw and nobody has pressed "Got it" since. kind "silent": no report for too long.
create or replace function portal.admin_job_flags(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare at_time timestamptz := portal.p_now(p);
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object(
    'emailOn', (select job_alert_email_on from portal.automation_settings),
    'flags', coalesce((
      select jsonb_agg(jsonb_build_object(
          'job', x.job, 'kind', x.kind, 'reason', x.reason, 'failuresInRow', x.failures_in_row,
          'lastFailedAt', x.last_failed_at, 'lastOkAt', x.last_ok_at,
          'running', x.last_ok_at is not null and (x.last_failed_at is null or x.last_ok_at > x.last_failed_at))
        order by x.kind, x.job)
      from (
        select s.*, 'failed'::text as kind, s.last_reason as reason
          from portal.job_status s
         where s.last_failed_at is not null and (s.acknowledged_at is null or s.last_failed_at > s.acknowledged_at)
        union all
        select s.*, 'silent'::text, null::text
          from portal.job_status s
         where s.last_ok_at is not null and s.last_ok_at < at_time - portal.job_silent_after(s.job)
           and not (s.last_failed_at is not null and (s.acknowledged_at is null or s.last_failed_at > s.acknowledged_at))
      ) x), '[]'::jsonb));
end;
$$;

-- "Got it": any staff member clears a failed flag. A job that fails again afterwards is flagged again.
create or replace function portal.admin_job_flag_ack(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare admin_id uuid := (p ->> 'adminId')::uuid;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  update portal.job_status set acknowledged_at = portal.p_now(p), updated_at = portal.p_now(p) where job = p ->> 'job';
  if not found then perform portal.err('not_found'); end if;
  perform portal.log_activity(null, admin_id, 'job_flag_acknowledged', 'job', null, jsonb_build_object('job', p ->> 'job'));
  return portal.admin_job_flags(p);
end;
$$;

-- The switch for the daily email (owner only).
create or replace function portal.admin_set_job_alert_email(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.automation_settings set job_alert_email_on = coalesce((p ->> 'emailOn')::boolean, true), updated_at = portal.p_now(p) where id;
  perform portal.log_activity(null, admin_id, case when (p ->> 'emailOn')::boolean then 'job_alert_email_on' else 'job_alert_email_off' end, 'automation', null);
  return portal.admin_job_flags(p);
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
