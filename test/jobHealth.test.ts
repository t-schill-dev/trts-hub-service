import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { JOB_IDLE, JobFailed, runJobs } from '../src/lib/jobHealth';
import { DbError } from '../src/lib/db';
import { jobAlertEmail } from '../src/lib/mailer';
import { keepAwakeOutcome } from '../src/lib/keepAwake';
import { FakeMailer, setup, testSite } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// A2 (migration 0090): scheduled job failures are recorded, flagged on Today, and emailed once a day per job.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal2` });
const HOUR = 3_600_000;
const T0 = new Date('2026-12-07T15:00:00Z'); // a Monday, 10:00 Eastern

let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;
let at = T0;
const deps = () => ({ ...ctx.deps, mailer, now: () => at });
const ok = async () => 1;
const boom = async () => {
  throw new Error('secret client text in an error message');
};
const flags = async (who = owner) => (await (await ctx.call('/api/admin/job-flags', { headers: as(who) })).json()) as any;

beforeEach(async () => {
  pg = await freshDatabase();
  at = T0;
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  mailer = new FakeMailer();
  ctx = setup({ db: new PgDb(pg), mailer });
  ctx.deps.now = () => at; // the routes read the same clock as the jobs
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('recording a tick', () => {
  it('a job that works is not flagged; one that throws is, with a reason code and never the error text', async () => {
    await runJobs(deps(), [{ key: 'reminders', run: ok }, { key: 'automations', run: boom }]);
    const f = await flags();
    expect(f.flags).toHaveLength(1);
    expect(f.flags[0]).toMatchObject({ job: 'automations', kind: 'failed', reason: 'error', failuresInRow: 1, running: false });
    expect(JSON.stringify(await pg.query(`select * from portal.job_status`))).not.toContain('secret client text');
  });

  it('keeps a short reason from the database or a job, and counts failures in a row', async () => {
    const refused = async () => { throw new DbError('invalid_input'); };
    await runJobs(deps(), [{ key: 'file_expiry', run: refused }, { key: 'keep_awake', run: async () => { throw new JobFailed('status_503'); } }]);
    at = new Date(at.getTime() + 5 * 60_000);
    await runJobs(deps(), [{ key: 'file_expiry', run: refused }]);
    const f = (await flags()).flags;
    expect(f.find((x: any) => x.job === 'file_expiry')).toMatchObject({ reason: 'invalid_input', failuresInRow: 2 });
    expect(f.find((x: any) => x.job === 'keep_awake')).toMatchObject({ reason: 'status_503', failuresInRow: 1 });
  });

  it('a job that is not due (idle) is not reported at all', async () => {
    await runJobs(deps(), [{ key: 'keep_awake', run: async () => JOB_IDLE }]);
    expect((await pg.query(`select count(*)::int as n from portal.job_status`)).rows[0]).toMatchObject({ n: 0 });
  });

  it('a failure stays flagged after the job recovers (so it is seen), shows that it is running again, and Got it clears it', async () => {
    await runJobs(deps(), [{ key: 'reminders', run: boom }]);
    at = new Date(at.getTime() + 5 * 60_000);
    await runJobs(deps(), [{ key: 'reminders', run: ok }]);
    let f = (await flags()).flags;
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ job: 'reminders', kind: 'failed', running: true, failuresInRow: 0 });
    at = new Date(at.getTime() + 60_000);
    const res = await ctx.post('/api/admin/job-flags/reminders/ack', {}, as(assistant)); // any staff member
    expect(res.status).toBe(200);
    expect((await res.json() as any).flags).toEqual([]);
    // failing again flags it again
    at = new Date(at.getTime() + 5 * 60_000);
    await runJobs(deps(), [{ key: 'reminders', run: boom }]);
    f = (await flags()).flags;
    expect(f[0]).toMatchObject({ job: 'reminders', kind: 'failed' });
  });

  it('a job that has gone quiet is flagged as silent and clears when it reports again', async () => {
    await runJobs(deps(), [{ key: 'automations', run: ok }, { key: 'keep_awake', run: ok }]);
    at = new Date(at.getTime() + 2 * HOUR);
    const f = (await flags()).flags;
    expect(f.map((x: any) => [x.job, x.kind])).toEqual([['automations', 'silent']]); // keep-awake runs once a day: 2 hours is fine
    await runJobs(deps(), [{ key: 'automations', run: ok }]);
    expect((await flags()).flags).toEqual([]);
    at = new Date(at.getTime() + 40 * HOUR);
    expect((await flags()).flags.map((x: any) => x.job).sort()).toEqual(['automations', 'keep_awake']);
  });

  it('writes a quiet success rarely, so the table is not rewritten every tick', async () => {
    await runJobs(deps(), [{ key: 'reminders', run: ok }]);
    const first = (await pg.query<{ updated_at: Date }>(`select updated_at from portal.job_status`)).rows[0]!.updated_at.getTime();
    at = new Date(at.getTime() + 5 * 60_000);
    await runJobs(deps(), [{ key: 'reminders', run: ok }]);
    expect((await pg.query<{ updated_at: Date }>(`select updated_at from portal.job_status`)).rows[0]!.updated_at.getTime()).toBe(first);
  });
});

describe('the daily email', () => {
  it('goes to the owner address once a day per failed job, however often the job fails', async () => {
    for (let i = 0; i < 4; i++) {
      await runJobs(deps(), [{ key: 'automations', run: boom }, { key: 'reminders', run: boom }]);
      at = new Date(at.getTime() + 5 * 60_000);
    }
    expect(mailer.jobAlerts.map((m) => m.job).sort()).toEqual(['automations', 'reminders']);
    expect(mailer.jobAlerts[0]).toMatchObject({ to: testSite.contactEmail, reason: 'error' });
    at = new Date(at.getTime() + 24 * HOUR);
    await runJobs(deps(), [{ key: 'automations', run: boom }]);
    expect(mailer.jobAlerts.filter((m) => m.job === 'automations')).toHaveLength(2); // the next day
  });

  it('sends nothing for a job that works, and nothing while the owner has the email switched off', async () => {
    await runJobs(deps(), [{ key: 'reminders', run: ok }]);
    expect(mailer.jobAlerts).toHaveLength(0);
    expect((await ctx.post('/api/admin/job-flags/email', { emailOn: false }, as(assistant))).status).toBe(403);
    const off = await ctx.post('/api/admin/job-flags/email', { emailOn: false }, as(owner));
    expect(((await off.json()) as any).emailOn).toBe(false);
    await runJobs(deps(), [{ key: 'automations', run: boom }]);
    expect(mailer.jobAlerts).toHaveLength(0);
    expect((await flags()).flags).toHaveLength(1); // the Today flag still shows
  });

  it('still emails when the database cannot be reached (paused), once a day by the idempotency key', async () => {
    const down = { rpc: async () => { throw new Error('paused'); } };
    await runJobs({ ...deps(), db: down }, [{ key: 'keep_awake', run: async () => { throw new JobFailed('no_answer'); } }]);
    expect(mailer.jobAlerts).toHaveLength(1);
    expect(mailer.jobAlerts[0]!.idempotencyKey).toBe('job-alert-keep_awake-2026-12-07');
  });

  it('a failing email does not stop the run or the record', async () => {
    mailer.failFor.add(testSite.contactEmail);
    const r = await runJobs(deps(), [{ key: 'automations', run: boom }]);
    expect(r).toEqual([{ job: 'automations', ok: false, reason: 'error' }]);
    expect((await flags()).flags).toHaveLength(1);
  });

  it('with no mailer the flag is recorded and nothing is sent', async () => {
    await runJobs({ ...deps(), mailer: null }, [{ key: 'automations', run: boom }]);
    expect((await flags()).flags).toHaveLength(1);
  });

  it('is plain, short and names the job; no client wording, no red', () => {
    const m = jobAlertEmail({ to: 'o@x.test', job: 'automations', reason: 'invalid_input', failuresInRow: 3, idempotencyKey: 'k' }, { portalUrl: 'https://portal.test', hubUrl: 'https://hub.test', brandName: 'TRTS', ownerName: 'Saige', ownerTitle: 'Founder', contactEmail: 'hello@x.test' } as never);
    expect(m.subject).toBe('A scheduled job needs a look: Automations');
    expect(m.text).toContain('Reason: invalid_input. Failed runs in a row: 3.');
    expect(m.text).toContain('https://hub.test/admin/today');
    expect(m.html).not.toMatch(/red|#f00|#c00/i);
  });
});

describe('access', () => {
  it('needs a staff sign-in to read, and refuses a bad job name', async () => {
    expect((await ctx.call('/api/admin/job-flags')).status).toBe(401);
    expect((await ctx.post('/api/admin/job-flags/Bad-Name/ack', {}, as(owner))).status).toBe(404);
    expect((await ctx.post('/api/admin/job-flags/unknown_job/ack', {}, as(owner))).status).toBe(404); // nothing recorded for it
  });
});

describe('keep-awake outcome', () => {
  const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_ANON_KEY: 'k' };
  it('tells apart not due, answered, and failed with a reason', async () => {
    expect(await keepAwakeOutcome(env, new Date('2026-12-07T12:00:00Z'), (() => { throw new Error('no'); }) as never)).toEqual({ ran: false });
    const good = async () => new Response('[]', { status: 200 });
    expect(await keepAwakeOutcome(env, new Date('2026-12-07T09:01:00Z'), good as never)).toEqual({ ran: true, ok: true });
    const paused = async () => new Response('paused', { status: 503 });
    expect(await keepAwakeOutcome(env, new Date('2026-12-07T09:01:00Z'), paused as never)).toEqual({ ran: true, ok: false, reason: 'status_503' });
    const down = async () => { throw new Error('network'); };
    expect(await keepAwakeOutcome(env, new Date('2026-12-07T09:01:00Z'), down as never)).toEqual({ ran: true, ok: false, reason: 'no_answer' });
  });
});
