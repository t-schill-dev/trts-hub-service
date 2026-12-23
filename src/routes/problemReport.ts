import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireClient } from '../middleware';
import { body, handle, send } from '../lib/http';
import * as api from '../contract';

// A client presses "Send report" after an error only we can fix (a server failure, a save that was not kept).
// The report goes to the support address by email; the client never sees an address. At most 5 a minute per person
// (the same limiter as the website form). If the email cannot be sent the answer is an error, so the page can say so
// and fall back to showing the address.

const client = new Hono<AppEnv>();
client.use('/problem-report', requireClient);
client.post(
  '/problem-report',
  handle(async (c) => {
    const b = await body(c, api.problemReportRequest);
    const person = c.get('person')!;
    const deps = c.get('deps');
    const limiter = c.env.LEAD_RATE_LIMIT;
    if (limiter && !(await limiter.limit({ key: `report:${person.id}` })).success) return c.json({ error: 'too_many_requests' }, 429);
    if (!deps.mailer) return c.json({ error: 'not_configured' }, 503);
    await deps.mailer.sendProblemReport({
      to: deps.site.supportEmail ?? deps.site.contactEmail,
      clientName: person.displayName,
      clientEmail: person.email,
      message: b.message,
      page: b.page,
      code: b.code,
      status: b.status,
      at: b.at,
      browser: b.browser,
      note: b.note,
      idempotencyKey: `problem-report-${person.id}-${deps.now().toISOString().slice(0, 16)}`,
    });
    return send(c, api.okResponse, { ok: true });
  }),
);

export const problemReportRoutes = { client };
