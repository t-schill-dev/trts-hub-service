-- Weekly client update drafts (A9). NOT applied yet: waits for the owner's OK. Apply after 0093.
-- Plain code, no AI: for every project that is not closed (client organization, active, not archived), on Fridays
-- from 12:00 US Eastern the Worker's 5-minute tick calls weekly_drafts_generate, which writes ONE staff-only draft
-- per project per week into portal.staff_drafts (0093): the steps completed in the last 7 days, the files added in the
-- last 7 days (names, by who), and the next open steps in the next 14 days. A project with nothing done and no new
-- files gets no draft. A project that already has a published "This week" note from the last 3 days gets none.
-- Nothing is sent and nothing a client can see changes: the owner reads the draft on Today, edits the text, and sends it
-- by hand (Messages, or the "This week" note). Once-only per project and week (the Friday's date is the key).
-- Adds two functions. No table or existing row changes. Every UPDATE has a WHERE clause.

create or replace function portal.weekly_draft_text(project uuid, window_start timestamptz, window_end timestamptz) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  pr portal.projects;
  who text;
  done_titles text[];
  done_n integer;
  from_us text[];
  from_you text[];
  from_us_n integer;
  from_you_n integer;
  next_lines text[];
  out text;
begin
  select * into pr from portal.projects where id = project;
  select pe.display_name into who from portal.people pe
   where pe.organization_id = pr.organization_id and pe.active
   order by (pe.id = pr.approver_person_id) desc, pe.created_at limit 1;

  select count(*), coalesce(array_agg(x.title order by x.completed_at), '{}') into done_n, done_titles
    from (select s.title, s.completed_at from portal.steps s
           where s.project_id = project and s.status = 'done' and s.completed_at > window_start and s.completed_at <= window_end
           order by s.completed_at limit 8) x;
  select count(*) into done_n from portal.steps s
   where s.project_id = project and s.status = 'done' and s.completed_at > window_start and s.completed_at <= window_end;

  select count(*), coalesce(array_agg(x.display_name order by x.ready_at), '{}') into from_us_n, from_us
    from (select d.display_name, d.ready_at from portal.documents d
           where d.project_id = project and d.status = 'ready' and d.folder = 'from_owner'
             and d.ready_at > window_start and d.ready_at <= window_end order by d.ready_at limit 6) x;
  select count(*) into from_us_n from portal.documents d
   where d.project_id = project and d.status = 'ready' and d.folder = 'from_owner' and d.ready_at > window_start and d.ready_at <= window_end;
  select count(*), coalesce(array_agg(x.display_name order by x.ready_at), '{}') into from_you_n, from_you
    from (select d.display_name, d.ready_at from portal.documents d
           where d.project_id = project and d.status = 'ready' and d.folder = 'from_client'
             and d.ready_at > window_start and d.ready_at <= window_end order by d.ready_at limit 6) x;
  select count(*) into from_you_n from portal.documents d
   where d.project_id = project and d.status = 'ready' and d.folder = 'from_client' and d.ready_at > window_start and d.ready_at <= window_end;

  select coalesce(array_agg(x.line order by x.due_at nulls last, x.sort_order), '{}') into next_lines
    from (select s.title || case when s.due_at is not null
                                 then ' (' || to_char(s.due_at at time zone 'America/New_York', 'FMMon FMDD') || ')' else '' end as line,
                 s.due_at, s.sort_order
            from portal.steps s
           where s.project_id = project and s.status = 'open'
             and (s.due_at is null or s.due_at <= window_end + interval '14 days')
           order by s.due_at nulls last, s.sort_order limit 4) x;

  if done_n = 0 and from_us_n = 0 and from_you_n = 0 then
    return null;
  end if;

  out := 'Hello ' || portal.first_name_of(who) || E',\n\nHere is where ' || pr.name || E' stands this week.';
  if done_n > 0 then
    out := out || E'\n\nCompleted this week' || (select string_agg(E'\n- ' || t, '') from unnest(done_titles) t)
           || case when done_n > cardinality(done_titles) then E'\n- and ' || (done_n - cardinality(done_titles)) || ' more' else '' end;
  end if;
  if from_us_n > 0 or from_you_n > 0 then
    out := out || E'\n\nFiles this week';
    if from_us_n > 0 then
      out := out || E'\n- From us (' || from_us_n || '): ' || array_to_string(from_us, ', ')
             || case when from_us_n > cardinality(from_us) then ', and more' else '' end;
    end if;
    if from_you_n > 0 then
      out := out || E'\n- From you (' || from_you_n || '): ' || array_to_string(from_you, ', ')
             || case when from_you_n > cardinality(from_you) then ', and more' else '' end;
    end if;
  end if;
  if cardinality(next_lines) > 0 then
    out := out || E'\n\nComing up' || (select string_agg(E'\n- ' || t, '') from unnest(next_lines) t);
  end if;
  out := out || E'\n\nReply here with anything you would like to change or ask.\n\nWarm regards,';
  return jsonb_build_object('body', out, 'stepsDone', done_n, 'filesFromUs', from_us_n, 'filesFromClient', from_you_n,
                            'windowStart', window_start, 'windowEnd', window_end);
end;
$$;

-- The Worker's call. Does nothing except on Fridays from 12:00 US Eastern. Returns how many drafts it wrote.
create or replace function portal.weekly_drafts_generate(p jsonb) returns integer
language plpgsql
set search_path = ''
as $$
declare
  at_time timestamptz := portal.p_now(p);
  local_ts timestamp := at_time at time zone 'America/New_York';
  pr record;
  t jsonb;
  made integer := 0;
  new_id uuid;
begin
  if extract(isodow from local_ts) <> 5 or extract(hour from local_ts) < 12 then return 0; end if;
  for pr in
    select p2.id, p2.name, p2.organization_id, o.name as org_name
      from portal.projects p2
      join portal.organizations o on o.id = p2.organization_id
     where p2.phase <> 'closed' and o.lifecycle = 'client' and o.archived_at is null and o.status = 'active'
       and not exists (select 1 from portal.weekly_updates w where w.project_id = p2.id and w.published_at > at_time - interval '3 days')
       and not exists (select 1 from portal.staff_drafts d
                        where d.kind = 'weekly_update' and d.organization_id = p2.organization_id
                          and d.period_key = p2.id::text || ':' || local_ts::date)
  loop
    t := portal.weekly_draft_text(pr.id, at_time - interval '7 days', at_time);
    continue when t is null;
    insert into portal.staff_drafts (kind, organization_id, project_id, period_key, title, subject, body, details)
    values ('weekly_update', pr.organization_id, pr.id, pr.id::text || ':' || local_ts::date,
            'Weekly update draft for ' || pr.org_name, 'This week on ' || pr.name, t ->> 'body', t - 'body')
    on conflict (kind, organization_id, period_key) do nothing
    returning id into new_id;
    if new_id is not null then
      made := made + 1;
      perform portal.log_activity(pr.organization_id, null, 'weekly_draft_made', 'project', pr.id, jsonb_build_object('draftId', new_id));
    end if;
  end loop;
  return made;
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
