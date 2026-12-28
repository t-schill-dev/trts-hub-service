-- The client portal no longer shows the two info steps "Welcome to your project space" and "Your proposal": clients
-- find the proposal in Files, and the steps carried nothing to do. "Review the course material" is the owner's own
-- step from now on, so clients no longer see it (staff steps are never shown in the portal).
--  1. Onboarding templates (the built-in default and any copies): the two info items go, the review item is the owner's.
--  2. Projects already under way: the two info steps are removed (only when nobody commented on them), and an open
--     "Review the course material" step becomes the owner's. A review the client already finished stays as it is.

delete from portal.step_template_items i
 using portal.step_templates t
 where i.template_id = t.id and t.stage = 'onboarding'
   and i.type = 'info' and i.title in ('Welcome to your project space', 'Your proposal');

update portal.step_template_items i
   set for_whom = 'owner'
  from portal.step_templates t
 where i.template_id = t.id and t.stage = 'onboarding'
   and i.title = 'Review the course material' and i.for_whom <> 'owner';

do $$
declare
  s record;
begin
  for s in
    select st.id from portal.steps st
     where st.type = 'info' and st.title in ('Welcome to your project space', 'Your proposal')
       and not exists (select 1 from portal.step_comments c where c.step_id = st.id)
  loop
    perform portal.admin_remove_step(jsonb_build_object('stepId', s.id, 'force', true));
  end loop;
end
$$;

update portal.steps
   set for_whom = 'owner'
 where title = 'Review the course material' and status = 'open' and for_whom <> 'owner';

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
