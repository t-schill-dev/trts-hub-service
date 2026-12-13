-- Staff Projects overview: one row per client project, read in one database call (no query per row).
-- DRAFT until the owner approves; do not apply before then.
-- Adds one read function. No table or row changes, so row-level security is unchanged: the function is
-- granted only to the API's service role (the grants block at the end), and the API route is staff only.
--  - activeOnly (default true): hides closed projects, archived clients and closed clients.
--  - next step and who has the ball use the same rule as the client list (admin_list_clients), so the
--    hub and the client's portal can never disagree.
--  - five fixed milestones, always in this order: contract_signed, intake_received, kickoff_done,
--    first_deliverable_shared, invoice_paid. Each is done or not yet, with the date when known.
-- Private notes are not read here.

create or replace function portal.admin_projects_overview(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  with b as (
    select portal.p_now(p) as now_at,
           coalesce((p ->> 'activeOnly')::boolean, true) as active_only
  ),
  rows as (
    select
      pr.id as project_id, pr.name as project_name, pr.phase,
      o.id as organization_id, o.name as client_name, o.status, o.archived_at,
      nx.title as next_step, nx.waiting_on,
      (select count(*) from portal.steps s where s.project_id = pr.id and s.status = 'open') as open_steps,
      (select count(*) from portal.steps s, b where s.project_id = pr.id and s.status = 'open' and s.due_at < b.now_at) as overdue_steps,
      greatest(
        pr.updated_at, o.updated_at,
        (select max(a.created_at) from portal.activity_log a where a.organization_id = o.id),
        (select max(l.created_at) from portal.sign_in_log l where l.organization_id = o.id)
      ) as last_activity,
      (select max(s.completed_at) from portal.steps s where s.project_id = pr.id and s.link_slot = 'agreement' and s.status = 'done') as agreement_at,
      exists (select 1 from portal.steps s where s.project_id = pr.id and s.link_slot = 'agreement' and s.status = 'done') as agreement_done,
      (select max(s.completed_at) from portal.steps s where s.project_id = pr.id and s.type = 'upload_request' and s.status = 'done') as intake_at,
      exists (select 1 from portal.steps s where s.project_id = pr.id and s.type = 'upload_request' and s.status = 'done') as intake_done,
      (select max(s.completed_at) from portal.steps s where s.project_id = pr.id and s.link_slot = 'kickoff' and s.status = 'done') as kickoff_at,
      exists (select 1 from portal.steps s where s.project_id = pr.id and s.link_slot = 'kickoff' and s.status = 'done') as kickoff_done,
      (select min(d.created_at) from portal.deliverables d where d.project_id = pr.id and d.status in ('in_review', 'approved')) as deliverable_at,
      exists (select 1 from portal.deliverables d where d.project_id = pr.id and d.status in ('in_review', 'approved')) as deliverable_done,
      (select max(i.paid_on) from portal.invoices i where i.project_id = pr.id and i.status = 'paid') as paid_on,
      exists (select 1 from portal.invoices i where i.project_id = pr.id and i.status = 'paid') as paid_done
    from portal.projects pr
    join portal.organizations o on o.id = pr.organization_id
    cross join b
    left join lateral (
      select s.title,
             case when portal.step_state(s) = 'waiting_on_owner' then 'owner' else 'client' end as waiting_on
        from portal.steps s
       where s.project_id = pr.id and s.status = 'open' and not portal.step_locked(s)
       order by (portal.step_state(s) = 'waiting_on_owner'), s.sort_order
       limit 1
    ) nx on true
    where o.lifecycle <> 'lead'
      and (not b.active_only or (pr.phase <> 'closed' and o.archived_at is null and o.status <> 'closed'))
      and exists (select 1 from portal.admins a where a.id = (p ->> 'adminId')::uuid and a.active)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'projectId', project_id, 'organizationId', organization_id, 'clientName', client_name,
      'projectName', project_name, 'phase', phase, 'clientStatus', status,
      'nextStep', next_step, 'waitingOn', waiting_on,
      'openSteps', open_steps, 'overdueSteps', overdue_steps, 'lastActivityAt', last_activity,
      'milestones', jsonb_build_array(
        jsonb_build_object('key', 'contract_signed', 'done', agreement_done, 'doneOn', agreement_at),
        jsonb_build_object('key', 'intake_received', 'done', intake_done, 'doneOn', intake_at),
        jsonb_build_object('key', 'kickoff_done', 'done', kickoff_done, 'doneOn', kickoff_at),
        jsonb_build_object('key', 'first_deliverable_shared', 'done', deliverable_done, 'doneOn', deliverable_at),
        jsonb_build_object('key', 'invoice_paid', 'done', paid_done, 'doneOn', paid_on)))
    order by last_activity desc nulls last, client_name), '[]'::jsonb)
  from rows;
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
end
$$;
