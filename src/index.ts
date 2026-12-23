import { claudeWriter } from './lib/outreach';
import { anthropicClient } from './lib/aiStart';
import { createApp, type Deps } from './app';
import type { Bindings } from './env';
import { activeGmail } from './lib/gmailOauth';
import { runTeamAlerts } from './lib/teamAlerts';
import { loadConfig } from './config';
import { SupabaseRestDirectory } from './lib/directory';
import { SupabaseAuthClient } from './lib/supabaseAuth';
import { createTokenVerifier } from './lib/tokens';
import { SupabaseRestDb } from './lib/db';
import { R2Storage } from './lib/storage';
import { runNotificationEmails, runReminders } from './lib/notifications';
import { runAutomations } from './lib/automations';
import { runDailyBrief } from './lib/dailyBrief';
import { runWeeklyDrafts } from './lib/weeklyDrafts';
import { runFileExpiry } from './lib/fileExpiry';
import { booksGetFromEnv, runPaymentMatch } from './lib/paymentMatch';
import { runMailSync } from './lib/gmailSync';
import { ResendMailer } from './lib/mailer';
import { keepAwakeOutcome } from './lib/keepAwake';
import { JOB_IDLE, JobFailed, runJobs } from './lib/jobHealth';

// One verifier per Worker instance so the signing keys are cached.
let verifier: ReturnType<typeof createTokenVerifier> | undefined;

/** Names (never values) of the storage settings that are not set, for the logs. */
function missingStorageSettings(env: Bindings): string[] {
  const wanted = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ACCOUNT_ID', 'R2_FILES_BUCKET'] as const;
  return wanted.filter((k) => !env[k]);
}

function getDeps(env: Bindings): Deps {
  const cfg = loadConfig(env);
  const missing = missingStorageSettings(env);
  if (missing.length && env.ENVIRONMENT !== 'local') console.warn(`File storage is off: missing ${missing.join(', ')} (environment ${env.ENVIRONMENT})`);
  verifier ??= createTokenVerifier(cfg.supabaseUrl);
  return {
    auth: new SupabaseAuthClient(cfg.supabaseUrl, env.SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_KEY, cfg.brandName),
    directory: new SupabaseRestDirectory(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    db: new SupabaseRestDb(cfg.supabaseUrl, env.SUPABASE_SERVICE_KEY),
    mailer: env.RESEND_API_KEY ? new ResendMailer(env.RESEND_API_KEY, cfg.mailFrom, cfg) : null,
    verifyToken: verifier,
    storage:
      env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ACCOUNT_ID && env.R2_FILES_BUCKET
        ? new R2Storage({
            accountId: env.R2_ACCOUNT_ID,
            bucket: env.R2_FILES_BUCKET,
            accessKeyId: env.R2_ACCESS_KEY_ID,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY,
          })
        : null,
    now: () => new Date(),
    site: cfg,
    outreachWriter: env.ANTHROPIC_API_KEY ? claudeWriter({ anthropicKey: env.ANTHROPIC_API_KEY, firecrawlKey: env.FIRECRAWL_API_KEY }) : undefined,
    outreachResearchOn: !!env.ANTHROPIC_API_KEY,
    ai: env.ANTHROPIC_API_KEY ? anthropicClient(env.ANTHROPIC_API_KEY) : null,
  };
}

const app = createApp(getDeps);

export default {
  fetch: app.fetch,
  // Every few minutes: email staff about team messages left unread (wrangler.jsonc "triggers").
  scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    const deps = getDeps(env);
    // Each job is run and noted by runJobs: a job that throws is flagged on Today and emailed to the owner (once a day).
    ctx.waitUntil(
      runJobs(deps, [
        { key: 'team_alerts', run: () => runTeamAlerts(deps) },
        { key: 'file_expiry', run: () => runFileExpiry(deps) },
        // Reads new mail from the Workspace mailbox into the hub (read-only). Idle where no GMAIL binding exists.
        { key: 'mail_sync', run: async () => runMailSync(deps.db, await activeGmail(env, deps.db), deps.now()) },
        { key: 'notification_emails', run: () => runNotificationEmails(deps) },
        { key: 'reminders', run: () => runReminders(deps) },
        { key: 'automations', run: () => runAutomations(deps) },
        // From 7:00 US Eastern on weekdays, once a day, only when the owner has it On.
        { key: 'daily_brief', run: () => runDailyBrief(deps) },
        // Fridays from 12:00 US Eastern: staff-only weekly update drafts. Nothing is sent.
        { key: 'weekly_drafts', run: () => runWeeklyDrafts(deps) },
        // Once an hour: compare unpaid invoices with money that arrived in Books. Suggestions only; idle without Books.
        { key: 'payment_match', run: async () => (deps.now().getUTCMinutes() < 5 ? runPaymentMatch(deps, booksGetFromEnv(env)) : JOB_IDLE) },
        // Once a day: one small request so the Free Supabase project is not paused.
        {
          key: 'keep_awake',
          run: async () => {
            const o = await keepAwakeOutcome(env, new Date());
            if (!o.ran) return JOB_IDLE;
            if (!o.ok) throw new JobFailed(o.reason);
          },
        },
      ]),
    );
  },
};
