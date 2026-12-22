import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';
import { booksGetFromEnv, runPaymentMatch } from '../lib/paymentMatch';
import { JOB_IDLE } from '../lib/jobHealth';

// Invoices (Phase 6a): the owner lists, adds and updates them; the assistant can read the list; a client
// sees only the sent and paid invoices of their own organization. Nothing here takes a payment.

const personId = (c: Ctx) => c.get('person')!.id;
const adminId = (c: Ctx) => c.get('admin')!.id;

const client = new Hono<AppEnv>();
client.use('/invoices', requireClient);
client.get(
  '/invoices',
  handle(async (c) => send(c, api.clientInvoicesResponse, await c.get('deps').db.rpc<unknown>('client_list_invoices', { personId: personId(c), now: nowIso(c) }))),
);

const admin = new Hono<AppEnv>();
admin.use('/invoices', requireAdmin, requireAal2);
admin.use('/invoices/*', requireAdmin, requireAal2);
admin.use('/payment-suggestions', requireAdmin, requireAal2);
admin.use('/payment-suggestions/*', requireAdmin, requireAal2);
admin.use('/projects/:id/invoices', requireAdmin, requireAal2);
admin.get(
  '/invoices',
  handle(async (c) => {
    const organizationId = c.req.query('organizationId') ?? null;
    return send(c, api.invoicesResponse, await c.get('deps').db.rpc<unknown>('admin_list_invoices', { adminId: adminId(c), organizationId, now: nowIso(c) }));
  }),
);
const rpc = (c: Ctx, name: string, args: Record<string, unknown>) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: adminId(c), ...args, now: nowIso(c) });

admin.get(
  '/payment-suggestions',
  handle(async (c) => send(c, api.paymentSuggestionsResponse, await rpc(c, 'admin_list_payment_suggestions', {}))),
);
admin.post(
  '/payment-suggestions/:id',
  // Staff doing the accounting may confirm a match; only the owner says "Not a match".
  handle(async (c) => {
    const decision = await body(c, api.decidePaymentSuggestionRequest);
    if (decision.decision === 'dismiss' && (c.get('admin')?.role ?? 'owner') !== 'owner') return c.json({ error: 'forbidden' }, 403);
    return send(c, api.invoiceRecord, await rpc(c, 'admin_decide_payment_suggestion', { suggestionId: pathId(c), ...decision }));
  }),
);
// Check now instead of waiting for the hourly check.
admin.post(
  '/invoices/check-payments',
  requireOwner,
  handle(async (c) => {
    const deps = c.get('deps');
    const out = await runPaymentMatch(deps, booksGetFromEnv(c.env, deps.feedFetch));
    if (out === JOB_IDLE) return c.json({ error: 'nothing_to_check' }, 409);
    return send(c, api.checkPaymentsResponse, out);
  }),
);
admin.post(
  '/projects/:id/invoices',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_add_invoice', { projectId: pathId(c), ...(await body(c, api.addInvoiceRequest)) }), 201)),
);
admin.patch(
  '/invoices/:id',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_update_invoice', { invoiceId: pathId(c), ...(await body(c, api.updateInvoiceRequest)) }))),
);
admin.post(
  '/invoices/:id/status',
  requireOwner,
  handle(async (c) => send(c, api.invoiceRecord, await rpc(c, 'admin_set_invoice_status', { invoiceId: pathId(c), ...(await body(c, api.setInvoiceStatusRequest)) }))),
);
admin.delete(
  '/invoices/:id',
  requireOwner,
  handle(async (c) => {
    await rpc(c, 'admin_remove_invoice', { invoiceId: pathId(c) });
    return send(c, api.okResponse, { ok: true });
  }),
);

export const invoiceRoutes = { client, admin };
