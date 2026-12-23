import { Hono } from 'hono';
import { resolveGmail } from '../lib/gmailOauth';
import { body, handle, nowIso, send } from '../lib/http';
import * as api from '../contract';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';

// Email connection check (read-only). The hub reaches Gmail for the Workspace mailbox (the "subject" in wrangler.jsonc) through the GMAIL
// binding in wrangler.jsonc. It is a Cloudflare federated credential: Cloudflare signs a short-lived
// token for this Worker and Google exchanges it, so no Google key file is stored anywhere.
// This route only asks Gmail who the mailbox is and answers that, so the owner can see the link works
// before any mail is synced. It never returns mail.

const TIMEOUT_MS = 8000;

const admin = new Hono<AppEnv>();
admin.use('/email/*', requireAdmin, requireAal2);
admin.get('/email/connection', async (c) => {
  const gmail = resolveGmail(c.env);
  if (!gmail) return c.json({ connected: false, available: false, error: 'not_configured' }, 503);
  // The owner's switch (migration 0122): off means the hub does not touch the mailbox, even though credentials exist.
  const state = (await c.get('deps').db.rpc('mail_sync_state_get', {}).catch(() => null)) as { paused?: boolean } | null;
  if (state?.paused) return c.json({ connected: false, available: true, paused: true, error: 'paused' }, 503);
  let res: Response;
  try {
    res = await gmail.fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return c.json({ connected: false, available: true, error: 'gmail_unreachable' }, 502);
  }
  if (!res.ok) {
    // Log the status only; the body can echo the request.
    console.error(`gmail profile answered ${res.status}`);
    return c.json({ connected: false, available: true, error: 'gmail_refused', status: res.status }, 502);
  }
  let body: { emailAddress?: string; messagesTotal?: number };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return c.json({ connected: false, available: true, error: 'gmail_unavailable' }, 502);
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ connected: true, available: true, mailbox: body.emailAddress ?? null, messagesTotal: body.messagesTotal ?? null });
});

// Owner switch: connect (paused false) or disconnect (paused true) the hub's use of the mailbox.
admin.post(
  '/email/connection',
  requireOwner,
  handle(async (c) => {
    const { enabled } = await body(c, api.mailConnectionRequest);
    await c.get('deps').db.rpc('admin_mail_connection_set', { adminId: c.get('admin')!.id, paused: !enabled, now: nowIso(c) });
    return send(c, api.mailConnectionResponse, { ok: true, enabled });
  }),
);

export const gmailStatusRoutes = { admin };
