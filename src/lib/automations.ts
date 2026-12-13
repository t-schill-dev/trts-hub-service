import type { Deps } from '../app';
import { applyTemplateToProject, TemplatesNotAvailableError } from './automationTemplates';
import { DbError } from './db';
import { planRuns, type EventFacts, type RuleFacts } from './automationRules';

// Automations run from the Worker's 5-minute schedule, like reminders. Without a mailer (RESEND_API_KEY not
// set) nothing is pulled, claimed or marked, so nothing is lost and nothing is sent.
// 1. pull the new events and the rules that are on; 2. the pure function decides; 3. the database queues the
// work (once, by unique key) and moves its cursor; 4. the database hands out what is due (weekdays 9:00 to
// 17:00 US Eastern only), does the tasks and owner notices itself, and returns the emails; 5. send, report back.

/** An email to send. An item without a kind is an email. */
interface DueEmail {
  kind?: undefined;
  id: string;
  toEmail: string;
  toName: string | null;
  organizationName: string;
  subject: string;
  body: string;
}

/** Add the steps of a step list to a project. The Worker does it because the step lists live in another feature. */
interface DueTemplate {
  kind: 'apply_template';
  id: string;
  projectId: string;
  templateId: string;
}

export async function runAutomations(deps: Deps): Promise<number> {
  if (!deps.mailer) return 0;
  const now = deps.now().toISOString();
  // Quiet Qualified and Proposal deals are noticed here, before the new events are read.
  await deps.db.rpc('automation_detect_quiet', { now });
  // Steps waiting on a client past their date (plus the nudge days), once per step.
  await deps.db.rpc('automation_detect_overdue', { now });
  const pulled = await deps.db.rpc<{ upToSeq: number; events: EventFacts[]; rules: RuleFacts[] }>('automation_pull', { now });
  if (pulled.upToSeq > 0) {
    const plan = planRuns(pulled.rules, pulled.events);
    try {
      await deps.db.rpc('automation_enqueue', { ...plan, upToSeq: pulled.upToSeq, now });
    } catch (err) {
      // Counts only, never contents: helps find which input the database refuses.
      console.error(
        `automation_enqueue input: rules ${pulled.rules.length}, events ${pulled.events.length}, items ${plan.items.length}, skipped ${plan.skipped.length}, upToSeq ${pulled.upToSeq}`,
      );
      throw err;
    }
  }
  const due = await deps.db.rpc<(DueEmail | DueTemplate)[]>('automation_due', { now });
  let sent = 0;
  for (const m of due) {
    if (m.kind === 'apply_template') {
      let ok = false;
      let permanent = false;
      try {
        await applyTemplateToProject(deps, { projectId: m.projectId, templateId: m.templateId });
        ok = true;
      } catch (err) {
        permanent = err instanceof TemplatesNotAvailableError || err instanceof DbError;
        console.error(permanent ? 'automation: template steps refused' : 'automation: adding steps failed');
      }
      await deps.db.rpc('automation_result', { queueId: m.id, sent: ok, permanent, reason: permanent ? 'not_available' : undefined, now });
      continue;
    }
    let ok = false;
    try {
      await deps.mailer.sendAutomation({
        to: m.toEmail,
        toName: m.toName,
        organizationName: m.organizationName,
        subject: m.subject,
        body: m.body,
        idempotencyKey: `automation-${m.id}`,
      });
      ok = true;
      sent += 1;
    } catch {
      // Status only, never the address.
      console.error('automation email failed');
    }
    await deps.db.rpc('automation_result', { queueId: m.id, sent: ok, now });
  }
  return sent;
}
