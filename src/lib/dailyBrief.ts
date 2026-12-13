import type { Deps } from '../app';
import type { DailyBrief } from '../contract';

// The daily brief email: one a weekday from 7:00 US Eastern, to the owner's address in config/site.json, only while
// the owner has switched it On (Automations). Plain code, no AI, and it only reads. It runs from the same 5-minute
// schedule as everything else; the database hands the day out once (daily_brief_claim), and the Resend idempotency
// key is the day, so a retry cannot double-send. Without a mailer nothing is claimed.
export async function runDailyBrief(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now().toISOString();
  const claim = await deps.db.rpc<{ day: string; brief: DailyBrief } | null>('daily_brief_claim', { now });
  if (!claim) return 0;
  let sent = false;
  try {
    await deps.mailer.sendDailyBrief({ to: deps.site.contactEmail, brief: claim.brief, idempotencyKey: `daily-brief-${claim.day}` });
    sent = true;
  } catch {
    // Status only, never the address.
    console.error('daily brief failed');
  }
  await deps.db.rpc('daily_brief_result', { sent, now });
  return sent ? 1 : 0;
}
