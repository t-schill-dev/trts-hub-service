import type { Deps } from '../app';
import type { Bindings } from '../env';
import { JOB_IDLE } from './jobHealth';

// Suggests which Books deposit paid which sent invoice. It only writes suggestions: the owner confirms
// each one on the invoice list, and only then does the invoice become paid.
//   Rules: same amount to the cent, money in, arrived on or after the day the invoice was sent and within
//   MAX_DAYS of it. "strong" when the payer text also contains a word of the client's or project's name.
//   An invoice gets its single best deposit. A deposit that fits several invoices is marked as such.

export const MAX_DAYS = 90;
const MIN_WORD = 4;
const STOP = new Set(['inc', 'llc', 'ltd', 'the', 'and', 'for', 'corp', 'company', 'center', 'services', 'course', 'module', 'project']);

export interface OpenInvoice {
  id: string;
  organizationName: string;
  projectName: string;
  label: string;
  amountCents: number;
  currency: string;
  sentOn: string;
  ruledOut: string[];
  hasOpen: boolean;
}
export interface BooksTxn {
  id: string;
  txnDate: string;
  amountCents: number;
  payee: string;
  description: string;
}
export interface Suggestion {
  invoiceId: string;
  txnId: string;
  txnDate: string;
  amountCents: number;
  payee: string;
  description: string;
  strength: 'strong' | 'possible';
  reasons: string[];
}

const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const words = (s: string) => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length >= MIN_WORD && !STOP.has(w));

/** "11500.00" or "-12.5" in dollars to whole cents; null when it is not a plain number. */
export function dollarsToCents(v: unknown): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0);
  return m[1] ? -cents : cents;
}

/** Pure matching: no clock, no network. */
export function matchInvoices(invoices: OpenInvoice[], txns: BooksTxn[], usedTxnIds: string[] = []): Suggestion[] {
  const used = new Set(usedTxnIds);
  const fits = (inv: OpenInvoice, t: BooksTxn) =>
    t.amountCents === inv.amountCents && !used.has(t.id) && !inv.ruledOut.includes(t.id) && days(inv.sentOn, t.txnDate) >= 0 && days(inv.sentOn, t.txnDate) <= MAX_DAYS;
  const claims = new Map<string, number>();
  for (const t of txns) claims.set(t.id, invoices.filter((i) => fits(i, t)).length);
  const out: Suggestion[] = [];
  for (const inv of invoices) {
    const nameWords = new Set([...words(inv.organizationName), ...words(inv.projectName)]);
    const ranked = txns
      .filter((t) => fits(inv, t))
      .map((t) => {
        const text = words(`${t.payee} ${t.description}`);
        const hit = text.find((w) => nameWords.has(w));
        const reasons = ['Same amount'];
        if (hit) reasons.push(`Payer text mentions "${hit}"`);
        const shared = (claims.get(t.id) ?? 0) > 1;
        if (shared) reasons.push('Also fits another unpaid invoice');
        return { t, reasons, strong: !!hit && !shared };
      })
      .sort((a, b) => Number(b.strong) - Number(a.strong) || a.t.txnDate.localeCompare(b.t.txnDate));
    const best = ranked[0];
    if (!best) continue;
    out.push({
      invoiceId: inv.id,
      txnId: best.t.id,
      txnDate: best.t.txnDate,
      amountCents: best.t.amountCents,
      payee: best.t.payee,
      description: best.t.description,
      strength: best.strong ? 'strong' : 'possible',
      reasons: best.reasons,
    });
  }
  return out;
}

export type BooksGet = (pathAndQuery: string) => Promise<Response>;

/** The same two settings the Books tab uses. null when Books is not set up here. */
export function booksGetFromEnv(env: Bindings, feedFetch?: typeof fetch): BooksGet | null {
  const token = (env.LEDGERLINE_API_TOKEN ?? '').trim();
  if (!token) return null;
  const base = (env.LEDGERLINE_API_URL ?? '').trim().replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (env.LEDGERLINE) {
    const binding = env.LEDGERLINE;
    const path = base ? new URL(base).pathname.replace(/\/+$/, '') : '/api/v1';
    return (q) => binding.fetch(new Request(`https://books.internal${path}${q}`, { headers }));
  }
  try {
    if (new URL(base).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const doFetch = feedFetch ?? fetch;
  return (q) => doFetch(`${base}${q}`, { headers, signal: AbortSignal.timeout(8000) });
}

/** Money in only, and not the rows the owner has not approved yet. */
export function toBooksTxns(body: unknown): BooksTxn[] {
  const rows = (body as { transactions?: Record<string, unknown>[] } | null)?.transactions;
  if (!Array.isArray(rows)) return [];
  const out: BooksTxn[] = [];
  for (const r of rows) {
    const cents = dollarsToCents(r['amount']);
    const date = String(r['txn_date'] ?? '').slice(0, 10);
    if (cents === null || cents <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || r['status'] === 'pending' || typeof r['id'] !== 'string') continue;
    out.push({ id: r['id'], txnDate: date, amountCents: cents, payee: String(r['payee_name'] ?? ''), description: String(r['description_raw'] ?? '') });
  }
  return out;
}

export interface MatchRun {
  checked: number;
  suggested: number;
}

/**
 * Look at every sent invoice and the deposits since the oldest one was sent. Up to the 100 newest deposits
 * (the Books API's limit). Only USD/CAD invoices exist and Books stores one currency, so amounts are compared as they are.
 */
export async function runPaymentMatch(deps: Deps, books: BooksGet | null): Promise<MatchRun | typeof JOB_IDLE> {
  if (!books) return JOB_IDLE;
  const open = await deps.db.rpc<{ invoices: OpenInvoice[]; usedTxnIds: string[] }>('job_open_invoices', { now: deps.now().toISOString() });
  if (open.invoices.length === 0) return JOB_IDLE;
  const from = open.invoices.map((i) => i.sentOn).sort()[0]!;
  const res = await books(`/transactions?from=${from}&limit=100`);
  if (!res.ok) throw new Error(`books answered ${res.status}`);
  const txns = toBooksTxns(await res.json());
  const found = matchInvoices(open.invoices, txns, open.usedTxnIds);
  await deps.db.rpc('job_save_payment_suggestions', {
    invoiceIds: open.invoices.map((i) => i.id),
    suggestions: found,
    now: deps.now().toISOString(),
  });
  return { checked: open.invoices.length, suggested: found.length };
}
