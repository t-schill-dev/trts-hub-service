import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// Saved quick actions (migration 0098). Owner only. A shortcut is a saved text recipe for the Quick actions screen;
// using one still goes through the screen's preview and Apply, so nothing here changes a contact.
const admin = new Hono<AppEnv>();
admin.use('/quick-actions', requireAdmin, requireAal2, requireOwner);
admin.use('/quick-actions/*', requireAdmin, requireAal2, requireOwner);
const rpc = <T = unknown>(c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<T>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get('/quick-actions', handle(async (c) => send(c, api.quickActionsResponse, { actions: await rpc(c, 'admin_quick_actions_list') })));
admin.post(
  '/quick-actions',
  handle(async (c) => send(c, api.quickActionSaveResponse, await rpc(c, 'admin_quick_action_save', await body(c, api.quickActionSaveRequest)))),
);
admin.delete('/quick-actions/:id', handle(async (c) => send(c, api.quickActionDeleteResponse, await rpc(c, 'admin_quick_action_delete', { id: pathId(c) }))));

export const quickActionRoutes = { admin };
