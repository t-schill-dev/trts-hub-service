import type { Bindings } from './../env';

// QA test mailbox sign-in. On uat the real Workspace mailbox is not connected (it belongs to prod). Instead the owner can
// connect a free personal Gmail account: a Google OAuth client in Testing mode gives a refresh token, kept as three
// Cloudflare secrets on the uat Worker only. This file turns them into the same `{ fetch }` shape as the GMAIL binding,
// so the mail code does not change. Where the secrets are absent, nothing is built and behaviour is as before.

export type GmailFetcher = { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_PREFIX = 'https://gmail.googleapis.com/';
const REFRESH_MARGIN_MS = 60_000;

type Secrets = { clientId: string; clientSecret: string; refreshToken: string };
type Cached = { token: string; expiresAt: number };

// Kept per Worker instance. Keyed by the refresh token so a new token never reuses an old access token.
const cache = new Map<string, Cached>();

async function accessToken(s: Secrets, doFetch: typeof fetch, now: () => number): Promise<string> {
  const hit = cache.get(s.refreshToken);
  if (hit && hit.expiresAt - REFRESH_MARGIN_MS > now()) return hit.token;
  const res = await doFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: s.clientId,
      client_secret: s.clientSecret,
      refresh_token: s.refreshToken,
    }),
  });
  if (!res.ok) {
    // Status only: the body can echo the request. 400 invalid_grant usually means the 7-day testing token ran out.
    console.error(`gmail token exchange answered ${res.status}`);
    throw new Error(`gmail_token_${res.status}`);
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('gmail_token_missing');
  cache.set(s.refreshToken, { token: body.access_token, expiresAt: now() + (body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}

/** A Gmail fetcher signed in with a refresh token, or null when the three secrets are not all set. */
export function gmailFromOauth(env: Pick<Bindings, 'GMAIL_OAUTH_CLIENT_ID' | 'GMAIL_OAUTH_CLIENT_SECRET' | 'GMAIL_OAUTH_REFRESH_TOKEN'>, doFetch: typeof fetch = fetch, now: () => number = Date.now): GmailFetcher | null {
  const clientId = env.GMAIL_OAUTH_CLIENT_ID;
  const clientSecret = env.GMAIL_OAUTH_CLIENT_SECRET;
  const refreshToken = env.GMAIL_OAUTH_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) return null;
  const s = { clientId, clientSecret, refreshToken };
  return {
    async fetch(input, init) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Only Gmail calls get the token; anything else is refused so it can never leak elsewhere.
      if (!url.startsWith(GMAIL_PREFIX)) throw new Error('gmail_fetch_wrong_host');
      const token = await accessToken(s, doFetch, now);
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);
      return doFetch(input, { ...init, headers });
    },
  };
}

/** The Gmail connection for this Worker: the federated GMAIL binding if there is one (prod), else the QA sign-in, else null. */
export function resolveGmail(env: Bindings): GmailFetcher | undefined {
  return env.GMAIL ?? gmailFromOauth(env) ?? undefined;
}

export function resetGmailTokenCache(): void {
  cache.clear();
}

/** Like resolveGmail, but undefined while the owner has the mail connection switched off (migration 0122). */
export async function activeGmail(env: Bindings, db: { rpc<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T> }): Promise<GmailFetcher | undefined> {
  const gmail = resolveGmail(env);
  if (!gmail) return undefined;
  try {
    const s = (await db.rpc('mail_sync_state_get', {})) as { paused?: boolean } | null;
    if (s?.paused) return undefined;
  } catch {
    // Fail closed: if the switch cannot be read, treat mail as off.
    return undefined;
  }
  return gmail;
}
