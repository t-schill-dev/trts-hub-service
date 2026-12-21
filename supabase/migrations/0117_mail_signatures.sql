-- Email signatures. Applies to uat first, with the owner's OK (21 Dec 2026). Apply after 0116.
-- portal.mail_signatures: the owner's three signatures (Friendly, General, Trauma). Each has an HTML version (shown in
-- the mail) and a plain-text version. Gmail adds no signature to mail sent through its API, so the hub adds the chosen
-- one when the owner presses Send. Owner only. RLS on, no policy. Nothing here sends an email.
-- The typed "Saige Schill" ending is removed from the seeded templates: the signature now carries the name.

create table portal.mail_signatures (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{0,29}$'),
  name text not null check (length(trim(name)) between 1 and 60),
  html text not null check (length(html) between 1 and 8000),
  plain text not null check (length(plain) between 1 and 2000),
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);
alter table portal.mail_signatures enable row level security;

create function portal.admin_mail_signatures(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  return jsonb_build_object('signatures', coalesce((
    select jsonb_agg(jsonb_build_object('key', s.key, 'name', s.name, 'html', s.html, 'plain', s.plain) order by s.sort_order)
      from portal.mail_signatures s), '[]'::jsonb));
end;
$$;

insert into portal.mail_signatures (key, name, sort_order, html, plain) values
('general', 'General', 0,
 $h$<div style="font-family:Arial,Helvetica,sans-serif;color:#2b3a42;font-size:14px;line-height:1.45"><div style="font-size:16px;font-weight:bold;color:#2b3a42">Saige Schill</div><div style="font-size:13px;color:#5b6b6b;margin-top:4px">Instructional Designer &amp; eLearning Developer</div><div style="font-size:11px;letter-spacing:2px;font-weight:bold;margin-top:10px;padding-bottom:6px;border-bottom:2px solid #a67c52;width:420px;max-width:100%"><span style="color:#6f9a94;font-size:10px">&#9670;</span>&nbsp;&nbsp; TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC</div><div style="font-size:13px;margin-top:8px">(813) 444-7206<span style="color:#8a9a9a">&nbsp;&middot;&nbsp;</span>saigeschill.com<span style="color:#8a9a9a">&nbsp;&middot;&nbsp;</span>Tampa, FL</div><div style="font-size:13px;margin-top:8px"><a href="https://cal.com/saige-schill/discovery-call?source=email" style="color:#7a5c2e;font-weight:bold;text-decoration:underline">Let&#39;s have a quick call</a></div></div>$h$,
 E'Saige Schill\nInstructional Designer & eLearning Developer\n\n◆ TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC\n(813) 444-7206 · saigeschill.com · Tampa, FL\nLet''s have a quick call: https://cal.com/saige-schill/discovery-call?source=email'),
('friendly', 'Friendly', 1,
 $h$<div style="font-family:Arial,Helvetica,sans-serif;color:#2b3a42;font-size:14px;line-height:1.45"><div style="font-size:16px;font-weight:bold;color:#2b3a42">Saige</div><div style="font-size:11px;letter-spacing:2px;font-weight:bold;margin-top:10px;padding-bottom:6px;border-bottom:2px solid #a67c52;width:420px;max-width:100%"><span style="color:#6f9a94;font-size:10px">&#9670;</span>&nbsp;&nbsp; TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC</div><div style="font-size:13px;margin-top:8px">(813) 444-7206<span style="color:#8a9a9a">&nbsp;&middot;&nbsp;</span>Tampa, FL</div></div>$h$,
 E'Saige\n\n◆ TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC\n(813) 444-7206 · Tampa, FL'),
('trauma', 'Trauma', 2,
 $h$<div style="font-family:Arial,Helvetica,sans-serif;color:#2b3a42;font-size:14px;line-height:1.45"><div style="font-size:16px;font-weight:bold;color:#2b3a42">Saige Schill</div><div style="font-size:13px;color:#5b6b6b;margin-top:4px">Instructional Designer &amp; eLearning Developer</div><div style="font-size:11px;letter-spacing:2px;font-weight:bold;margin-top:10px;padding-bottom:6px;border-bottom:2px solid #a67c52;width:420px;max-width:100%"><span style="color:#6f9a94;font-size:10px">&#9670;</span>&nbsp;&nbsp; TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC</div><div style="font-size:13px;margin-top:8px">(813) 444-7206<span style="color:#8a9a9a">&nbsp;&middot;&nbsp;</span>traumaresponsive-trainingsolutions.com<span style="color:#8a9a9a">&nbsp;&middot;&nbsp;</span>Tampa, FL</div><div style="font-size:13px;margin-top:8px"><a href="https://cal.com/saige-schill/discovery-call?source=email" style="color:#7a5c2e;font-weight:bold;text-decoration:underline">Let&#39;s have a quick call</a></div></div>$h$,
 E'Saige Schill\nInstructional Designer & eLearning Developer\n\n◆ TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC\n(813) 444-7206 · traumaresponsive-trainingsolutions.com · Tampa, FL\nLet''s have a quick call: https://cal.com/saige-schill/discovery-call?source=email');

-- The seeded templates ended with a typed name: the signature carries it now. Only bodies that end that way change.
update portal.mail_templates set body = regexp_replace(body, E'\\s*Saige Schill\\s*$', '') where body ~ E'Saige Schill\\s*$';

-- Grants (same block as every migration)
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
