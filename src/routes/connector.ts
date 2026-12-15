import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, send, type Ctx } from '../lib/http';
import { APPROVAL_SECONDS, sameText, signApproval } from '../lib/connectorAuth';
import * as api from '../contract';

// Claude connector (migration 0097). Two doors:
//  1. POST /api/admin/connector/approve: the signed-in owner (with the authenticator step) approves a connection request
//     the connector Worker started. The answer is a link back to the connector with a short-lived signature.
//  2. /api/connector/*: called by the connector Worker only, with a shared secret. It can read the leads reserved for a
//     Claude chat and leave a report that WAITS for the owner. It cannot change anything else.
// Without CONNECTOR_SECRET both refuse.

const approveRequest = z.object({ req: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/) });
const approveResponse = z.object({ redirect: z.string().url() });

export const connectorAdminRoutes = new Hono<AppEnv>();
connectorAdminRoutes.use('/connector/approve', requireAdmin, requireAal2, requireOwner);
connectorAdminRoutes.post(
  '/connector/approve',
  handle(async (c) => {
    const secret = c.env.CONNECTOR_SECRET;
    const base = c.env.CLAUDE_CONNECTOR_URL;
    if (!secret || !base) return c.json({ error: 'not_configured' }, 503);
    const { req } = await body(c, approveRequest);
    const adminId = c.get('admin')!.id;
    const exp = Math.floor(c.get('deps').now().getTime() / 1000) + APPROVAL_SECONDS;
    const sig = await signApproval(secret, req, adminId, exp);
    const url = new URL('/callback', base);
    url.search = new URLSearchParams({ req, admin: adminId, exp: String(exp), sig }).toString();
    return send(c, approveResponse, { redirect: url.toString() });
  }),
);

export const connectorRoutes = new Hono<AppEnv>();
connectorRoutes.use('*', async (c, next) => {
  const secret = c.env.CONNECTOR_SECRET;
  if (!secret) return c.json({ error: 'not_configured' }, 503);
  if (!sameText(c.req.header('x-connector-secret') ?? '', secret)) return c.json({ error: 'unauthorized' }, 401);
  const adminId = c.req.header('x-admin-id') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(adminId)) return c.json({ error: 'unauthorized' }, 401);
  c.set('connectorAdminId', adminId.toLowerCase());
  await next();
});
const rpc = <T = unknown>(c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<T>(name, { adminId: (c as unknown as { get(k: string): string }).get('connectorAdminId'), ...args, now: nowIso(c) });

const leadsResponse = z.object({
  optOutLine: z.string(),
  leads: z.array(z.object({ organizationId: api.id, organizationName: z.string(), contactName: z.string().nullable(), contactEmail: z.string().nullable(), fit: z.string().nullable() })),
});
connectorRoutes.get('/leads', handle(async (c) => send(c, leadsResponse, await rpc(c, 'admin_outreach_reserved'))));
connectorRoutes.post(
  '/reports',
  handle(async (c) => {
    const b = await body(c, api.outreachReportRequest);
    // The text of a report is untrusted: drop anything but the fields the report knows.
    const r = await rpc<{ id: string }>(c, 'admin_outreach_pending_add', { items: b.items });
    return send(c, z.object({ id: api.id }), r);
  }),
);

