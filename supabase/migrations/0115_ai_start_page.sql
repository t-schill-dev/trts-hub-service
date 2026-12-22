-- AI start page (Claude through the Anthropic Messages API). Applied on uat 2026-12-19 with the owner's OK. Apply after 0114.
-- One table, three functions. portal.ai_drafts holds both the result and the call log: every call that reaches Claude
-- leaves one row with the model, input and output tokens and an estimated cost in US dollars, and the text Claude wrote
-- ("Summary by Claude"), saved as a DRAFT for the owner to read. The text that was SENT to Claude is NOT stored, only
-- what came back. Nothing here sends an email, changes a stage or touches a contact: the table has RLS on with no policy
-- and no client function reads it. Owner only. Every UPDATE has a WHERE clause. Grants are last, as in every migration.

create table portal.ai_drafts (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references portal.admins (id),
  organization_id uuid references portal.organizations (id),
  label text not null default 'Summary by Claude' check (length(label) between 1 and 60),
  title text not null check (length(trim(title)) between 1 and 200),
  body text not null check (length(body) between 1 and 20000),
  model text not null check (model in ('claude-sonnet-5-5', 'claude-opus-5-5')),
  input_tokens integer not null check (input_tokens >= 0),
  output_tokens integer not null check (output_tokens >= 0),
  est_cost_usd numeric(10, 6) not null check (est_cost_usd >= 0),
  status text not null default 'draft' check (status in ('draft', 'discarded')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index ai_drafts_created_idx on portal.ai_drafts (created_at desc);
alter table portal.ai_drafts enable row level security;

-- Recent drafts (not discarded) and this month's calls and cost, for the start page.
create function portal.admin_ai_overview(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  month_start timestamptz := date_trunc('month', portal.p_now(p));
begin
  perform portal.require_owner(admin_id);
  return jsonb_build_object(
    'monthCalls', (select count(*) from portal.ai_drafts where created_at >= month_start),
    'monthCostUsd', (select coalesce(sum(est_cost_usd), 0) from portal.ai_drafts where created_at >= month_start),
    'drafts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', d.id, 'label', d.label, 'title', d.title, 'body', d.body, 'model', d.model,
        'inputTokens', d.input_tokens, 'outputTokens', d.output_tokens, 'estCostUsd', d.est_cost_usd,
        'organizationId', d.organization_id, 'organizationName', o.name, 'createdAt', d.created_at) order by d.created_at desc)
        from (select * from portal.ai_drafts where status = 'draft' order by created_at desc limit 30) d
        left join portal.organizations o on o.id = d.organization_id), '[]'::jsonb));
end;
$$;

-- Save one result and its log line in one go (the API calls this after Claude answers).
create function portal.admin_ai_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  new_id uuid;
  org uuid := nullif(p ->> 'organizationId', '')::uuid;
begin
  perform portal.require_owner(admin_id);
  if org is not null and not exists (select 1 from portal.organizations where id = org) then perform portal.err('not_found'); end if;
  insert into portal.ai_drafts (admin_id, organization_id, title, body, model, input_tokens, output_tokens, est_cost_usd, created_at)
  values (admin_id, org, p ->> 'title', p ->> 'body', p ->> 'model', (p ->> 'inputTokens')::integer,
          (p ->> 'outputTokens')::integer, (p ->> 'estCostUsd')::numeric, portal.p_now(p))
  returning id into new_id;
  return jsonb_build_object('id', new_id);
end;
$$;

-- Discard a draft. The row stays, so the cost log stays complete.
create function portal.admin_ai_discard(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
begin
  perform portal.require_owner(admin_id);
  update portal.ai_drafts set status = 'discarded', resolved_at = portal.p_now(p)
   where id = (p ->> 'id')::uuid and status = 'draft';
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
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
