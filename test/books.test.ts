import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';

const OWNER = '00000000-0000-4000-8000-000000000001';
const as = (email: string, aal = 'aal2') => ({ Cookie: `trts_session=tok:user-${email}:${aal}` });
const URL_OK = 'https://books-api.example.test/api/v1';
let ctx: ReturnType<typeof setup>;
let calls: { url: string; auth: string | null }[];

function boot(env: Record<string, string> = { LEDGERLINE_API_URL: URL_OK, LEDGERLINE_API_TOKEN: 'llb_test' }, status = 200) {
  ctx = setup({ env });
  ctx.directory.admins.push({ id: OWNER, authUserId: 'user-o@trts.example', email: 'o@trts.example', role: 'owner' });
  ctx.auth.verifiedFactors.set('user-o@trts.example', 'f1');
  calls = [];
  ctx.deps.feedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get('Authorization') });
    return new Response(JSON.stringify({ total: 1 }), { status });
  }) as typeof fetch;
}
const get = (what: string, who: string | null = 'o@trts.example') =>
  ctx.call(`/api/admin/books/${what}`, { headers: who ? as(who) : {} });

describe('books read-only view', () => {
  beforeEach(() => boot());
  it('passes the answer on, sending the token and the query', async () => {
    const r = await get('transactions?limit=5');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ total: 1 });
    expect(calls).toEqual([{ url: `${URL_OK}/transactions?limit=5`, auth: 'Bearer llb_test' }]);
  });
  it('needs a signed-in admin and only serves the listed reads', async () => {
    expect((await get('summary', null)).status).toBe(401);
    expect((await ctx.call('/api/admin/books/summary', { headers: as('o@trts.example', 'aal1') })).status).toBe(403);
    expect((await get('settings')).status).toBe(404);
    expect(calls).toEqual([]);
  });
  it('answers 503 until both settings exist, and 502 when Books fails', async () => {
    boot({ LEDGERLINE_API_URL: URL_OK });
    expect((await get('summary')).status).toBe(503);
    boot({ LEDGERLINE_API_URL: 'http://plain.example.test', LEDGERLINE_API_TOKEN: 'x' });
    expect((await get('summary')).status).toBe(503);
    boot(undefined, 401);
    const r = await get('summary');
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'books_unavailable' });
  });
});

describe('books through the service binding', () => {
  it('calls the Books worker through LEDGERLINE and never needs its web address', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const LEDGERLINE = {
      fetch: async (req: Request) => {
        seen.push({ url: req.url, auth: req.headers.get('authorization') });
        return new Response(JSON.stringify({ total: 2 }), { status: 200 });
      },
    };
    ctx = setup({ env: { LEDGERLINE_API_TOKEN: 'llb_test', LEDGERLINE } as never });
    ctx.directory.admins.push({ id: OWNER, authUserId: 'user-o@trts.example', email: 'o@trts.example', role: 'owner' });
    ctx.auth.verifiedFactors.set('user-o@trts.example', 'f1');
    const r = await get('accounts');
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ total: 2 });
    expect(seen).toEqual([{ url: 'https://books.internal/api/v1/accounts', auth: 'Bearer llb_test' }]);
  });
});
