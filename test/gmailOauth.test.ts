import { beforeEach, describe, expect, it } from 'vitest';
import { gmailFromOauth, resetGmailTokenCache, resolveGmail } from '../src/lib/gmailOauth';
import type { Bindings } from '../src/env';

const secrets = { GMAIL_OAUTH_CLIENT_ID: 'cid', GMAIL_OAUTH_CLIENT_SECRET: 'csec', GMAIL_OAUTH_REFRESH_TOKEN: 'rt1' };

function fakeFetch(calls: { url: string; auth: string | null; body?: string }[], status = 200) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as URL).href ?? (input as Request).url;
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization'), body: init?.body?.toString() });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return status === 200 ? Response.json({ access_token: `tok${calls.length}`, expires_in: 3600 }) : new Response('{}', { status });
    }
    return Response.json({ emailAddress: 'qa@gmail.com' });
  }) as typeof fetch;
}

describe('QA Gmail sign-in', () => {
  beforeEach(() => resetGmailTokenCache());

  it('is null when any secret is missing', () => {
    expect(gmailFromOauth({})).toBeNull();
    expect(gmailFromOauth({ ...secrets, GMAIL_OAUTH_REFRESH_TOKEN: undefined })).toBeNull();
    expect(resolveGmail({} as Bindings)).toBeUndefined();
  });

  it('exchanges the refresh token and adds the bearer token to Gmail calls', async () => {
    const calls: { url: string; auth: string | null; body?: string }[] = [];
    const g = gmailFromOauth(secrets, fakeFetch(calls), () => 0)!;
    await g.fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile');
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(calls[0]!.body).toContain('grant_type=refresh_token');
    expect(calls[1]!.auth).toBe('Bearer tok1');
  });

  it('keeps the access token until a minute before it ends', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    let t = 0;
    const g = gmailFromOauth(secrets, fakeFetch(calls), () => t)!;
    await g.fetch('https://gmail.googleapis.com/a');
    t = 3_500_000;
    await g.fetch('https://gmail.googleapis.com/b');
    expect(calls.filter((c) => c.url.includes('oauth2')).length).toBe(1);
    t = 3_560_000;
    await g.fetch('https://gmail.googleapis.com/c');
    expect(calls.filter((c) => c.url.includes('oauth2')).length).toBe(2);
  });

  it('refuses other hosts and reports a failed exchange without the body', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const g = gmailFromOauth(secrets, fakeFetch(calls), () => 0)!;
    await expect(g.fetch('https://example.com/x')).rejects.toThrow('gmail_fetch_wrong_host');
    expect(calls.length).toBe(0);
    const bad = gmailFromOauth(secrets, fakeFetch([], 400), () => 0)!;
    await expect(bad.fetch('https://gmail.googleapis.com/a')).rejects.toThrow('gmail_token_400');
  });

  it('prefers the Workspace binding when one exists', () => {
    const binding = { fetch: async () => new Response('') };
    expect(resolveGmail({ GMAIL: binding, ...secrets } as unknown as Bindings)).toBe(binding);
  });
});
