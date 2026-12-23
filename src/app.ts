import { Hono } from 'hono';
import type { Bindings, Variables } from './env';
import { ConfigError, loadConfig, type SiteInfo } from './config';
import { healthResponse } from './contract';
import { testModeAllowed } from './lib/testMode';
import type { AuthClient } from './lib/supabaseAuth';
import type { Directory } from './lib/directory';
import type { VerifyToken } from './lib/tokens';
import type { Db } from './lib/db';
import type { Mailer } from './lib/mailer';
import { requireJsonForWrites, requireSession, securityHeaders } from './middleware';
import { canonicalPathFor } from './routeAliases';
import { authRoutes } from './routes/auth';
import { meRoutes } from './routes/me';
import { clientStepsRoutes } from './routes/clientSteps';
import { adminRoutes } from './routes/admin';
import { adminConsoleRoutes } from './routes/adminConsole';
import type { Storage } from './lib/storage';
import { fileRoutes } from './routes/files';
import { actionRoutes } from './routes/actions';
import { deliverableRoutes } from './routes/deliverables';
import { invoiceRoutes } from './routes/invoices';
import { requirementRoutes } from './routes/requirements';
import { automationRoutes } from './routes/automations';
import { approvalsExportRoutes } from './routes/approvalsExport';
import { reportRoutes } from './routes/reports';
import { marketingRoutes } from './routes/marketing';
import { notificationRoutes } from './routes/notifications';
import { problemReportRoutes } from './routes/problemReport';
import { inboxRoutes } from './routes/inbox';
import { weeklyUpdateRoutes } from './routes/weeklyUpdates';
import { crmRoutes } from './routes/crm';
import { quickActionRoutes } from './routes/quickActions';
import type { OutreachWriter } from './lib/outreach';
import { outreachRoutes } from './routes/outreach';
import { connectorAdminRoutes, connectorRoutes } from './routes/connector';
import { draftRoutes } from './routes/drafts';
import { teamRoutes } from './routes/team';
import { documensoWebhookRoutes } from './routes/documenso';
import { calcomWebhookRoutes } from './routes/calcom';
import { tallyWebhookRoutes } from './routes/tally';
import { templateRoutes } from './routes/templates';
import { leadRoutes, type VerifyCaptcha } from './routes/leads';
import { calendarRoutes } from './routes/calendar';
import { projectsOverviewRoutes } from './routes/projectsOverview';
import { booksRoutes } from './routes/books';
import { aiStartRoutes } from './routes/aiStart';
import type { AiClient } from './lib/aiStart';
import { gmailStatusRoutes } from './routes/gmailStatus';
import { mailRoutes } from './routes/mail';

/** Everything the API needs from the outside world, so tests can replace it. */
export interface Deps {
  auth: AuthClient;
  directory: Directory;
  db: Db;
  /** null when RESEND_API_KEY is not set: invitations then answer 503. */
  mailer: Mailer | null;
  verifyToken: VerifyToken;
  now: () => Date;
  /** Business details (config/site.json): the contact card on the client Home. */
  site: SiteInfo;
  /** Private file storage (R2); null when its secrets are not set: file routes then answer 503. */
  storage: Storage | null;
  /** Checks a Turnstile token for the public lead route; tests replace it. */
  verifyCaptcha?: VerifyCaptcha;
  /** Reads the staff calendars' iCal feeds; tests replace it. Defaults to fetch. */
  feedFetch?: typeof fetch;
  /** Writes one first-touch outreach draft (research plus text). Tests replace it. Defaults to the plain template writer. */
  outreachWriter?: OutreachWriter;
  /** True when research and drafting use Firecrawl and Claude (shown in the popup). */
  outreachResearchOn?: boolean;
  /** Claude Messages API for the AI start page; null/absent when ANTHROPIC_API_KEY is not set. Tests replace it. */
  ai?: AiClient | null;
}

export type AppEnv = { Bindings: Bindings; Variables: Variables & { deps: Deps } };

export function createApp(getDeps: (env: Bindings) => Deps) {
  const app = new Hono<AppEnv>();

  app.use('*', securityHeaders);
  // Health answers before config is read, so it shows the Worker is up even
  // when a variable is missing (the next request's log names the variable).
  app.get('/api/health', (c) => {
    const r = healthResponse.safeParse({
      ok: true,
      environment: c.env.ENVIRONMENT ?? null,
      testMode: testModeAllowed(c.env, c.req.url),
      turnstileSiteKey: c.env.TURNSTILE_SIGNIN_SITE_KEY || null,
    });
    return c.json(r.success ? r.data : { ok: true, environment: null });
  });

  app.use('*', async (c, next) => {
    c.set('deps', getDeps(c.env));
    await next();
  });
  // Renamed routes: a new path is served by the handler registered under its old path (routeAliases.ts).
  app.use('/api/*', async (c, next) => {
    const current = canonicalPathFor(c.req.method, c.req.path);
    if (!current) return next();
    const url = new URL(c.req.url);
    url.pathname = current;
    // Hono throws when there is no execution context (tests); pass it on only when the runtime has one.
    const execCtx = (() => { try { return c.executionCtx; } catch { return undefined; } })();
    return app.fetch(new Request(url, c.req.raw), c.env, execCtx);
  });
  app.use('/api/*', requireJsonForWrites);
  // Each address serves only its own side (owner decision, 5 December 2026): on the hub address the client
  // endpoints do not exist, on the portal address the staff endpoints do not exist. Any other address
  // (workers.dev previews, local) serves both. Sign-in, public intake and webhooks are open on both.
  app.use('/api/*', async (c, next) => {
    const host = new URL(c.req.url).host;
    const { hubUrl, portalUrl } = loadConfig(c.env);
    const path = c.req.path;
    const staffOnly = path === '/api/admin' || path.startsWith('/api/admin/');
    // /api/me itself ("who am I") must answer on both addresses; only the client data under it is hidden.
    const clientOnly = path.startsWith('/api/me/');
    if ((host === new URL(hubUrl).host && clientOnly) || (host === new URL(portalUrl).host && staffOnly)) {
      return c.json({ error: 'not_found' }, 404);
    }
    await next();
  });

  app.route('/api/auth', authRoutes);
  // Public, but checked by its own shared secret (see routes/documenso.ts).
  app.route('/api/webhooks', documensoWebhookRoutes);
  app.route('/api/webhooks', calcomWebhookRoutes);
  app.route('/api/webhooks', tallyWebhookRoutes);
  // Public website intake, checked by origin, Turnstile and a honeypot (routes/leads.ts).
  app.route('/api/public', leadRoutes);
  // Called by the Claude connector Worker only, checked by a shared secret (routes/connector.ts).
  app.route('/api/connector', connectorRoutes);

  const protectedApi = new Hono<AppEnv>();
  protectedApi.use('*', requireSession);
  protectedApi.route('/me', meRoutes);
  protectedApi.route('/me', clientStepsRoutes);
  protectedApi.route('/me', fileRoutes.client);
  protectedApi.route('/admin', fileRoutes.admin);
  protectedApi.route('/me', actionRoutes.client);
  protectedApi.route('/admin', actionRoutes.admin);
  protectedApi.route('/me', deliverableRoutes.client);
  protectedApi.route('/admin', deliverableRoutes.admin);
  protectedApi.route('/me', invoiceRoutes.client);
  protectedApi.route('/admin', invoiceRoutes.admin);
  protectedApi.route('/me', requirementRoutes.client);
  protectedApi.route('/admin', requirementRoutes.admin);
  protectedApi.route('/me', weeklyUpdateRoutes.client);
  protectedApi.route('/admin', weeklyUpdateRoutes.admin);
  protectedApi.route('/admin', draftRoutes.admin);
  protectedApi.route('/admin', outreachRoutes.admin);
  protectedApi.route('/admin', connectorAdminRoutes);
  protectedApi.route('/me', notificationRoutes.client);
  protectedApi.route('/me', problemReportRoutes.client);
  protectedApi.route('/admin', notificationRoutes.admin);
  protectedApi.route('/admin', inboxRoutes.admin);
  protectedApi.route('/admin', approvalsExportRoutes.admin);
  protectedApi.route('/admin', reportRoutes.admin);
  protectedApi.route('/admin', marketingRoutes.admin);
  protectedApi.route('/admin', automationRoutes.admin);
  protectedApi.route('/admin', projectsOverviewRoutes.admin);
  protectedApi.route('/admin', booksRoutes.admin);
  protectedApi.route('/admin', aiStartRoutes.admin);
  protectedApi.route('/admin', gmailStatusRoutes.admin);
  protectedApi.route('/admin', mailRoutes.admin);
  protectedApi.route('/admin', quickActionRoutes.admin);
  protectedApi.route('/admin', adminRoutes);
  protectedApi.route('/admin', adminConsoleRoutes);
  protectedApi.route('/me', templateRoutes.client);
  protectedApi.route('/admin', templateRoutes.admin);
  protectedApi.route('/admin', crmRoutes);
  protectedApi.route('/admin/team', teamRoutes);
  protectedApi.route('/admin/calendar', calendarRoutes);
  app.route('/api', protectedApi);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    // Log the kind of failure only: no emails, codes, tokens or request bodies.
    // A missing Worker variable is logged by name (names are not secret).
    if (err instanceof ConfigError) console.error('api error: config', err.variable);
    else console.error('api error:', err instanceof Error ? err.name : 'unknown');
    return c.json({ error: 'server_error' }, 500);
  });

  return app;
}
