import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAutomations } from '../src/lib/automations';
import { runDailyBrief } from '../src/lib/dailyBrief';
import { dailyBriefEmail } from '../src/lib/mailer';
import { DbError } from '../src/lib/db';
import { FakeMailer, setup, testSite } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// More Automations (migrations 0087, 0088): file uploaded, step overdue, client message, stage completed; the
// change-stage and add-steps actions; once-only on repeated runs; the daily brief. Real migrations, in-memory Postgres.
const apply = vi.hoisted(() => ({ fn: null as null | ((...a: unknown[]) => Promise<unknown>) }));
vi.mock('../src/lib/automationTemplates', async (orig) => {
  const m = await orig<typeof import('../src/lib/automationTemplates')>();
  return { ...m, applyTemplateToProject: (...a: Parameters<typeof m.applyTemplateToProject>) => (apply.fn ? apply.fn(...a) : m.applyTemplateToProject(...a)) };
});

const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal2` });
const admin = as(owner);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A Tuesday at 10:00 US Eastern within the next week (inside the send window). */
function tuesday10(): Date {
  for (let i = 0; i < 8; i++) {
    const d = new Date(Date.now() + i * DAY);
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);
    for (const hourUtc of [14, 15]) {
      const t = new Date(`${ymd}T${hourUtc}:00:00Z`);
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(t);
      if (parts.find((x) => x.type === 'weekday')!.value === 'Tue' && parts.find((x) => x.type === 'hour')!.value === '10' && t.getTime() - Date.now() >= 12 * HOUR) return t;
    }
  }
  throw new Error('no Tuesday found');
}
const TUE = tuesday10();
const at = (ms: number) => new Date(TUE.getTime() + ms);

let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
let mailer: FakeMailer;
const deps = (when: Date) => ({ ...ctx.deps, mailer, now: () => when });
const json = async (res: Response) => (await res.json()) as any;
const save = (body: unknown, headers = admin) => ctx.post('/api/admin/automations/rules', body, headers);
const overview = async () => json(await ctx.call('/api/admin/automations', { headers: admin }));

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  mailer = new FakeMailer();
  apply.fn = null;
  ctx = setup({ db, mailer });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

/** A client with one person and one project in onboarding. */
async function client(name: string) {
  const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle, people_limit) values ($1, 'client', 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [org, `${name.toLowerCase()}@client.example`, `${name} Person`])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, approver_person_id) values ($1, $2, $3) returning id`, [org, `${name} course`, person])).rows[0]!.id;
  return { org, person, project, email: `${name.toLowerCase()}@client.example` };
}
const step = async (project: string, n: number, over: { dueAt?: Date; forWhom?: string } = {}) =>
  (await pg.query<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, sort_order, due_at) values ($1, 'acknowledge', $2, $3, $4, $5) returning id`,
    [project, over.forWhom ?? 'client_team', `Step ${n}`, n, over.dueAt?.toISOString() ?? null])).rows[0]!.id;
const done = (stepId: string) => pg.query(`update portal.steps set status = 'done', completed_by_admin = $2, completed_at = now() where id = $1`, [stepId, OWNER]);
const events = async () => (await pg.query<{ kind: string }>(`select kind from portal.automation_events order by seq`)).rows.map((r) => r.kind);
const queue = async () => (await pg.query<{ state: string; run_key: string }>(`select state, run_key from portal.automation_queue order by created_at`)).rows;
const logRows = async () => (await overview()).log as any[];
const templateId = async (name: string) => (await overview()).templates.find((t: any) => t.name === name).id as string;

/** Create a rule through the API and switch it on. */
async function ruleOn(body: Record<string, unknown>) {
  const r = await save({ waitDays: 0, ...body });
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(201);
  const created = (await json(r)).rules.at(-1);
  await ctx.post(`/api/admin/automations/rules/${created.id}/enabled`, { enabled: true }, admin);
  return created.id as string;
}

describe('new events', () => {
  it('records a file a client uploaded (once it is ready), a client message and a finished stage; not the owner’s own files or messages', async () => {
    const c = await client('Harbor');
    const doc = (by: string, uploader: string, folder: string) =>
      pg.query(`insert into portal.documents (organization_id, project_id, folder, display_name, r2_key, size_bytes, content_type, status, ${uploader}) values ($1, $2, $3, 'a.pdf', gen_random_uuid()::text, 10, 'application/pdf', 'pending', $4)`, [c.org, c.project, folder, by]);
    await doc(c.person, 'uploaded_by_person', 'from_client');
    expect(await events()).toEqual([]); // not ready yet
    await pg.query(`update portal.documents set status = 'ready', ready_at = now()`);
    await doc(OWNER, 'uploaded_by_admin', 'from_owner');
    await pg.query(`update portal.documents set status = 'ready', ready_at = now() where folder = 'from_owner'`);
    expect(await events()).toEqual(['file_uploaded']);
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Hello')`, [c.org, c.project, c.person]);
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_admin_id, body) values ($1, $2, $3, 'Hi')`, [c.org, c.project, OWNER]);
    expect(await events()).toEqual(['file_uploaded', 'client_message']);
    const a = await step(c.project, 1);
    const b = await step(c.project, 2);
    await done(a);
    expect(await events()).toEqual(['file_uploaded', 'client_message', 'step_done']); // one step is still open
    await done(b);
    expect(await events()).toEqual(['file_uploaded', 'client_message', 'step_done', 'step_done', 'stage_completed']);
  });
});

describe('once only', () => {
  it('a file upload makes one task per rule and file; running the schedule again and again adds nothing', async () => {
    const c = await client('Harbor');
    await ruleOn({ name: 'File task', trigger: 'file_uploaded', action: 'create_task', taskTitle: 'Look at the new file from {organization}' });
    const upload = () => pg.query(`insert into portal.documents (organization_id, project_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_person, ready_at) values ($1, $2, 'from_client', 'a.pdf', gen_random_uuid()::text, 10, 'application/pdf', 'ready', $3, now())`, [c.org, c.project, c.person]);
    await upload();
    for (let i = 0; i < 3; i++) await runAutomations(deps(at(i * 5 * 60_000)));
    const tasks = async () => (await pg.query<{ title: string }>(`select title from portal.crm_tasks`)).rows.map((r) => r.title);
    expect(await tasks()).toEqual(['Look at the new file from Harbor']);
    await upload(); // a second file is a second item
    await runAutomations(deps(at(HOUR)));
    expect(await tasks()).toHaveLength(2);
    expect((await queue()).every((q) => q.run_key.startsWith('item:'))).toBe(true);
  });

  it('a step nudge email goes once per step: two runs of the schedule send one; calm words; follows the timing row', async () => {
    const c = await client('Harbor');
    const tpl = await templateId('Gentle nudge about a waiting step');
    const s = await step(c.project, 1, { dueAt: at(-3 * DAY) });
    await ruleOn({ name: 'Nudge', trigger: 'step_overdue', action: 'send_email', templateId: tpl });
    expect((await overview()).rules.find((r: any) => r.trigger === 'step_overdue')).toMatchObject({ timingKey: 'step_nudge', waitDays: 2 });
    expect(await runAutomations(deps(at(0)))).toBe(1);
    expect(await runAutomations(deps(at(5 * 60_000)))).toBe(0);
    expect(mailer.automations).toHaveLength(1);
    expect(mailer.automations[0]!.to).toBe(c.email);
    expect(`${mailer.automations[0]!.subject} ${mailer.automations[0]!.body}`).not.toMatch(/overdue|missing|late|urgent/i);
    // the same step, even after it is rescheduled: never a second nudge
    await pg.query(`update portal.steps set due_at = $2 where id = $1`, [s, at(-1 * DAY).toISOString()]);
    await runAutomations(deps(at(HOUR)));
    await runAutomations(deps(at(2 * DAY)));
    expect(mailer.automations).toHaveLength(1);
    expect((await queue()).filter((q) => q.state === 'done')).toHaveLength(1);
  });

  it('two overlapping runs of the schedule still send one', async () => {
    const c = await client('Harbor');
    await step(c.project, 1, { dueAt: at(-3 * DAY) });
    await ruleOn({ name: 'Nudge', trigger: 'step_overdue', action: 'send_email', templateId: await templateId('Gentle nudge about a waiting step') });
    const [a, b] = await Promise.all([runAutomations(deps(at(0))), runAutomations(deps(at(0)))]);
    expect(a + b).toBe(1);
    expect(mailer.automations).toHaveLength(1);
  });

  it('a step that is not waiting on the client, or is not yet late by the nudge days, or is done, is left alone', async () => {
    const c = await client('Harbor');
    await step(c.project, 1, { dueAt: at(-DAY) }); // 1 day late, the nudge is after 2
    await step(c.project, 2, { dueAt: at(-3 * DAY), forWhom: 'owner' });
    const done3 = await step(c.project, 3, { dueAt: at(-3 * DAY) });
    await done(done3);
    await step(c.project, 4, { dueAt: at(-40 * DAY) }); // an old backlog is not nudged
    await ruleOn({ name: 'Nudge', trigger: 'step_overdue', action: 'send_email', templateId: await templateId('Gentle nudge about a waiting step') });
    expect(await runAutomations(deps(at(0)))).toBe(0);
    expect(await events()).toEqual(['step_done']);
  });

  it('a contact set to no follow-up for the nudge is not nudged (no event is recorded for them), others still are', async () => {
    const c = await client('Harbor');
    await step(c.project, 1, { dueAt: at(-3 * DAY) });
    await ruleOn({ name: 'Nudge', trigger: 'step_overdue', action: 'send_email', templateId: await templateId('Gentle nudge about a waiting step') });
    await ctx.call(`/api/admin/clients/${c.org}/follow-up/step_nudge`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'none' }) });
    await runAutomations(deps(at(0)));
    expect(mailer.automations).toHaveLength(0);
    expect(await events()).toEqual([]);
    const d = await client('Delta');
    await step(d.project, 1, { dueAt: at(-3 * DAY) });
    await runAutomations(deps(at(HOUR)));
    expect(mailer.automations.map((m) => m.to)).toEqual([d.email]);
  });

  it('a client message creates one task; the step list of the nudge stays silent when the contact has asked not to be contacted', async () => {
    const c = await client('Harbor');
    await ruleOn({ name: 'Msg task', trigger: 'client_message', action: 'create_task', taskTitle: 'Answer {organization}' });
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Secret <b>text</b>')`, [c.org, c.project, c.person]);
    await runAutomations(deps(at(0)));
    await runAutomations(deps(at(HOUR)));
    expect((await pg.query<{ title: string }>(`select title from portal.crm_tasks`)).rows).toEqual([{ title: 'Answer Harbor' }]);
    expect(JSON.stringify(await logRows())).not.toContain('Secret');
    await pg.query(`update portal.organizations set do_not_contact = true where id = $1`, [c.org]);
    await ruleOn({ name: 'Msg mail', trigger: 'client_message', action: 'send_email', templateId: await templateId('Gentle nudge about a waiting step') });
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Again')`, [c.org, c.project, c.person]);
    await runAutomations(deps(at(2 * HOUR)));
    expect(mailer.automations).toHaveLength(0);
  });
});

describe('actions on the project', () => {
  it('change stage: when the last step of onboarding is done, the project moves to the Project stage, once', async () => {
    const c = await client('Harbor');
    const a = await step(c.project, 1);
    await ruleOn({ name: 'Next stage', trigger: 'stage_completed', action: 'change_stage', actionConfig: { phase: 'project' } });
    await done(a);
    await runAutomations(deps(at(0)));
    await runAutomations(deps(at(HOUR)));
    expect((await pg.query<{ phase: string }>(`select phase from portal.projects where id = $1`, [c.project])).rows[0]!.phase).toBe('project');
    expect((await logRows()).map((l) => l.result)).toEqual(['stage_changed']);
    expect((await pg.query(`select 1 from portal.deliverables where project_id = $1`, [c.project])).rows).toHaveLength(1); // same function as the button
  });

  it('change stage never forces it: with steps still open, or in the wrong stage, the run log says why and nothing moves', async () => {
    const c = await client('Harbor');
    await step(c.project, 1);
    await ruleOn({ name: 'Next stage', trigger: 'client_message', action: 'change_stage', actionConfig: { phase: 'project' } });
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Hello')`, [c.org, c.project, c.person]);
    await runAutomations(deps(at(0)));
    expect((await pg.query<{ phase: string }>(`select phase from portal.projects where id = $1`, [c.project])).rows[0]!.phase).toBe('onboarding');
    expect((await logRows()).map((l) => [l.result, l.reason])).toEqual([['skipped', 'steps_open']]);
  });

  it('only a real stage and a real step list are accepted', async () => {
    const tpl = (await pg.query<{ id: string }>(`select id from portal.step_templates limit 1`)).rows[0]!.id;
    const base = { name: 'x', trigger: 'stage_completed' };
    expect((await save({ ...base, action: 'change_stage', actionConfig: { phase: 'closed' } })).status).toBe(400);
    expect((await save({ ...base, action: 'change_stage' })).status).toBe(400);
    expect((await save({ ...base, action: 'add_steps_from_template', actionConfig: { templateId: '00000000-0000-4000-8000-0000000000ff' } })).status).toBeGreaterThanOrEqual(400);
    expect((await save({ ...base, action: 'add_steps_from_template' })).status).toBe(400);
    const ok = await save({ ...base, action: 'add_steps_from_template', actionConfig: { templateId: tpl } });
    expect(ok.status).toBe(201);
    expect((await json(ok)).rules.at(-1)).toMatchObject({ action: 'add_steps_from_template', actionConfig: { templateId: tpl }, enabled: false });
    expect((await save({ ...base, action: 'change_stage', actionConfig: { phase: 'project' } }, as(assistant))).status).toBe(403);
  });

  it('add steps from a template: until the real function is wired, it refuses clearly, is logged once as not available, and is not retried', async () => {
    const c = await client('Harbor');
    const tpl = (await pg.query<{ id: string }>(`select id from portal.step_templates limit 1`)).rows[0]!.id;
    await ruleOn({ name: 'Add steps', trigger: 'client_message', action: 'add_steps_from_template', actionConfig: { templateId: tpl } });
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Hello')`, [c.org, c.project, c.person]);
    await runAutomations(deps(at(0)));
    await runAutomations(deps(at(HOUR)));
    expect((await logRows()).map((l) => [l.result, l.reason])).toEqual([['failed', 'not_available']]);
    expect((await queue()).map((q) => q.state)).toEqual(['gave_up']);
  });

  it('add steps from a template: once the function exists it is called once per rule and event with the project and the list', async () => {
    const c = await client('Harbor');
    const tpl = (await pg.query<{ id: string }>(`select id from portal.step_templates limit 1`)).rows[0]!.id;
    const calls: unknown[] = [];
    apply.fn = async (_d, input) => { calls.push(input); return { added: 3 }; };
    await ruleOn({ name: 'Add steps', trigger: 'client_message', action: 'add_steps_from_template', actionConfig: { templateId: tpl } });
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'Hello')`, [c.org, c.project, c.person]);
    await runAutomations(deps(at(0)));
    await runAutomations(deps(at(HOUR)));
    expect(calls).toEqual([{ projectId: c.project, templateId: tpl }]);
    expect((await logRows()).map((l) => l.result)).toEqual(['steps_added']);
  });
});

describe('daily brief', () => {
  const brief = async (headers = admin) => json(await ctx.call('/api/admin/daily-brief', { headers }));
  const set = (emailOn: boolean, headers = admin) => ctx.post('/api/admin/daily-brief', { emailOn }, headers);

  async function someWork(base: Date = at(0)) {
    const c = await client('Harbor');
    await pg.query(`update portal.organizations set lifecycle = 'client' where id = $1`, [c.org]);
    await step(c.project, 1, { dueAt: new Date(base.getTime() + 2 * DAY) }); // waiting on the client, due soon
    await step(c.project, 2, { forWhom: 'owner' }); // waiting on the owner
    await pg.query(`insert into portal.crm_tasks (organization_id, title, due_on) values ($1, 'Call the printer', '2000-01-01')`, [c.org]);
    await pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body) values ($1, $2, $3, 'A private question')`, [c.org, c.project, c.person]);
    return c;
  }

  it('is Off by default; staff read the card, only the owner switches the email; a client gets nothing', async () => {
    await someWork(ctx.now());
    const b = await brief();
    expect(b.emailOn).toBe(false);
    expect(b.brief.waitingOnYou.tasks).toMatchObject({ count: 1, items: [{ title: 'Call the printer', organization: 'Harbor' }] });
    expect(b.brief.waitingOnYou.steps.count).toBe(1);
    expect(b.brief.waitingOnYou.messages).toMatchObject({ count: 1, items: [{ organization: 'Harbor' }] });
    expect(b.brief.waitingOnClients.steps.count).toBe(1);
    expect(b.brief.dueSoon.steps.count).toBe(1);
    expect(JSON.stringify(b)).not.toContain('private question');
    expect((await brief(as(assistant))).emailOn).toBe(false);
    expect((await set(true, as(assistant))).status).toBe(403);
    const e = await db.rpc('admin_set_daily_brief', { adminId: ASSISTANT, emailOn: true }).then(() => null, (x) => x);
    expect((e as DbError).reason).toBe('not_owner');
    expect((await ctx.call('/api/admin/daily-brief')).status).toBe(401);
    ctx.directory.people.push({ id: '00000000-0000-4000-8000-0000000000aa', organizationId: '00000000-0000-4000-8000-0000000000bb', authUserId: 'user-c', email: 'c@client.example', displayName: 'C' });
    expect((await ctx.call('/api/admin/daily-brief', { headers: as('c') })).status).toBe(403);
    expect((await set(true)).status).toBe(200);
    expect((await brief()).emailOn).toBe(true);
  });

  it('sends nothing while Off; once On it sends one email a weekday, to the address in the config only, and never twice', async () => {
    await someWork();
    expect(await runDailyBrief(deps(at(0)))).toBe(0);
    await set(true);
    expect(await runDailyBrief(deps(at(-4 * HOUR)))).toBe(0); // 6:00 Eastern: too early
    expect(await runDailyBrief(deps(at(0)))).toBe(1);
    expect(await runDailyBrief(deps(at(5 * 60_000)))).toBe(0);
    expect(await runDailyBrief(deps(at(HOUR)))).toBe(0);
    expect(mailer.dailyBriefs).toHaveLength(1);
    expect(mailer.dailyBriefs[0]!.to).toBe(testSite.contactEmail);
    expect(mailer.dailyBriefs[0]!.idempotencyKey).toMatch(/^daily-brief-\d{4}-\d{2}-\d{2}$/);
    expect(mailer.automations).toHaveLength(0);
    expect(mailer.notices).toHaveLength(0);
    // the next weekday sends again
    const next = at(DAY); // Wednesday 10:00
    expect(await runDailyBrief(deps(next))).toBe(1);
    // the weekend does not
    const sat = at(4 * DAY);
    expect(await runDailyBrief(deps(sat))).toBe(0);
    await set(false);
    expect(await runDailyBrief(deps(at(7 * DAY)))).toBe(0);
  });

  it('a failed send is tried again on the next run, at most 3 times that day', async () => {
    await someWork();
    await set(true);
    mailer.failFor.add(testSite.contactEmail);
    for (let i = 0; i < 5; i++) expect(await runDailyBrief(deps(at(i * 5 * 60_000)))).toBe(0);
    mailer.failFor.clear();
    expect(await runDailyBrief(deps(at(HOUR)))).toBe(0); // gave up for today
    expect(await runDailyBrief(deps(at(DAY)))).toBe(1); // tomorrow it works
  });

  it('without a mailer nothing is claimed; the email shows names and titles only, escaped, and calm', async () => {
    await someWork();
    await set(true);
    expect(await runDailyBrief({ ...ctx.deps, mailer: null, now: () => at(0) })).toBe(0);
    expect(await runDailyBrief(deps(at(0)))).toBe(1);
    const mail = dailyBriefEmail(mailer.dailyBriefs[0]!, { portalUrl: 'https://p.test', hubUrl: 'https://h.test', brandName: 'Studio', ownerName: 'R', ownerTitle: 'F', contactEmail: 'o@x.test' });
    expect(mail.text).toContain('Call the printer (Harbor)');
    expect(mail.text).toContain('https://h.test/admin/today');
    expect(mail.text + mail.html).not.toMatch(/private question|overdue|missing/i);
    const tricky = dailyBriefEmail({ ...mailer.dailyBriefs[0]!, brief: { ...mailer.dailyBriefs[0]!.brief, dueSoon: { ...mailer.dailyBriefs[0]!.brief.dueSoon, calls: { count: 1, items: [{ title: '<script>x</script>', organization: null, at: null }] } } } }, { portalUrl: 'https://p.test', brandName: 'Studio', ownerName: 'R', ownerTitle: 'F', contactEmail: 'o@x.test' });
    expect(tricky.html).not.toContain('<script>');
  });

  it('the new functions only change the one settings row, with WHERE clauses', async () => {
    const { readFileSync } = await import('node:fs');
    for (const f of ['0087_automation_triggers_actions.sql', '0088_daily_brief.sql']) {
      const sql = readFileSync(new URL(`../supabase/migrations/${f}`, import.meta.url), 'utf8').replace(/--[^\n]*/g, '');
      for (const u of sql.match(/\bupdate\s+portal\.\w+\s+set[^;]*;/gi) ?? []) expect(u, `${f}: ${u}`).toMatch(/\bwhere\b/i);
    }
  });
});
