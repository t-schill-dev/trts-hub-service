-- Invoice payment suggestions. The hub compares unpaid invoices with money that arrived in Books and
-- SUGGESTS a match. It never marks an invoice paid on its own: the owner presses Confirm.
--  - One row per invoice and bank transaction pair. A pair the owner dismissed is kept, so it is never suggested again.
--  - Only an invoice that is "sent" can have an open suggestion. Confirming marks it paid on the day the money arrived.
--  - Stored: the Books transaction id, its date, the amount, the payee and the bank description (what Books already shows the owner).
--  - Staff only. A client never sees a suggestion (invoice_json is left as it was).

create table portal.invoice_payment_suggestions (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references portal.invoices (id) on delete cascade,
  books_txn_id text not null check (length(books_txn_id) between 1 and 80),
  txn_date date not null,
  amount_cents bigint not null check (amount_cents > 0),
  payee text check (payee is null or length(payee) <= 200),
  description text check (description is null or length(description) <= 300),
  strength text not null check (strength in ('strong', 'possible')),
  reasons text[] not null default '{}',
  status text not null default 'open' check (status in ('open', 'dismissed', 'confirmed')),
  decided_by_admin uuid references portal.admins (id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint invoice_payment_suggestions_pair unique (invoice_id, books_txn_id),
  constraint invoice_payment_suggestions_decided check ((status = 'open') = (decided_at is null))
);
create index invoice_payment_suggestions_open_idx on portal.invoice_payment_suggestions (invoice_id) where status = 'open';
alter table portal.invoice_payment_suggestions enable row level security;

-- The scheduled job: unpaid (sent) invoices, plus the bank transactions it must not offer again.
create function portal.job_open_invoices(p jsonb) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'invoices', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'organizationName', o.name, 'projectName', pr.name, 'label', i.label,
               'amountCents', i.amount_cents, 'currency', i.currency, 'sentOn', i.sent_on,
               'ruledOut', coalesce((select jsonb_agg(s.books_txn_id) from portal.invoice_payment_suggestions s
                                      where s.invoice_id = i.id and s.status = 'dismissed'), '[]'::jsonb),
               'hasOpen', exists (select 1 from portal.invoice_payment_suggestions s where s.invoice_id = i.id and s.status = 'open'))
             order by i.sent_on, i.id)
        from portal.invoices i
        join portal.organizations o on o.id = i.organization_id
        join portal.projects pr on pr.id = i.project_id
       where i.status = 'sent'), '[]'::jsonb),
    'usedTxnIds', coalesce((select jsonb_agg(distinct s.books_txn_id) from portal.invoice_payment_suggestions s where s.status = 'confirmed'), '[]'::jsonb));
$$;

-- The scheduled job: replace each listed invoice's open suggestion with the new one (or none). Decided rows stay.
create function portal.job_save_payment_suggestions(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  s jsonb;
  saved int := 0;
begin
  delete from portal.invoice_payment_suggestions
   where status = 'open'
     and invoice_id in (select (x)::uuid from jsonb_array_elements_text(coalesce(p -> 'invoiceIds', '[]'::jsonb)) x);
  for s in select * from jsonb_array_elements(coalesce(p -> 'suggestions', '[]'::jsonb)) loop
    insert into portal.invoice_payment_suggestions (invoice_id, books_txn_id, txn_date, amount_cents, payee, description, strength, reasons)
    select inv.id, s ->> 'txnId', (s ->> 'txnDate')::date, (s ->> 'amountCents')::bigint,
           left(s ->> 'payee', 200), left(s ->> 'description', 300), s ->> 'strength',
           coalesce(array(select jsonb_array_elements_text(s -> 'reasons')), '{}')
      from portal.invoices inv
     where inv.id = (s ->> 'invoiceId')::uuid and inv.status = 'sent'
    on conflict (invoice_id, books_txn_id) do nothing;
    saved := saved + 1;
  end loop;
  return jsonb_build_object('saved', saved);
end;
$$;

-- Staff list: every open suggestion with its invoice, strongest first.
create function portal.admin_list_payment_suggestions(p jsonb) returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  if not portal.is_active_admin((p ->> 'adminId')::uuid) then perform portal.err('forbidden'); end if;
  return jsonb_build_object('suggestions', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', s.id, 'invoiceId', s.invoice_id, 'txnDate', s.txn_date, 'amountCents', s.amount_cents,
             'payee', s.payee, 'description', s.description, 'strength', s.strength, 'reasons', to_jsonb(s.reasons))
           order by (s.strength = 'strong') desc, s.txn_date, s.id)
      from portal.invoice_payment_suggestions s
      join portal.invoices i on i.id = s.invoice_id and i.status = 'sent'
     where s.status = 'open'), '[]'::jsonb));
end;
$$;

-- Owner: confirm (invoice becomes paid on the day the money arrived) or dismiss (never suggested again).
create function portal.admin_decide_payment_suggestion(p jsonb) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  admin_id uuid := (p ->> 'adminId')::uuid;
  s portal.invoice_payment_suggestions;
  inv portal.invoices;
  decision text := p ->> 'decision';
  today date := (portal.p_now(p) at time zone 'America/New_York')::date;
begin
  if not portal.is_active_admin(admin_id) then perform portal.err('forbidden'); end if;
  if decision not in ('confirm', 'dismiss') then perform portal.err('invalid_input'); end if;
  select * into s from portal.invoice_payment_suggestions where id = (p ->> 'suggestionId')::uuid for update;
  if not found then perform portal.err('not_found'); end if;
  if s.status <> 'open' then perform portal.err('wrong_phase'); end if;
  select * into inv from portal.invoices where id = s.invoice_id for update;
  if inv.status <> 'sent' then perform portal.err('wrong_phase'); end if;
  if decision = 'dismiss' then
    update portal.invoice_payment_suggestions set status = 'dismissed', decided_by_admin = admin_id, decided_at = portal.p_now(p) where id = s.id;
  else
    update portal.invoice_payment_suggestions set status = 'confirmed', decided_by_admin = admin_id, decided_at = portal.p_now(p) where id = s.id;
    -- Any other open suggestion for this invoice is now moot.
    delete from portal.invoice_payment_suggestions where invoice_id = inv.id and status = 'open';
    update portal.invoices
       set status = 'paid', paid_on = least(greatest(s.txn_date, inv.sent_on), today), updated_at = portal.p_now(p)
     where id = inv.id returning * into inv;
    perform portal.log_activity(inv.organization_id, admin_id, 'invoice_status', 'invoice', inv.id,
      jsonb_build_object('label', inv.label, 'status', inv.status));
  end if;
  return portal.invoice_json(inv, today);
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
