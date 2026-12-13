import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';

// Books (Ledgerline) read-only view. The hub never holds a Books login: it calls the Books worker's
// read-only API with one token (LEDGERLINE_API_TOKEN, a Cloudflare secret) and passes the answer on to
// signed-in staff. Both settings live in the Cloudflare dashboard, not in code:
//   LEDGERLINE_API_URL    Text, the Books worker address plus /api/v1
//   LEDGERLINE_API_TOKEN  Secret, made in Books under Settings > TRTS hub access
// Without both, the routes answer 503 not_configured.

export const BOOKS_READS = ['summary', 'transactions', 'review-queue', 'accounts', 'categories'] as const;
const TIMEOUT_MS = 8000;

const admin = new Hono<AppEnv>();
admin.use('/books/*', requireAdmin, requireAal2);
admin.get('/books/:what', async (c) => {
  const what = c.req.param('what');
  if (!(BOOKS_READS as readonly string[]).includes(what)) return c.json({ error: 'not_found' }, 404);
  const base = (c.env.LEDGERLINE_API_URL ?? '').trim().replace(/\/+$/, '');
  const token = (c.env.LEDGERLINE_API_TOKEN ?? '').trim();
  const binding = c.env.LEDGERLINE;
  let ok = token !== '';
  if (!binding) {
    try {
      ok = ok && new URL(base).protocol === 'https:';
    } catch {
      ok = false;
    }
  }
  if (!ok) return c.json({ error: 'not_configured' }, 503);
  const search = new URL(c.req.url).search;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  let res: Response;
  try {
    if (binding) {
      // Worker to worker through the service binding: no web address is needed for the call.
      const path = base ? new URL(base).pathname.replace(/\/+$/, '') : '/api/v1';
      res = await binding.fetch(new Request(`https://books.internal${path}/${what}${search}`, { headers }));
    } else {
      const doFetch = c.get('deps').feedFetch ?? fetch;
      res = await doFetch(`${base}/${what}${search}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    }
  } catch {
    return c.json({ error: 'books_unreachable' }, 502);
  }
  // A refused or broken answer from Books is the hub's 502, never passed through with Books' own status.
  if (!res.ok) {
    console.error(`books ${what} answered ${res.status}`);
    return c.json({ error: 'books_unavailable' }, 502);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return c.json({ error: 'books_unavailable' }, 502);
  }
  c.header('Cache-Control', 'no-store');
  return c.json(body as Record<string, unknown>);
});

export const booksRoutes = { admin };
