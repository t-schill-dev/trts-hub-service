import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { runAutomations } from '../src/lib/automations';
import { FakeMailer, setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// A10 (migration 0091): two starter rules for steps waiting on a client, both Off. The staff reminder only tells the
// owner; the client email is the one rule that can reach a client, and it uses the calm starter email.
const OWNER = '00000000-0000-4000-8000-000000000001';
const owner = 'owner@trts.example';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const DAY = 86_400_000;
const NOW = new Date('2026-12-08T15:00:00Z'); // Tuesday 10:00 Eastern: inside the send window

let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;
const deps = (at = NOW) => ({ ...ctx.deps, mailer, now: () => at });
const overview = async () => (await (await ctx.call('/api/admin/automations', { headers: admin })).json()) as any;
const enable = (id: string) => ctx.post(`/api/admin/automations/rules/${id}/enabled`, { enabled: true }, admin);
const rule = async (name: string) => (await overview()).rules.find((r: any) => r.name === name);

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner')`, [OWNER, owner]);
  mailer = new FakeMailer();
  ctx = setup({ db: new PgDb(pg), mailer });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
});

async function lateStep() {
  const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle) values ('Harbor', 'client') returning id`)).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, 'harbor@client.example', 'Harbor P') returning id`, [org])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, 'Course', $2) returning id`, [org, person])).rows[0]!.id;
  await pg.query(`insert into portal.steps (project_id, type, for_whom, title, sort_order, due_at) values ($1, 'acknowledge', 'client_team', 'Send documents', 1, $2)`, [project, new Date(NOW.getTime() - 4 * DAY).toISOString()]);
  return org;
}

describe('starter rules for a step past its date', () => {
  it('both exist, both start Off, and follow the "step_nudge" timing row', async () => {
    const staff = await rule('Tell me when a client step has passed its date');
    const nudge = await rule('Gentle nudge about a waiting step');
    expect(staff).toMatchObject({ enabled: false, trigger: 'step_overdue', action: 'notify_owner', timingKey: 'step_nudge', waitDays: 2 });
    expect(nudge).toMatchObject({ enabled: false, trigger: 'step_overdue', action: 'send_email', timingKey: 'step_nudge', templateName: 'Gentle nudge about a waiting step' });
    expect((await overview()).rules.filter((r: any) => r.trigger === 'step_overdue' && r.enabled)).toEqual([]);
  });

  it('while both are Off nothing is recorded, notified or emailed, however often the schedule runs', async () => {
    await lateStep();
    for (let i = 0; i < 3; i++) await runAutomations(deps(new Date(NOW.getTime() + i * 5 * 60_000)));
    expect(mailer.automations).toHaveLength(0);
    expect((await pg.query(`select count(*)::int as n from portal.automation_events`)).rows[0]).toMatchObject({ n: 0 });
    expect((await pg.query(`select count(*)::int as n from portal.notifications`)).rows[0]).toMatchObject({ n: 0 });
  });

  it('switching on only the staff rule tells the owner once per step and sends the client nothing', async () => {
    await lateStep();
    await enable((await rule('Tell me when a client step has passed its date')).id);
    for (let i = 0; i < 3; i++) await runAutomations(deps(new Date(NOW.getTime() + i * 5 * 60_000)));
    expect(mailer.automations).toHaveLength(0);
    const n = (await pg.query<{ title: string; recipient_admin_id: string }>(`select title, recipient_admin_id from portal.notifications`)).rows;
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ recipient_admin_id: OWNER, title: 'Automation: Tell me when a client step has passed its date (Harbor)' });
  });

  it('the email rule, once the owner switches it on, sends one calm email per step', async () => {
    await lateStep();
    await enable((await rule('Gentle nudge about a waiting step')).id);
    await runAutomations(deps());
    await runAutomations(deps(new Date(NOW.getTime() + 5 * 60_000)));
    expect(mailer.automations).toHaveLength(1);
    expect(mailer.automations[0]!.to).toBe('harbor@client.example');
    expect(`${mailer.automations[0]!.subject} ${mailer.automations[0]!.body}`).not.toMatch(/overdue|missing|late|urgent|immediately|red/i);
  });

  it('is safe to run the migration twice: no duplicate rules', async () => {
    const sql = (await import('node:fs')).readFileSync(new URL('../supabase/migrations/0091_overdue_step_rules.sql', import.meta.url), 'utf8');
    await pg.exec(sql);
    expect((await overview()).rules.filter((r: any) => r.trigger === 'step_overdue')).toHaveLength(2);
  });
});
