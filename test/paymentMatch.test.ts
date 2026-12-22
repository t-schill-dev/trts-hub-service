import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import { dollarsToCents, matchInvoices, runPaymentMatch, toBooksTxns, type OpenInvoice } from '../src/lib/paymentMatch';

const inv = (o: Partial<OpenInvoice> = {}): OpenInvoice => ({
  id: 'i1', organizationName: 'Spaulding for Children', projectName: 'Module 1', label: 'Module 1', amountCents: 1150000, currency: 'USD', sentOn: '2026-11-16', ruledOut: [], hasOpen: false, ...o,
});
const txn = (o = {}) => ({ id: 't1', txnDate: '2026-12-03', amountCents: 1150000, payee: 'SPAULDING FOR CHILDREN', description: 'ACH credit', ...o });

describe('matching rules', () => {
  it('reads dollars as cents', () => {
    expect(dollarsToCents('11500.00')).toBe(1150000);
    expect(dollarsToCents('-12.5')).toBe(-1250);
    expect(dollarsToCents('abc')).toBeNull();
  });
  it('same amount from a named payer is strong', () => {
    const [s] = matchInvoices([inv()], [txn()]);
    expect(s).toMatchObject({ invoiceId: 'i1', txnId: 't1', strength: 'strong' });
  });
  it('same amount from an unknown payer is only possible', () => {
    expect(matchInvoices([inv()], [txn({ payee: 'ACH DEPOSIT' })])[0]!.strength).toBe('possible');
  });
  it('ignores a different amount, money out, a deposit before it was sent, one too late, and a ruled-out or used deposit', () => {
    const t = [txn({ amountCents: 1150001 }), txn({ id: 't2', txnDate: '2026-11-15' }), txn({ id: 't3', txnDate: '2027-03-01' }), txn({ id: 't4' })];
    expect(matchInvoices([inv({ ruledOut: ['t4'] })], t)).toEqual([]);
    expect(matchInvoices([inv()], [txn()], ['t1'])).toEqual([]);
  });
  it('a deposit that fits two invoices is never strong', () => {
    const out = matchInvoices([inv(), inv({ id: 'i2' })], [txn()]);
    expect(out.map((s) => s.strength)).toEqual(['possible', 'possible']);
    expect(out[0]!.reasons).toContain('Also fits another unpaid invoice');
  });
  it('keeps money in, approved rows only', () => {
    const rows = toBooksTxns({ transactions: [{ id: 'a', txn_date: '2026-12-03', amount: '10.00', status: 'pending' }, { id: 'b', txn_date: '2026-12-03', amount: '-10.00' }, { id: 'c', txn_date: '2026-12-03', amount: '10.00', payee_name: 'X' }] });
    expect(rows.map((r) => r.id)).toEqual(['c']);
  });
});

const owner = 'owner@trts.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let invoiceId: string;
const post = (path: string, data: unknown = {}) => ctx.call(path, { method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner')`, [OWNER_ID, owner]);
  ctx = setup({ db: new PgDb(pg), env: { LEDGERLINE_API_URL: 'https://books.example.test/api/v1', LEDGERLINE_API_TOKEN: 'llb_x' } });
  ctx.directory.admins.push({ id: OWNER_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ('Spaulding for Children', 3) returning id`)).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, 'Module 1') returning id`, [org])).rows[0]!.id;
  invoiceId = (await pg.query<{ id: string }>(
    `insert into portal.invoices (organization_id, project_id, label, amount_cents, status, sent_on, link, created_by_admin)
     values ($1, $2, 'Module 1', 1150000, 'sent', '2026-11-01', 'https://pay.example/1', $3) returning id`, [org, project, OWNER_ID])).rows[0]!.id;
  ctx.deps.feedFetch = (async () =>
    new Response(JSON.stringify({ transactions: [{ id: 'bank-1', txn_date: '2026-11-10', amount: '11500.00', payee_name: 'Spaulding For Children', description_raw: 'ACH CREDIT' }] }))) as typeof fetch;
});

describe('payment suggestions, end to end', () => {
  it('suggests, the owner confirms, and the invoice is paid on the deposit date', async () => {
    const run = await post('/api/admin/invoices/check-payments');
    expect(run.status).toBe(200);
    expect(await run.json()).toEqual({ checked: 1, suggested: 1 });
    const list = (await (await ctx.call('/api/admin/payment-suggestions', { headers: admin })).json()) as any;
    expect(list.suggestions).toHaveLength(1);
    expect(list.suggestions[0]).toMatchObject({ invoiceId, strength: 'strong', amountCents: 1150000, txnDate: '2026-11-10' });
    const done = await post(`/api/admin/payment-suggestions/${list.suggestions[0].id}`, { decision: 'confirm' });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ status: 'paid', paidOn: '2026-11-10' });
    expect(((await (await ctx.call('/api/admin/payment-suggestions', { headers: admin })).json()) as any).suggestions).toEqual([]);
    // The deposit is used up: a new check finds no other invoice to give it to.
    expect((await post('/api/admin/invoices/check-payments')).status).toBe(409);
  });

  it('a dismissed match is not offered again, and a repeat check does not duplicate', async () => {
    await post('/api/admin/invoices/check-payments');
    await post('/api/admin/invoices/check-payments');
    const list = (await (await ctx.call('/api/admin/payment-suggestions', { headers: admin })).json()) as any;
    expect(list.suggestions).toHaveLength(1);
    expect((await post(`/api/admin/payment-suggestions/${list.suggestions[0].id}`, { decision: 'dismiss' })).status).toBe(200);
    await post('/api/admin/invoices/check-payments');
    expect(((await (await ctx.call('/api/admin/payment-suggestions', { headers: admin })).json()) as any).suggestions).toEqual([]);
    expect((await pg.query<{ status: string }>(`select status from portal.invoices where id = $1`, [invoiceId])).rows[0]!.status).toBe('sent');
  });

  it('writes nothing without Books and never marks anything paid by itself', async () => {
    expect(await runPaymentMatch(ctx.deps, null)).not.toHaveProperty('checked');
    await post('/api/admin/invoices/check-payments');
    expect((await pg.query<{ status: string }>(`select status from portal.invoices where id = $1`, [invoiceId])).rows[0]!.status).toBe('sent');
  });

  it('the assistant can confirm a match but not dismiss one, and cannot run the check', async () => {
    const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
    await pg.query(`insert into portal.admins (id, email, role) values ($1, 'assistant@trts.example', 'assistant')`, [ASSISTANT_ID]);
    ctx.directory.admins.push({ id: ASSISTANT_ID, authUserId: 'user-assistant@trts.example', email: 'assistant@trts.example', role: 'assistant' });
    ctx.auth.verifiedFactors.set('user-assistant@trts.example', 'f2');
    const asst = { Cookie: 'trts_session=tok:user-assistant@trts.example:aal2', 'Content-Type': 'application/json' };
    await post('/api/admin/invoices/check-payments');
    const list = (await (await ctx.call('/api/admin/payment-suggestions', { headers: asst })).json()) as any;
    expect(list.suggestions).toHaveLength(1);
    const id = list.suggestions[0].id;
    const call = (decision: string) => ctx.call(`/api/admin/payment-suggestions/${id}`, { method: 'POST', headers: asst, body: JSON.stringify({ decision }) });
    expect((await call('dismiss')).status).toBe(403);
    expect((await ctx.call('/api/admin/invoices/check-payments', { method: 'POST', headers: asst, body: '{}' })).status).toBe(403);
    const ok = await call('confirm');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'paid' });
    const by = (await pg.query<{ decided_by_admin: string }>(`select decided_by_admin from portal.invoice_payment_suggestions where status = 'confirmed'`)).rows[0]!;
    expect(by.decided_by_admin).toBe(ASSISTANT_ID);
  });

  it('needs the owner and a sign-in', async () => {
    expect((await ctx.call('/api/admin/payment-suggestions')).status).toBe(401);
    const r = await ctx.call('/api/admin/invoices/check-payments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
  });
});
