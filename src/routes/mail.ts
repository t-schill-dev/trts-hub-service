import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { handle, nowIso, send, type Ctx } from '../lib/http';
import { createLabel, deleteLabel, GmailHttpError, MAIL_ACTIONS, modifyThread, modifyThreadLabels, syncMail } from '../lib/gmailSync';
import { JobFailed } from '../lib/jobHealth';
import * as api from '../contract';

// The hub's read-only copy of the Workspace mailbox (migration 0110, lib/gmailSync.ts). Owner only: mail is private.
// Star, read, unread and Trash change the thread in Gmail first (gmail.modify), then the hub's copy. Nothing is sent and
// nothing is deleted for good. "Check now" runs the same read the schedule runs.

const admin = new Hono<AppEnv>();
admin.use('/email/threads', requireAdmin, requireAal2, requireOwner);
admin.use('/email/threads/*', requireAdmin, requireAal2, requireOwner);
admin.use('/email/labels', requireAdmin, requireAal2, requireOwner);
admin.use('/email/labels/*', requireAdmin, requireAal2, requireOwner);
admin.use('/email/rules', requireAdmin, requireAal2, requireOwner);
admin.use('/email/rules/*', requireAdmin, requireAal2, requireOwner);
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

admin.use('/email/unread', requireAdmin, requireAal2, requireOwner);
// The number beside Email in the menu: unread conversations in the inbox. It counts up to 500 so one call stays small.
admin.get(
  '/email/unread',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    let unread = 0;
    for (let offset = 0; offset < 500; offset += 100) {
      const page = api.mailThreadsResponse.parse(await rpc(c, 'admin_mail_threads', { folder: 'inbox', q: '', offset, limit: 100 }));
      unread += page.items.filter((t) => t.unread).length;
      if (page.items.length < 100) break;
    }
    // Senders waiting on the Leads page. Before migration 0113 there is no such list: count none.
    const leads = await rpc(c, 'admin_mail_leads', { state: 'pending', limit: 1 })
      .then((r) => Number((r as { pending?: number }).pending ?? 0))
      .catch(() => 0);
    return send(c, api.mailUnreadResponse, { unread, leads });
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

admin.post(
  '/email/threads/:id/action',
  handle(async (c) => {
    const gmail = c.env.GMAIL;
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const body = api.mailActionRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    const threadId = (c.req.param('id') ?? '').slice(0, 64);
    // The thread must be in the hub's copy first (this answers not_found for anything else).
    await rpc(c, 'admin_mail_thread', { threadId });
    try {
      await modifyThread(gmail, threadId, body.data.action);
    } catch (e) {
      // 403 here means the Google delegation does not allow changes yet (gmail.modify).
      return c.json({ ok: false, error: e instanceof GmailHttpError && e.status === 403 ? 'gmail_read_only' : 'gmail_refused' }, 502);
    }
    const a = MAIL_ACTIONS[body.data.action];
    await rpc(c, 'mail_set_thread_labels', { threadId, add: [...a.add], remove: [...a.remove] });
    return c.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- folders (Gmail labels)
admin.get(
  '/email/labels',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailLabelsResponse, await rpc(c, 'admin_mail_labels'));
  }),
);

admin.post(
  '/email/labels',
  handle(async (c) => {
    const gmail = c.env.GMAIL;
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const body = api.mailCreateLabelRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    let made: { id: string; name: string };
    try {
      made = await createLabel(gmail, body.data.name);
    } catch (e) {
      // 409: Gmail already has a label with that name.
      return c.json({ ok: false, error: e instanceof GmailHttpError && e.status === 409 ? 'label_exists' : e instanceof GmailHttpError && e.status === 403 ? 'gmail_read_only' : 'gmail_refused' }, 502);
    }
    return c.json(await rpc(c, 'admin_mail_label_add', { id: made.id, name: made.name }));
  }),
);

admin.delete(
  '/email/labels/:id',
  handle(async (c) => {
    const gmail = c.env.GMAIL;
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const id = (c.req.param('id') ?? '').slice(0, 64);
    try {
      await deleteLabel(gmail, id);
    } catch (e) {
      if (!(e instanceof GmailHttpError && e.status === 404)) return c.json({ ok: false, error: 'gmail_refused' }, 502);
    }
    await rpc(c, 'admin_mail_label_remove', { id });
    return c.json({ ok: true });
  }),
);

// Put one conversation in a folder or take it out. Gmail first, then the hub's copy.
admin.post(
  '/email/threads/:id/label',
  handle(async (c) => {
    const gmail = c.env.GMAIL;
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const body = api.mailThreadLabelRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    const threadId = (c.req.param('id') ?? '').slice(0, 64);
    await rpc(c, 'admin_mail_thread', { threadId });
    const known = api.mailLabelsResponse.parse(await rpc(c, 'admin_mail_labels'));
    if (!known.items.some((l) => l.id === body.data.labelId)) return c.json({ error: 'not_found' }, 404);
    const add = body.data.on ? [body.data.labelId] : [];
    const remove = body.data.on ? [] : [body.data.labelId];
    try {
      await modifyThreadLabels(gmail, threadId, add, remove);
    } catch (e) {
      return c.json({ ok: false, error: e instanceof GmailHttpError && e.status === 403 ? 'gmail_read_only' : 'gmail_refused' }, 502);
    }
    await rpc(c, 'mail_set_thread_labels', { threadId, add, remove });
    return c.json({ ok: true });
  }),
);

// ---------------------------------------------------------------- filters (hub rules on new mail)
admin.use('/email/leads', requireAdmin, requireAal2, requireOwner);
admin.use('/email/leads/*', requireAdmin, requireAal2, requireOwner);
admin.get(
  '/email/leads',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    const state = c.req.query('state') === 'decided' ? 'decided' : 'pending';
    return send(c, api.mailLeadsResponse, await rpc(c, 'admin_mail_leads', { state }));
  }),
);

admin.post(
  '/email/leads/decide',
  handle(async (c) => {
    const body = api.mailLeadDecideRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    return send(c, api.mailLeadDecideResponse, await rpc(c, 'admin_mail_lead_decide', body.data));
  }),
);

admin.get(
  '/email/rules',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailRulesResponse, await rpc(c, 'admin_mail_rules'));
  }),
);

admin.post(
  '/email/rules',
  handle(async (c) => {
    const body = api.mailRuleRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    return c.json(await rpc(c, 'admin_mail_rule_save', body.data));
  }),
);

admin.delete(
  '/email/rules/:id',
  handle(async (c) => {
    const id = c.req.param('id') ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: 'not_found' }, 404);
    await rpc(c, 'admin_mail_rule_delete', { id });
    return c.json({ ok: true });
  }),
);

export const mailRoutes = { admin };
