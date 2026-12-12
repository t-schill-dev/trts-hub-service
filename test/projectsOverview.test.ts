import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Staff Projects overview: one read for every client project, with the five fixed milestones.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const asClient = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;

async function seed(name: string, opts: { status?: string; phase?: string; archived?: boolean } = {}) {
  const o = (await pg.query<{ id: string }>(
    `insert into portal.organizations (name, people_limit, status, archived_at) values ($1, 3, $2, $3) returning id`,
    [name, opts.status ?? 'active', opts.archived ? new Date().toISOString() : null],
  )).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, phase) values ($1, $2, $3) returning id`, [o, `${name} course`, opts.phase ?? 'onboarding'])).rows[0]!.id;
  return { org: o, project };
}
const step = (project: string, order: number, title: string, extra: { type?: string; slot?: string | null; status?: string; forWhom?: string } = {}) =>
  pg.query(
    `insert into portal.steps (project_id, type, for_whom, title, sort_order, link_slot, status, completed_at, completed_by_admin)
     values ($1, $2, $3, $4, $5, $6, $7, case when $7 = 'done' then now() end, case when $7 = 'done' and $2 <> 'info' then $8::uuid end)`,
    [project, extra.type ?? 'acknowledge', extra.forWhom ?? 'client_team', title, order, extra.slot ?? null, extra.status ?? 'open', ADMIN_ID],
  );

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN_ID, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('GET /api/admin/projects/overview', () => {
  it('answers with one row per project, five milestones in a fixed order, next step and who has the ball', async () => {
    const a = await seed('Harbor');
    await step(a.project, 1, 'Sign the services agreement', { slot: 'agreement', status: 'done' });
    await step(a.project, 2, 'Send your brand files', { type: 'upload_request' });
    await pg.query(`insert into portal.upload_request_items (step_id, label, sort_order) select id, 'Logo', 1 from portal.steps where title = 'Send your brand files'`);
    await step(a.project, 3, 'Review the plan', { forWhom: 'owner' });
    const b = await seed('Bay Food Bank', { phase: 'project' });
    await step(b.project, 1, 'Sign', { slot: 'agreement', status: 'done' });
    await step(b.project, 2, 'Intake', { type: 'upload_request', status: 'done' });
    await step(b.project, 3, 'Kickoff call', { slot: 'kickoff', status: 'done' });
    const res = await ctx.call('/api/admin/projects/overview', { headers: admin });
    expect(res.status).toBe(200);
    const { projects } = await json(res);
    expect(projects).toHaveLength(2);
    const harbor = projects.find((p: any) => p.clientName === 'Harbor');
    expect(harbor).toMatchObject({ projectName: 'Harbor course', phase: 'onboarding', nextStep: 'Send your brand files', waitingOn: 'client' });
    expect(harbor.milestones.map((m: any) => m.key)).toEqual(['contract_signed', 'intake_received', 'kickoff_done', 'first_deliverable_shared', 'invoice_paid']);
    expect(harbor.milestones.map((m: any) => m.done)).toEqual([true, false, false, false, false]);
    const bay = projects.find((p: any) => p.clientName === 'Bay Food Bank');
    expect(bay.milestones.map((m: any) => m.done)).toEqual([true, true, true, false, false]);
    expect(bay.nextStep).toBeNull();
    expect(bay.waitingOn).toBeNull();
  });

  it('counts a shared deliverable and a paid invoice as milestones', async () => {
    const a = await seed('Harbor', { phase: 'project' });
    await pg.query(`insert into portal.deliverables (organization_id, project_id, title, sort_order, status) values ($1, $2, 'Module 1', 1, 'in_review')`, [a.org, a.project]);
    await pg.query(`insert into portal.invoices (organization_id, project_id, label, amount_cents, status, sent_on, paid_on, created_by_admin) values ($1, $2, 'Deposit', 1000, 'paid', current_date, current_date, $3)`, [a.org, a.project, ADMIN_ID]);
    const { projects } = await json(await ctx.call('/api/admin/projects/overview', { headers: admin }));
    expect(projects[0].milestones.map((m: any) => m.done)).toEqual([false, false, false, true, true]);
  });

  it('shows active projects only by default, and everything with activeOnly=0', async () => {
    await seed('Open Co');
    await seed('Closed Co', { phase: 'closed', status: 'closed' });
    await seed('Archived Co', { archived: true });
    const active = (await json(await ctx.call('/api/admin/projects/overview', { headers: admin }))).projects.map((p: any) => p.clientName);
    expect(active).toEqual(['Open Co']);
    const all = (await json(await ctx.call('/api/admin/projects/overview?activeOnly=0', { headers: admin }))).projects.map((p: any) => p.clientName).sort();
    expect(all).toEqual(['Archived Co', 'Closed Co', 'Open Co']);
  });

  it('is readable by the assistant, needs the authenticator step, and is closed to clients and visitors', async () => {
    await seed('Harbor');
    expect((await ctx.call('/api/admin/projects/overview', { headers: asst })).status).toBe(200);
    expect((await ctx.call('/api/admin/projects/overview', { headers: { Cookie: `trts_session=tok:user-${owner}:aal1` } })).status).toBeGreaterThanOrEqual(401);
    expect((await ctx.call('/api/admin/projects/overview')).status).toBe(401);
    const o = (await pg.query<{ id: string }>(`select id from portal.organizations limit 1`)).rows[0]!.id;
    const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, 'dana@harbor.example', 'Dana') returning id`, [o])).rows[0]!.id;
    ctx.directory.people.push({ id: person, organizationId: o, authUserId: 'user-dana@harbor.example', email: 'dana@harbor.example', displayName: 'Dana' });
    expect((await ctx.call('/api/admin/projects/overview', { headers: asClient('dana@harbor.example') })).status).toBeGreaterThanOrEqual(403);
  });

  it('does not list leads', async () => {
    const a = await seed('A Lead');
    await pg.query(`update portal.organizations set lifecycle = 'lead' where id = $1`, [a.org]);
    expect((await json(await ctx.call('/api/admin/projects/overview', { headers: admin }))).projects).toEqual([]);
  });
});
