import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { handle, nowIso, send, type Ctx } from '../lib/http';
import { syncMail } from '../lib/gmailSync';
import { JobFailed } from '../lib/jobHealth';
import * as api from '../contract';

// The hub's read-only copy of the Workspace mailbox (migration 0110, lib/gmailSync.ts). Owner only: mail is private.
// Nothing here sends, deletes or changes mail in Gmail. "Check now" runs the same read the schedule runs.

const admin = new Hono<AppEnv>();
admin.use('/email/threads', requireAdmin, requireAal2, requireOwner);
admin.use('/email/threads/*', requireAdmin, requireAal2, requireOwner);
admin.use('/email/sync', requireAdmin, requireAal2, requireOwner);

const rpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get(
  '/email/threads',
  handle(async (c) => {
    const folder = api.mailFolder.safeParse(c.req.query('folder') ?? 'inbox');
    const q = (c.req.query('q') ?? '').slice(0, 100);
    const offset = Math.max(0, Number.parseInt(c.req.query('offset') ?? '0', 10) || 0);
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailThreadsResponse, await rpc(c, 'admin_mail_threads', { folder: folder.success ? folder.data : 'inbox', q, offset }));
  }),
);

admin.get(
  '/email/threads/:id',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailThreadResponse, await rpc(c, 'admin_mail_thread', { threadId: (c.req.param('id') ?? '').slice(0, 64) }));
  }),
);

admin.post(
  '/email/sync',
  handle(async (c) => {
    const gmail = c.env.GMAIL;
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    try {
      const r = await syncMail(c.get('deps').db, gmail, c.get('deps').now());
      return c.json({ ok: true, mode: r.mode, stored: r.stored });
    } catch (e) {
      return c.json({ ok: false, error: e instanceof JobFailed ? e.reason : 'mail_sync_error' }, 502);
    }
  }),
);

export const mailRoutes = { admin };
