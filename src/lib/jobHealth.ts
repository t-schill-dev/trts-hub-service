import type { Deps } from '../app';
import { DbError } from './db';

// Failure flag for the scheduled jobs (A2). The Worker's 5-minute schedule runs several jobs side by side. This
// wrapper runs them, notes which one threw, tells the database once per tick (job_report), and sends the owner at most
// one email a day per failed job. Today shows the flag. It records a short reason code only: never an error message,
// an address or anything a client wrote.
//
// A job that finds nothing to do is a success. A job that is not due yet (keep-awake outside its minute) returns
// JOB_IDLE and is not reported at all.

export const JOB_IDLE = Symbol('job idle');

/** Throw this to fail a job with a reason code of your own (letters, digits and underscores). */
export class JobFailed extends Error {
  constructor(public readonly reason: string) {
    super(`job failed: ${reason}`);
    this.name = 'JobFailed';
  }
}

export interface Job {
  key: string;
  run: () => Promise<unknown>;
}

interface Result {
  job: string;
  ok: boolean;
  reason?: string;
}

const clean = (s: string) => s.replace(/[^a-z0-9_]/g, '').slice(0, 60) || 'error';

/** A reason code that is safe to store: the refusal reason of the database, or a given code, or "error". */
export function reasonOf(err: unknown): string {
  if (err instanceof JobFailed) return clean(err.reason.toLowerCase());
  if (err instanceof DbError) return clean(err.reason.toLowerCase());
  return 'error';
}

/** Run every job at once, report, email. Never throws: a failure here must not stop the other schedule work. */
export async function runJobs(deps: Deps, jobs: Job[]): Promise<Result[]> {
  const settled = await Promise.all(
    jobs.map(async (j): Promise<Result | null> => {
      try {
        if ((await j.run()) === JOB_IDLE) return null;
        return { job: j.key, ok: true };
      } catch (err) {
        // The key and the reason code only.
        console.error(`scheduled job failed: ${j.key} (${reasonOf(err)})`);
        return { job: j.key, ok: false, reason: reasonOf(err) };
      }
    }),
  );
  const results = settled.filter((r): r is Result => r !== null);
  if (!results.length) return results;
  const now = deps.now().toISOString();
  let toEmail: { job: string; reason: string; day: string; failuresInRow: number }[];
  try {
    toEmail = (await deps.db.rpc<{ email: typeof toEmail }>('job_report', { results, now })).email;
  } catch {
    // The database itself may be down (paused). Say so by email anyway, once a day per job: the key is the day.
    toEmail = results.filter((r) => !r.ok).map((r) => ({ job: r.job, reason: r.reason ?? 'error', day: now.slice(0, 10), failuresInRow: 1 }));
    console.error('job report not saved: the database did not answer');
  }
  if (deps.mailer) {
    for (const m of toEmail) {
      try {
        await deps.mailer.sendJobAlert({ to: deps.site.contactEmail, job: m.job, reason: m.reason, failuresInRow: m.failuresInRow, idempotencyKey: `job-alert-${m.job}-${m.day}` });
      } catch {
        console.error('job alert email failed');
      }
    }
  }
  return results;
}
