import { describe, expect, it } from 'vitest';
import { setup } from './helpers';

const OWNER = '00000000-0000-4000-8000-000000000001';
const as = (aal = 'aal2') => ({ Cookie: `trts_session=tok:user-o@trts.example:${aal}` });

function boot(GMAIL?: { fetch: (u: RequestInfo | URL, i?: RequestInit) => Promise<Response> }) {
  const ctx = setup({ env: GMAIL ? ({ GMAIL } as never) : {} });
  ctx.directory.admins.push({ id: OWNER, authUserId: 'user-o@trts.example', email: 'o@trts.example', role: 'owner' });
  ctx.auth.verifiedFactors.set('user-o@trts.example', 'f1');
  return ctx;
}

describe('email connection check', () => {
  it('answers 503 until the GMAIL binding exists', async () => {
    const r = await boot().call('/api/admin/email/connection', { headers: as() });
    expect(r.status).toBe(503);
  });
  it('needs a signed-in admin past the authenticator', async () => {
    const ctx = boot({ fetch: async () => new Response('{}') });
    expect((await ctx.call('/api/admin/email/connection')).status).toBe(401);
    expect((await ctx.call('/api/admin/email/connection', { headers: as('aal1') })).status).toBe(403);
  });
  it('returns only the mailbox address and count, never mail', async () => {
    const seen: string[] = [];
    const ctx = boot({
      fetch: async (u) => {
        seen.push(String(u));
        return new Response(JSON.stringify({ emailAddress: 'saige@x.test', messagesTotal: 7, historyId: '1' }));
      },
    });
    const r = await ctx.call('/api/admin/email/connection', { headers: as() });
    expect(await r.json()).toEqual({ connected: true, available: true, mailbox: 'saige@x.test', messagesTotal: 7 });
    expect(seen).toEqual(['https://gmail.googleapis.com/gmail/v1/users/me/profile']);
  });
  it('answers 502 when Google refuses', async () => {
    const ctx = boot({ fetch: async () => new Response('denied', { status: 403 }) });
    const r = await ctx.call('/api/admin/email/connection', { headers: as() });
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ connected: false, error: 'gmail_refused' });
  });
});
