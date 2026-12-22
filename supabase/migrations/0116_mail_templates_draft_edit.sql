-- Email templates and saving edits to a draft. NOT applied yet: waits for the owner's OK. Apply after 0115.
-- 1. portal.mail_templates: reusable emails for the Templates tab in Email (Gmail has no templates API, so they live in
--    the hub). Seeded with the owner's "Outreach Templates v3" (email ones). Owner only. RLS on, no policy.
-- 2. portal.admin_update_draft: the owner edits a draft's subject and text in the hub before sending it by hand.
-- Nothing here sends an email. Every UPDATE and DELETE has a WHERE clause. Grants are last, as in every migration.

create table portal.mail_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 120),
  category text not null default 'Other' check (length(trim(category)) between 1 and 60),
  subject text not null default '' check (length(subject) <= 300),
  body text not null check (length(body) between 1 and 8000),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index mail_templates_order_idx on portal.mail_templates (sort_order, name);
alter table portal.mail_templates enable row level security;

create function portal.admin_mail_templates(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  return jsonb_build_object('templates', coalesce((
    select jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'category', t.category, 'subject', t.subject, 'body', t.body)
                     order by t.sort_order, t.name)
      from portal.mail_templates t), '[]'::jsonb));
end;
$$;

-- Add (no templateId) or change (templateId) one template.
create function portal.admin_mail_template_save(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  tid uuid := nullif(p ->> 'templateId', '')::uuid;
  new_id uuid;
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if length(trim(coalesce(p ->> 'name', ''))) = 0 or length(trim(coalesce(p ->> 'body', ''))) = 0 then perform portal.err('invalid_input'); end if;
  if tid is null then
    insert into portal.mail_templates (name, category, subject, body, sort_order)
    values (trim(p ->> 'name'), coalesce(nullif(trim(p ->> 'category'), ''), 'Other'), coalesce(p ->> 'subject', ''), p ->> 'body',
            coalesce((select max(sort_order) + 1 from portal.mail_templates), 0))
    returning id into new_id;
    return jsonb_build_object('id', new_id);
  end if;
  update portal.mail_templates
     set name = trim(p ->> 'name'), category = coalesce(nullif(trim(p ->> 'category'), ''), 'Other'),
         subject = coalesce(p ->> 'subject', ''), body = p ->> 'body', updated_at = portal.p_now(p)
   where id = tid;
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('id', tid);
end;
$$;

create function portal.admin_mail_template_delete(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  delete from portal.mail_templates where id = (p ->> 'templateId')::uuid;
  return jsonb_build_object('ok', true);
end;
$$;

-- Save the owner's edits to an open draft (subject and text only). Nothing is sent.
create function portal.admin_update_draft(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  perform portal.require_owner((p ->> 'adminId')::uuid);
  if length(trim(coalesce(p ->> 'body', ''))) = 0 or length(p ->> 'body') > 8000 or length(coalesce(p ->> 'subject', '')) > 200 then
    perform portal.err('invalid_input');
  end if;
  update portal.staff_drafts set subject = coalesce(p ->> 'subject', ''), body = p ->> 'body'
   where id = (p ->> 'draftId')::uuid and status = 'draft';
  if not found then perform portal.err('not_found'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- The owner's templates (Outreach Templates v3). [BRACKETS] are filled in by hand before sending.
insert into portal.mail_templates (name, category, subject, body, sort_order) values
('First outreach to a new organization', '1 Lead idea', $s$A question about [ORG]'s [PROGRAM / TRAINING]$s$,
$b$Hi [NAME],

I noticed [SPECIFIC THING: a program, a training they offer, a recent post]. [ONE SENTENCE ON WHY THAT MADE YOU WRITE.]

I'm Saige Schill, an instructional designer [in Tampa, only if [ORG] is in the Tampa area]. I build trauma-responsive, accessible eLearning, including for learners who use assistive technology or read below grade level.

I'd like to hear how [ORG] handles [ONE SPECIFIC THING] today. Would you be open to a 30-minute call? You can book a time here: https://cal.com/saige-schill/discovery-call?source=email, or just reply.

If you'd rather not hear from me, just reply and I won't reach out again.

Warmly,
Saige Schill$b$, 10),
('First outreach, short version', '1 Lead idea', $s$Support for [ORG]'s [SPECIFIC COURSES / PROGRAM]$s$,
$b$Hi [NAME],

I noticed [ORG]'s [SPECIFIC COURSE LIBRARY / PROGRAM]. My name is Saige Schill, and I'm an instructional designer and eLearning developer. If you ever need a course added or updated, I can help. To talk it through, grab a time here: https://cal.com/saige-schill/discovery-call?source=email.

If you'd rather not hear from me, just reply and I won't reach out again.

Warmly,
Saige Schill$b$, 20),
('General inbox email (info@, hello@)', '1 Lead idea', $s$Support for [ORG]'s [SPECIFIC TRAINING / PROGRAM]$s$,
$b$Hello [NAME or ORG team],

I noticed that [ORG or PROJECT and what training it offers]. If you ever want to turn any of these trainings into eLearning, so that [WHY IT MATTERS TO THEM], I can help.

My name is Saige Schill. I'm an instructional designer [in Tampa, only if [ORG] is in the Tampa area] who builds trauma-responsive, accessible eLearning for organizations like yours.

If you'd like to talk about how I could support [ORG], you can book a time here: https://cal.com/saige-schill/discovery-call?source=email. If there's someone better to talk to, I'd be grateful for a pointer. If you'd rather not hear from me, just reply and I won't reach out again.

Best,
Saige Schill$b$, 30),
('Follow-up after a soft pitch', '2 Contacted', $s$Following up from [EVENT / SURVEY / POST]$s$,
$b$Hi [NAME],

I [filled out your training survey / met you at EVENT / commented on your post] last week and mentioned [WHAT YOU SAID OR NOTICED]. I wanted to reach out to you directly as well. Is [SPECIFIC TRAINING OR PROJECT THEY'RE PLANNING] something you'd want help with? If so, you can pick a time here: https://cal.com/saige-schill/discovery-call?source=email, or just reply.

If you'd rather not hear from me, just reply and I won't reach out again.

Warmly,
Saige Schill$b$, 40),
('Second touch after LinkedIn', '2 Contacted', $s$One idea for [ORG]'s [PROGRAM / TRAINING]$s$,
$b$Hi [NAME],

I sent you a note on LinkedIn last week and wanted to follow up here, in case email is easier.

One idea: [ONE NEW IDEA OR SAMPLE RELEVANT TO THEM, something you did not say in the LinkedIn message]. I'd also love to hear how your team handles [staff / volunteer / client] training today.

Would a short call in the next couple of weeks work? You can grab a time here: https://cal.com/saige-schill/discovery-call?source=email, or just reply.

If you'd rather not hear from me, just reply and I won't reach out again.

Thanks,
Saige Schill$b$, 50),
('Cold follow-up, new angle', '2 Contacted', $s$One idea for [ORG]'s [PROGRAM / TRAINING]$s$,
$b$Hi [NAME],

I'm following up on [SPECIFIC THING FROM YOUR FIRST EMAIL] with one idea: [ONE NEW IDEA, for example how a choice point or content note could work in that training]. If it helps, I can sketch it out. You can grab a time here: https://cal.com/saige-schill/discovery-call?source=email, or just reply.

If you'd rather not hear from me, just reply and I won't reach out again.

Warmly,
Saige Schill$b$, 60),
('Cold follow-up, something useful (no ask)', '2 Contacted', $s$[TOPIC] resource for [ORG]$s$,
$b$Hi [NAME],

I came across [REAL RESOURCE OR EXAMPLE] and thought of [ORG]'s [PROGRAM / TRAINING]. [ONE SENTENCE ON WHY IT'S RELEVANT.] No reply needed. I just wanted to pass it along.

Saige Schill$b$, 70),
('Reconnecting after a long silence', '2 Contacted', $s$A quick idea for [ORG]'s training$s$,
$b$Hi [NAME],

I reached out [over the summer / a few months ago] and wanted to try once more, this time with something specific.

[ONE SPECIFIC IDEA: e.g., "Many trauma-informed trainings ask learners to engage with hard scenarios before they feel safe. I help organizations add simple choice points and content notes so learners stay engaged without being overwhelmed."]

If that's useful for [ORG], I'd be happy to share an example, or you can find a time to talk here: https://cal.com/saige-schill/discovery-call?source=email. If the timing isn't right, that's fine.

If you'd rather not hear from me, just reply and I won't reach out again.

Warmly,
Saige Schill$b$, 80),
('Recap after a meeting or discovery call', '3 In conversation', $s$Great talking with you, and next steps$s$,
$b$Hi [NAME],

Thank you for meeting with me on [DATE]. Here's what I heard, in your words:

- [GOAL / PROJECT]
- [LEARNERS / AUDIENCE]
- [TIMELINE OR CONSTRAINTS]

As a next step, I'd suggest [a short scoping call / a simple proposal by DATE]. Does that work for you?

Warmly,
Saige Schill$b$, 90),
('Send the intake form', '3 In conversation', $s$Next step: a short project intake form$s$,
$b$Hi [NAME],

Thank you for talking with me on [DATE]. I enjoyed learning about [ORG] and [WHAT THEY SHARED: e.g., your onboarding for new staff].

If you'd like to move forward, the next step is a short project intake form: [INTAKE FORM LINK, prefilled with their name, organization and email].

It takes about 10 minutes, and you can skip anything you're not sure about. The answers tell me about your learners, your content and your timeline, so the proposal fits what you need. If you have existing materials, you can share a link in the form.

Once I have your answers, I'll review them and send you a proposal by [DATE].

If it's easier to talk it through, just reply and we can find a time.

Warmly,
Saige Schill$b$, 100),
('Reminder: intake form not back yet', '3 In conversation', $s$Following up on the intake form$s$,
$b$Hi [NAME],

I wanted to follow up on the intake form I sent on [DATE]: [INTAKE FORM LINK].

No rush. It takes about 10 minutes, and you can skip anything you are not sure about. If it would help, you can pick a time here: https://cal.com/saige-schill/discovery-call?source=email, and we can go through the questions together on a quick call.

Warmly,
Saige Schill$b$, 110),
('Interested, no need right now: thank you', '4 Nurture', $s$Thank you, and staying in touch$s$,
$b$Hi [NAME],

Thank you for taking the time to talk on [DATE]. I enjoyed learning about [ORG] and [WHAT THEY SHARED: e.g., your volunteer onboarding].

I understand the timing isn't right for [PROJECT / NEED] yet. As we discussed, I'll check back in [MONTH / around TIMEFRAME]. If anything changes before then, or a question comes up, please reach out anytime.

Saige Schill$b$, 120),
('Nurture: check back at the agreed time', '4 Nurture', $s$Checking back in about [PROJECT / TOPIC]$s$,
$b$Hi [NAME],

When we talked in [MONTH], you mentioned that [PROJECT / NEED] might become a priority around [TIMEFRAME]. I wanted to check back in, as promised.

Is this back on the table for [ORG]? I'd be glad to [set up a short call to see where things stand / put together a simple outline of options]. If a call is the right next step, you can pick a time here: https://cal.com/saige-schill/discovery-call?source=email.

If the timing still isn't right, just let me know when would be better, and I'll follow up then.

Warmly,
Saige Schill$b$, 130),
('Nurture: something useful in between', '4 Nurture', $s$[TOPIC] resource$s$,
$b$Hi [NAME],

I came across [REAL RESOURCE / EXAMPLE] and thought of our conversation about [TOPIC]. [ONE SENTENCE ON WHY IT'S RELEVANT.] No reply needed. I just wanted to pass it along.

Saige Schill$b$, 140),
('Checking in on a proposal', '5 Proposal sent', $s$Checking in on the proposal$s$,
$b$Hi [NAME],

I wanted to check in on the proposal I sent [on DATE / last week]. Do you have any questions? If the full scope is more than you need right now, I can also offer a smaller first step, such as [A SMALLER OPTION: e.g., a strategy phase or one pilot module]. If it's easier to talk it through, you can pick a time here: https://cal.com/saige-schill/discovery-call?source=email. I'm still interested in working with your team.

Warmly,
Saige Schill$b$, 150),
('Proposal: something useful (about 2 weeks later)', '5 Proposal sent', $s$[TOPIC] resource for [PROJECT]$s$,
$b$Hi [NAME],

I came across [REAL RESOURCE / EXAMPLE] and thought of [ORG]'s [PROJECT]. [ONE SENTENCE ON WHY IT'S RELEVANT.] Happy to talk through the proposal whenever the timing works.

Saige Schill$b$, 160),
('Partner thank-you and referral ask', '6 Partner', $s$Thank you for the introduction$s$,
$b$Hi [NAME],

Thank you again for introducing me to [ORG]. [QUICK UPDATE: e.g., "I'm putting together the RFP response now and will let you know how it goes."] I also enjoyed our talk about partnering. If your clients need eLearning built, I'd be glad to help. And if anyone else comes to mind, I'd appreciate an intro.

To make that easy, here is a two-line blurb you can forward: "Saige Schill is an instructional designer who builds trauma-responsive, accessible eLearning for organizations that serve people who've been through hard things. She designs and builds the whole course herself." [Edit the blurb to fit the audience.]

Saige$b$, 170),
('Close the loop (last touch)', '7 Closing out', $s$Closing the loop$s$,
$b$Hi [NAME],

I've reached out a couple of times about [training support / the proposal], and I don't want to crowd your inbox. I'll take this off my list for now. If it's just a timing issue, reply "later" and I'll check back in [MONTH]. And if [ORG] ever needs help with trauma-responsive or accessible training, I'd be glad to hear from you.

Wishing you and your team well,
Saige Schill$b$, 180);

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
