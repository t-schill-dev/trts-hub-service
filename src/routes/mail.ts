import { Hono } from 'hono';
import { activeGmail } from '../lib/gmailOauth';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { handle, nowIso, send, type Ctx } from '../lib/http';
import { textToHtml } from '../lib/mailText';
import { createLabel, deleteLabel, GmailHttpError, htmlOfFull, type GmailMessage, type MailAttachment, MAIL_ACTIONS, modifyThread, modifyThreadLabels, replyHeaders, sendMail, syncMail, UnsafeHeader } from '../lib/gmailSync';
import { JobFailed } from '../lib/jobHealth';
import { TooLarge } from '../lib/storage';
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
admin.use('/email/send', requireAdmin, requireAal2, requireOwner);
admin.use('/email/signatures', requireAdmin, requireAal2, requireOwner);
admin.use('/email/signatures/*', requireAdmin, requireAal2, requireOwner);
admin.use('/email/templates', requireAdmin, requireAal2, requireOwner);
admin.use('/email/templates/*', requireAdmin, requireAal2, requireOwner);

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

/** Most messages the mailbox may send in 24 hours through the hub (a simple guard against a mistake or a stolen session). */
export const SEND_CAP = 50;
/** Most bytes of files one message may carry (Gmail allows 25 MB per message; base64 adds a third). */
export const ATTACH_MAX_BYTES = 18 * 1024 * 1024;

// Send or reply. The owner always presses Send; nothing here runs on its own. Checked first: recipients marked do not
// contact (migration 0114) and the daily cap. Then Gmail sends it (gmail.send), and the same read the schedule runs
// stores the sent copy so it shows in Sent at once.
admin.post(
  '/email/send',
  handle(async (c) => {
    const gmail = await activeGmail(c.env, c.get('deps').db);
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const body = api.mailSendRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    const { to, cc, subject, body: typed, replyToThreadId, signature, attachmentIds, proposalDealId } = body.data;
    if (attachmentIds.length && replyToThreadId) return c.json({ ok: false, error: 'invalid_input' }, 400);
    const everyone = [...new Set([...to, ...cc])];
    let check: { blocked: string[]; sentLast24h: number };
    try {
      check = (await rpc(c, 'admin_mail_send_check', { emails: everyone })) as { blocked: string[]; sentLast24h: number };
    } catch {
      // Fail closed: without the check the do-not-contact list cannot be honoured.
      return c.json({ ok: false, error: 'send_check_unavailable' }, 503);
    }
    if (check.blocked.length) return c.json({ ok: false, error: 'do_not_contact', recipients: check.blocked }, 409);
    if (check.sentLast24h >= SEND_CAP) return c.json({ ok: false, error: 'daily_cap' }, 429);
    if (replyToThreadId) await rpc(c, 'admin_mail_thread', { threadId: replyToThreadId }); // 404 when the hub does not know it
    // Files to attach (the proposal): read from storage here, never from a link the browser sends.
    const attachments: MailAttachment[] = [];
    if (attachmentIds.length) {
      const storage = c.get('deps').storage;
      if (!storage) return c.json({ ok: false, error: 'storage_not_configured' }, 503);
      let left = ATTACH_MAX_BYTES;
      for (const id of [...new Set(attachmentIds)]) {
        const f = (await rpc(c, 'admin_mail_attachment', { documentId: id })) as { key: string; name: string; contentType: string; sizeBytes: number };
        if (f.sizeBytes > left) return c.json({ ok: false, error: 'attachment_too_large' }, 413);
        let bytes: Uint8Array | null;
        try {
          bytes = await storage.read(f.key, left);
        } catch (e) {
          if (e instanceof TooLarge) return c.json({ ok: false, error: 'attachment_too_large' }, 413);
          throw e;
        }
        if (!bytes) return c.json({ ok: false, error: 'not_found' }, 404);
        left -= bytes.length;
        attachments.push({ name: f.name, contentType: f.contentType, bytes });
      }
    }
    try {
      const mailbox = ((await rpc(c, 'mail_sync_state_get')) as { mailbox: string | null }).mailbox;
      if (!mailbox) return c.json({ ok: false, error: 'not_configured' }, 503);
      // The chosen signature goes under the message: plain text for the text part, formatting for the HTML part.
      let text = typed;
      let html: string | undefined;
      if (signature) {
        const sigs = ((await rpc(c, 'admin_mail_signatures')) as { signatures: { key: string; html: string; plain: string }[] }).signatures;
        const sig = sigs.find((x) => x.key === signature);
        if (!sig) return c.json({ ok: false, error: 'invalid_input' }, 400);
        text = `${typed.replace(/\s+$/, '')}\n\n-- \n${sig.plain}`;
        html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2d3d">${textToHtml(typed)}</div><br>${sig.html}`;
      }
      const thread = replyToThreadId ? await replyHeaders(gmail, replyToThreadId) : {};
      const sent = await sendMail(gmail, { from: mailbox, to, cc, subject, body: text, html, threadId: replyToThreadId, ...thread, attachments });
      if (proposalDealId) {
        // The email is out: record it on the deal. A failure here must not look like a failed send.
        await rpc(c, 'admin_record_proposal_email', { dealId: proposalDealId, to: [...to, ...cc], subject, files: attachments.map((a) => a.name), threadId: sent.threadId }).catch(() => undefined);
      }
      await syncMail(c.get('deps').db, gmail, c.get('deps').now()).catch(() => undefined);
      return c.json({ ok: true, id: sent.id, threadId: sent.threadId });
    } catch (e) {
      if (e instanceof UnsafeHeader) return c.json({ ok: false, error: 'invalid_input' }, 400);
      return c.json({ ok: false, error: e instanceof GmailHttpError && e.status === 403 ? 'gmail_scope_missing' : 'gmail_refused' }, 502);
    }
  }),
);

admin.get(
  '/email/signatures',
  handle(async (c) => send(c, api.mailSignaturesResponse, await rpc(c, 'admin_mail_signatures'))),
);

admin.put(
  '/email/signatures/:key',
  handle(async (c) => {
    const body = api.saveMailSignatureRequest.safeParse(await c.req.json().catch(() => null));
    const key = c.req.param('key') ?? '';
    if (!body.success || !/^[a-z][a-z0-9_]{0,29}$/.test(key)) return c.json({ error: 'invalid_input' }, 400);
    return send(c, api.saveMailSignatureResponse, await rpc(c, 'admin_mail_signature_save', { ...body.data, key }));
  }),
);

admin.post(
  '/email/sync',
  handle(async (c) => {
    const gmail = await activeGmail(c.env, c.get('deps').db);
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
    const gmail = await activeGmail(c.env, c.get('deps').db);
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
    const gmail = await activeGmail(c.env, c.get('deps').db);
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
    const gmail = await activeGmail(c.env, c.get('deps').db);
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
    const gmail = await activeGmail(c.env, c.get('deps').db);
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

// ---------------------------------------------------------------- HTML of a conversation (read live, never stored)
admin.get(
  '/email/threads/:id/html',
  handle(async (c) => {
    const gmail = await activeGmail(c.env, c.get('deps').db);
    if (!gmail) return c.json({ error: 'not_configured' }, 503);
    const threadId = (c.req.param('id') ?? '').slice(0, 64);
    await rpc(c, 'admin_mail_thread', { threadId });
    let messages: GmailMessage[];
    try {
      const res = await gmail.fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new GmailHttpError(res.status);
      messages = ((await res.json()) as { messages?: GmailMessage[] }).messages ?? [];
    } catch {
      return c.json({ ok: false, error: 'gmail_refused' }, 502);
    }
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailThreadHtmlResponse, { messages: await Promise.all(messages.map(async (m) => ({ id: m.id, html: await htmlOfFull(gmail, m) }))) });
  }),
);

// ---------------------------------------------------------------- templates (kept in the hub: Gmail has no templates API)
admin.get(
  '/email/templates',
  handle(async (c) => {
    c.header('Cache-Control', 'no-store');
    return send(c, api.mailTemplatesResponse, await rpc(c, 'admin_mail_templates'));
  }),
);
admin.post(
  '/email/templates',
  handle(async (c) => {
    const body = api.saveMailTemplateRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_input' }, 400);
    return send(c, api.saveMailTemplateResponse, await rpc(c, 'admin_mail_template_save', body.data), 201);
  }),
);
admin.put(
  '/email/templates/:id',
  handle(async (c) => {
    const body = api.saveMailTemplateRequest.safeParse(await c.req.json().catch(() => null));
    const templateId = c.req.param('id') ?? '';
    if (!body.success || !/^[0-9a-f-]{36}$/i.test(templateId)) return c.json({ error: 'invalid_input' }, 400);
    return send(c, api.saveMailTemplateResponse, await rpc(c, 'admin_mail_template_save', { ...body.data, templateId }));
  }),
);
admin.delete(
  '/email/templates/:id',
  handle(async (c) => {
    const templateId = c.req.param('id') ?? '';
    if (!/^[0-9a-f-]{36}$/i.test(templateId)) return c.json({ error: 'not_found' }, 404);
    await rpc(c, 'admin_mail_template_delete', { templateId });
    return c.json({ ok: true });
  }),
);

export const mailRoutes = { admin };
