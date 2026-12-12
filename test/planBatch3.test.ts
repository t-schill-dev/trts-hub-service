import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Plan batch 3: link visit counts (0092), Won set-up draft (0093), weekly update drafts (0094).
const ORIGIN = 'https://site.example.test';
const OWNER = 'owner@trts.example';
const ASSISTANT = 'assistant@trts.example';
const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal2` });
const json = { 'Content-Type': 'application/json' };
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const rows = async (sql: string, args: unknown[] = []) => (await pg.query(sql, args)).rows as any[];

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER_ID, OWNER, ASSISTANT_ID, ASSISTANT]);
  ctx = setup({ db, env: { TURNSTILE_SECRET: 'ts', LEAD_ALLOWED_ORIGINS: ORIGIN } });
  ctx.directory.admins.push(
    { id: OWNER_ID, authUserId: `user-${OWNER}`, email: OWNER, role: 'owner' },
    { id: ASSISTANT_ID, authUserId: `user-${ASSISTANT}`, email: ASSISTANT, role: 'assistant' },
  );
  ctx.auth.verifiedFactors.set(`user-${OWNER}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${ASSISTANT}`, 'f2');
});

describe('link visit counts (0092)', () => {
  beforeEach(async () => {
    await pg.query(`insert into portal.crm_links (slug, label) values ('linkedin-access', 'LinkedIn post: access')`);
  });
  const visit = (ref: string, headers: Record<string, string> = { Origin: ORIGIN }) => ctx.post('/api/public/links/visit', { ref }, headers);
  const funnelLink = async () => ((await (await ctx.call('/api/admin/crm/funnel', { headers: as(OWNER) })).json()) as any).links[0];

  it('counts a visit and shows the count and last visit in the funnel links', async () => {
    expect(await funnelLink()).toMatchObject({ slug: 'linkedin-access', visits: 0, lastVisitAt: null });
    expect((await visit('LinkedIn-Access')).status).toBe(200);
    expect((await visit('linkedin-access')).status).toBe(200);
    const l = await funnelLink();
    expect(l.visits).toBe(2);
    expect(l.lastVisitAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
  it('ignores an unknown link, refuses another origin, and stores no visitor detail', async () => {
    expect((await visit('nope')).status).toBe(200);
    expect((await visit('linkedin-access', { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await ctx.post('/api/public/links/visit', {}, { Origin: ORIGIN })).status).toBe(400);
    expect((await funnelLink()).visits).toBe(0);
    const cols = (await rows(`select column_name from information_schema.columns where table_schema = 'portal' and table_name = 'crm_links'`)).map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(['visit_count', 'last_visit_at']));
    expect(cols.some((c: string) => /ip|agent|visitor/.test(c))).toBe(false);
  });
  it('is not callable by the browser roles', async () => {
    expect(await rows(`select 1 from information_schema.routine_privileges where routine_schema = 'portal' and routine_name = 'crm_record_link_visit' and grantee in ('anon', 'authenticated', 'PUBLIC')`)).toEqual([]);
  });
});

describe('Won set-up draft (0093)', () => {
  async function lead(title: string, name = 'Camp Example') {
    const o = (await rows(`insert into portal.organizations (name, lifecycle) values ($1, 'lead') returning id`, [name]))[0].id;
    await pg.query(`insert into portal.crm_contacts (organization_id, name, email, is_main) values ($1, 'Jordan Price', 'j@camp.example', true)`, [o]);
    const d = (await rows(`insert into portal.crm_deals (organization_id, title, need) values ($1, $2, 'rewrite') returning id`, [o, title]))[0].id;
    return { org: o as string, deal: d as string };
  }
  const move = (deal: string, stage: string) => db.rpc('crm_move_stage', { adminId: OWNER_ID, dealId: deal, stage, now: '2026-12-08T15:00:00Z' });
  const drafts = async () => (await (await ctx.call('/api/admin/drafts', { headers: as(OWNER) })).json()) as any;

  it('writes a welcome draft, a Today task and a log line; sends nothing and creates no project', async () => {
    const { org, deal } = await lead('Plain-language rewrite for the handbook');
    await move(deal, 'won');
    const d = (await drafts()).drafts;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ kind: 'welcome', organizationId: org, status: 'draft', projectId: null });
    expect(d[0].body).toContain('Hello Jordan,');
    expect(d[0].body).toContain('Plain-language rewrite');
    expect(d[0].details).toMatchObject({ templateName: 'Plain-language rewrite', stepCount: 4 });
    expect(await rows(`select 1 from portal.projects where organization_id = $1`, [org])).toEqual([]);
    expect((await rows(`select title from portal.crm_tasks where organization_id = $1 and done_at is null`, [org]))[0].title).toBe('Review the welcome draft for Camp Example');
    expect((await rows(`select event from portal.activity_log where organization_id = $1 and event = 'won_setup_drafted'`, [org]))).toHaveLength(1);
    const mailer = ctx.deps.mailer as any;
    expect(mailer.welcomes ?? []).toHaveLength(0);
  });
  it('suggests no template when the service is not named, and does not repeat for a deal that is Won again', async () => {
    const { deal } = await lead('Something else');
    await move(deal, 'won');
    expect((await drafts()).drafts[0].details.templateName).toBeNull();
    await move(deal, 'contacted');
    await move(deal, 'won');
    expect((await drafts()).drafts).toHaveLength(1);
  });
  it('writes nothing when the contact already has a project (the Invite step made it)', async () => {
    const { org, deal } = await lead('Course');
    await pg.query(`insert into portal.projects (organization_id, name) values ($1, 'Already')`, [org]);
    await move(deal, 'won');
    expect((await drafts()).drafts).toEqual([]);
  });
  it('the owner marks it sent or discards it (ticking the task), and can bring it back; an assistant cannot', async () => {
    const { org, deal } = await lead('Course');
    await move(deal, 'won');
    const id = (await drafts()).drafts[0].id;
    const post = (status: string, who = OWNER) => ctx.call(`/api/admin/drafts/${id}`, { method: 'POST', headers: { ...as(who), ...json }, body: JSON.stringify({ status }) });
    expect((await post('discarded', ASSISTANT)).status).toBe(403);
    expect((await post('discarded')).status).toBe(200);
    expect((await drafts()).drafts).toEqual([]);
    expect((await rows(`select done_at from portal.crm_tasks where organization_id = $1`, [org]))[0].done_at).not.toBeNull();
    expect((await post('draft')).status).toBe(200);
    expect((await drafts()).drafts).toHaveLength(1);
    expect((await rows(`select done_at from portal.crm_tasks where organization_id = $1`, [org]))[0].done_at).toBeNull();
    expect((await post('sent')).status).toBe(200);
    expect((await rows(`select event from portal.activity_log where organization_id = $1 order by id`, [org])).map((r) => r.event)).toEqual(
      expect.arrayContaining(['won_setup_drafted', 'draft_discarded', 'draft_restored', 'draft_marked_sent']));
  });
  it('a client cannot read drafts', async () => {
    const res = await ctx.call('/api/admin/drafts', { headers: { Cookie: 'trts_session=tok:user-nobody@x.example:aal2' } });
    expect([401, 403]).toContain(res.status);
  });
});

describe('weekly update drafts (0094)', () => {
  const FRI = '2026-12-11T18:00:00Z'; // Friday 13:00 Eastern
  async function client() {
    const o = (await rows(`insert into portal.organizations (name, lifecycle) values ('Harbor', 'client') returning id`))[0].id;
    await pg.query(`insert into portal.people (organization_id, email, display_name) values ($1, 'dana@harbor.example', 'Dana Lee')`, [o]);
    const pr = (await rows(`insert into portal.projects (organization_id, name, phase) values ($1, 'Harbor course', 'project') returning id`, [o]))[0].id;
    return { org: o as string, pr: pr as string };
  }
  const gen = (now: string) => db.rpc<number>('weekly_drafts_generate', { now });

  it('drafts the week from finished steps and new files, only on Fridays after noon, once per week', async () => {
    const { pr } = await client();
    await pg.query(`insert into portal.steps (project_id, type, for_whom, title, sort_order, status, completed_at)
      values ($1, 'info', 'owner', 'Outline sent', 1, 'done', '2026-12-09T15:00:00Z'),
             ($1, 'approval', 'approver', 'Approve the outline', 2, 'open', null)`, [pr]);
    await pg.query(`update portal.steps set due_at = '2026-12-15T17:00:00Z' where project_id = $1 and sort_order = 2`, [pr]);
    const org = (await rows(`select organization_id from portal.projects where id = $1`, [pr]))[0].organization_id;
    await pg.query(`insert into portal.documents (organization_id, project_id, folder, display_name, r2_key, size_bytes, content_type, status, uploaded_by_admin, ready_at)
      values ($1, $2, 'from_owner', 'Outline.pdf', 'k1', 10, 'application/pdf', 'ready', $3, '2026-12-10T15:00:00Z')`, [org, pr, OWNER_ID]);

    expect(await gen('2026-12-10T18:00:00Z')).toBe(0); // Thursday
    expect(await gen('2026-12-11T15:00:00Z')).toBe(0); // Friday 10:00 Eastern
    expect(await gen(FRI)).toBe(1);
    expect(await gen(FRI)).toBe(0);
    const d = ((await (await ctx.call('/api/admin/drafts?kind=weekly_update', { headers: as(OWNER) })).json()) as any).drafts;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ kind: 'weekly_update', projectId: pr, subject: 'This week on Harbor course' });
    expect(d[0].body).toContain('Hello Dana,');
    expect(d[0].body).toContain('- Outline sent');
    expect(d[0].body).toContain('From us (1): Outline.pdf');
    expect(d[0].body).toContain('- Approve the outline (Dec 15)');
    expect(d[0].body).not.toMatch(/overdue|missing|late/i);
    // Nothing was published or sent to the client.
    expect(await rows(`select 1 from portal.weekly_updates`)).toEqual([]);
    expect(await rows(`select 1 from portal.project_comments`)).toEqual([]);
  });
  it('skips a quiet project, a closed project, a lead, and a project with a note from the last 3 days', async () => {
    const quiet = await client();
    const closed = (await rows(`insert into portal.projects (organization_id, name, phase) values ($1, 'Old', 'closed') returning id`, [quiet.org]))[0].id;
    await pg.query(`insert into portal.steps (project_id, type, for_whom, title, sort_order, status, completed_at) values ($1, 'info', 'owner', 'Done', 1, 'done', '2026-12-09T15:00:00Z')`, [closed]);
    expect(await gen(FRI)).toBe(0);
    await pg.query(`insert into portal.steps (project_id, type, for_whom, title, sort_order, status, completed_at) values ($1, 'info', 'owner', 'Done', 1, 'done', '2026-12-09T15:00:00Z')`, [quiet.pr]);
    await pg.query(`insert into portal.weekly_updates (organization_id, project_id, summary, published_by_admin, published_at) values ($1, $2, 'Note', $3, '2026-12-10T12:00:00Z')`, [quiet.org, quiet.pr, OWNER_ID]);
    expect(await gen(FRI)).toBe(0);
    await pg.query(`update portal.organizations set lifecycle = 'lead' where id = $1`, [quiet.org]);
    expect(await gen(FRI)).toBe(0);
  });
});
