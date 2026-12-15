// Claude connector Worker. OAuth is handled by @cloudflare/workers-oauth-provider (tokens live in the OAUTH_KV
// namespace). The owner's approval happens on the hub, which signs a short-lived link back to /callback here.
import OAuthProvider from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers, AuthRequest } from '@cloudflare/workers-oauth-provider';
import { verifyApproval } from './approval';
import { handleMcp } from './mcp';
import { hubClient } from './hub';

type Env = {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  CONNECTOR_SECRET: string;
  /** Hub origin, e.g. https://hub.traumaresponsive-trainingsolutions.com */
  HUB_URL: string;
};

const api = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: { adminId?: string } }): Promise<Response> {
    const adminId = (ctx as { props?: { adminId?: string } }).props?.adminId;
    if (!adminId) return new Response('Unauthorized', { status: 401 });
    return handleMcp(request, hubClient(env.HUB_URL, env.CONNECTOR_SECRET, adminId));
  },
};

const page = (body: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Claude connector</title><body style="font-family:sans-serif;max-width:32rem;margin:3rem auto"><p>${body}</p>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });

const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') {
      // Claude arrives here. Keep its request in KV for ten minutes and send the owner to the hub to approve it.
      const authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const id = crypto.randomUUID().replace(/-/g, '');
      await env.OAUTH_KV.put(`authreq:${id}`, JSON.stringify(authReq), { expirationTtl: 600 });
      return Response.redirect(`${env.HUB_URL}/admin/connect/claude?req=${id}`, 302);
    }
    if (url.pathname === '/callback') {
      const req = url.searchParams.get('req') ?? '';
      const admin = url.searchParams.get('admin') ?? '';
      const exp = Number(url.searchParams.get('exp'));
      const sig = url.searchParams.get('sig') ?? '';
      const good = await verifyApproval(env.CONNECTOR_SECRET, req, admin, exp, sig, Math.floor(Date.now() / 1000));
      if (!good) return page('This approval link is not valid or has run out. Start again from Claude.', 400);
      const saved = await env.OAUTH_KV.get(`authreq:${req}`);
      if (!saved) return page('This request has run out. Start again from Claude.', 400);
      await env.OAUTH_KV.delete(`authreq:${req}`); // one use only
      const authReq = JSON.parse(saved) as AuthRequest;
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: authReq, userId: admin, metadata: { label: 'Claude' }, scope: authReq.scope, props: { adminId: admin },
      });
      return Response.redirect(redirectTo, 302);
    }
    if (url.pathname === '/') return page('TR Training Solutions hub connector for Claude.');
    return new Response('Not found', { status: 404 });
  },
};

export default new OAuthProvider({
  apiRoute: '/mcp',
  apiHandler: api as never,
  defaultHandler: defaultHandler as never,
  authorizeEndpoint: '/authorize',
  tokenEndpoint: '/token',
  clientRegistrationEndpoint: '/register',
});
