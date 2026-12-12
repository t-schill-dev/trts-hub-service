-- Overdue client steps (A10). NOT applied yet: waits for the owner's OK.
-- Apply after 0090. Data only: two starter rules for the trigger that 0086 already added ("step_overdue", which follows
-- the follow-up timing row "step_nudge", once per step, only for steps waiting on the client). No table or function
-- changes. BOTH RULES START OFF, so nothing is sent or notified until the owner switches one on.
--
--  1. "Tell me when a client step has passed its date"   notify_owner: a bell and an email to the owner only.
--  2. "Gentle nudge about a waiting step"                 send_email using the starter email from 0086. The only rule
--     that can reach a client. Calm words (no "overdue", "missing" or "late"), one email per step, weekdays 9:00 to 17:00
--     Eastern, never to a contact marked do not contact or without a follow-up number for "step_nudge".
-- Each insert is skipped when a rule with the same name already exists, so running it twice changes nothing.

insert into portal.automation_rules (name, enabled, trigger, wait_days, timing_key, action, created_at)
select 'Tell me when a client step has passed its date', false, 'step_overdue',
       coalesce((select t.days from portal.follow_up_timing t where t.key = 'step_nudge'), 2), 'step_nudge', 'notify_owner', now()
 where not exists (select 1 from portal.automation_rules r where r.name = 'Tell me when a client step has passed its date');

insert into portal.automation_rules (name, enabled, trigger, wait_days, timing_key, action, template_id, created_at)
select 'Gentle nudge about a waiting step', false, 'step_overdue',
       coalesce((select t.days from portal.follow_up_timing t where t.key = 'step_nudge'), 2), 'step_nudge', 'send_email', t.id, now() + interval '1 millisecond'
  from portal.automation_templates t
 where t.name = 'Gentle nudge about a waiting step' and t.archived_at is null
   and not exists (select 1 from portal.automation_rules r where r.name = 'Gentle nudge about a waiting step');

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
