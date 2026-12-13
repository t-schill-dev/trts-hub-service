import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Staff drafts (A5 welcome after a Won deal, A9 weekly update). Text only, for the owner to review and send by hand.
// Any staff member can read; only the owner marks one sent, discards it or brings it back. Nothing is sent from here.

const admin = new Hono<AppEnv>();
admin.use('/drafts', requireAdmin, requireAal2);
admin.use('/drafts/*', requireAdmin, requireAal2);
const rpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get('/drafts', handle(async (c) => send(c, api.staffDraftsResponse, await rpc(c, 'admin_list_drafts'))));
admin.post(
  '/drafts/:id',
  requireOwner,
  handle(async (c) => send(c, api.resolveDraftResponse, await rpc(c, 'admin_resolve_draft', { ...(await body(c, api.resolveDraftRequest)), draftId: pathId(c) }))),
);

export const draftRoutes = { admin };
