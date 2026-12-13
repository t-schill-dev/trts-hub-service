-- Visit counts per tracked link (plan: "visit counts per tracked link"). NOT applied yet: waits for the owner's OK.
-- Apply after 0091. Adds two columns to portal.crm_links (a count and the last visit time), one function that adds
-- a visit, and a replacement of crm_funnel that returns both with each link. A visit stores a number and a time
-- only: no address, no visitor, no browser. Unknown link names change nothing. Existing links start at 0.
-- Every UPDATE has a WHERE clause. Grants are last, as in every migration.

alter table portal.crm_links add column if not exists visit_count integer not null default 0 check (visit_count >= 0);
alter table portal.crm_links add column if not exists last_visit_at timestamptz;

create or replace function portal.crm_record_link_visit(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare hit integer;
begin
  update portal.crm_links
     set visit_count = visit_count + 1, last_visit_at = portal.p_now(p)
   where slug = lower(trim(coalesce(p ->> 'slug', '')));
  get diagnostics hit = row_count;
  return jsonb_build_object('counted', hit > 0);
end;
$$;

create or replace function portal.crm_funnel(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with f as (
    select nullif(p ->> 'year', '')::int as yr, nullif(p ->> 'month', '')::int as mo
  )
  select jsonb_build_object(
    'sources', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.total desc, s.source)
      from (
        select coalesce(o.source, 'No source') as source,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'lead')::int as lead,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'opportunity')::int as opportunity,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'client')::int as client,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'closed')::int as closed,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
        group by coalesce(o.source, 'No source')
      ) s
    ), '[]'::jsonb),
    'origins', coalesce((
      select jsonb_agg(row_to_json(s)::jsonb order by s.origin)
      from (
        select coalesce(o.origin, 'unknown') as origin,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'lead')::int as lead,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'opportunity')::int as opportunity,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'client')::int as client,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'closed')::int as closed,
          count(*) filter (where portal.crm_stage_category(d.stage) = 'later')::int as later,
          count(*)::int as total,
          coalesce(sum(d.value_estimate) filter (where d.stage = 'won'), 0)::float8 as "clientValue"
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
        group by coalesce(o.origin, 'unknown')
      ) s
    ), '[]'::jsonb),
    -- Every source, who reached out first and stage with its count and proposal value, so the screen
    -- can slice by source and stage without asking again.
    'cells', coalesce((
      select jsonb_agg(row_to_json(c)::jsonb)
      from (
        select coalesce(o.source, 'No source') as source, coalesce(o.origin, 'unknown') as origin, d.stage,
          count(*)::int as count, coalesce(sum(d.value_estimate), 0)::float8 as value
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
          and (f.mo is null or extract(month from d.created_at at time zone 'America/New_York') = f.mo)
        group by 1, 2, 3
      ) c
    ), '[]'::jsonb),
    -- New contacts per month of the chosen year (the month filter is ignored here, it is the chart's x axis).
    'monthly', coalesce((
      select jsonb_agg(row_to_json(m)::jsonb)
      from (
        select extract(month from d.created_at at time zone 'America/New_York')::int as month,
          coalesce(o.source, 'No source') as source, d.stage, count(*)::int as count
        from portal.crm_deals d
        join portal.organizations o on o.id = d.organization_id, f
        where (f.yr is null or extract(year from d.created_at at time zone 'America/New_York') = f.yr)
        group by 1, 2, 3
      ) m
    ), '[]'::jsonb),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'slug', l.slug, 'label', l.label, 'createdAt', l.created_at,
        'visits', l.visit_count, 'lastVisitAt', l.last_visit_at,
        'leads', (
          select count(*) from portal.organizations o, f
          where o.source = l.label
            and (f.yr is null or extract(year from o.created_at at time zone 'America/New_York') = f.yr)
            and (f.mo is null or extract(month from o.created_at at time zone 'America/New_York') = f.mo)
        )::int)
        order by l.created_at desc)
      from portal.crm_links l
    ), '[]'::jsonb)
  );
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
