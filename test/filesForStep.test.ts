import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Files context: which step a file is for, and what is still needed.
const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;

async function seed(name: string, email: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).rows[0]!.id;
  const person = (await pg.query<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, email, name])).rows[0]!.id;
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).rows[0]!.id;
  ctx.directory.people.push({ id: person, organizationId: o, authUserId: `user-${email}`, email, displayName: name });
  const stepId = (await pg.query<{ id: string }>(
    `insert into portal.steps (project_id, type, for_whom, title, sort_order) values ($1, 'upload_request', 'client_team', 'Send your brand files', 1) returning id`, [project])).rows[0]!.id;
  const item = (label: string, order: number) => pg.query<{ id: string }>(`insert into portal.upload_request_items (step_id, label, sort_order) values ($1, $2, $3) returning id`, [stepId, label, order]);
  const logo = (await item('Logo', 1)).rows[0]!.id;
  await item('Style guide', 2);
  const doc = (await pg.query<{ id: string }>(
    `insert into portal.documents (organization_id, project_id, folder, display_name, r2_key, size_bytes, content_type, status, ready_at, upload_item_id, uploaded_by_person)
     values ($1, $2, 'from_client', 'logo.png', $3, 10, 'image/png', 'ready', now(), $4, $5) returning id`, [o, project, `key-${name}`, logo, person])).rows[0]!.id;
  await pg.query(`update portal.upload_request_items set status = 'received', received_at = now(), document_id = $1 where id = $2`, [doc, logo]);
  return { org: o, stepId };
}

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner')`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

describe('files for a step and still needed', () => {
  it('the client sees the step a file is for and what is still needed, only their own', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    await seed('Other', 'sam@other.example');
    const mine = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    expect(mine.files).toHaveLength(1);
    expect(mine.files[0]).toMatchObject({ name: 'logo.png', forStep: 'Send your brand files', forStepId: a.stepId });
    expect(mine.outstanding).toEqual([expect.objectContaining({ label: 'Style guide', forStep: 'Send your brand files', stepId: a.stepId })]);
  });

  it('staff see the same for one client', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const r = await json(await ctx.call(`/api/admin/clients/${a.org}/files`, { headers: admin }));
    expect(r.files[0]).toMatchObject({ forStep: 'Send your brand files', uploadedByRole: 'client' });
    expect(r.outstanding.map((x: any) => x.label)).toEqual(['Style guide']);
  });

  it('a file with no step has none', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    await pg.query(`update portal.documents set upload_item_id = null`);
    const r = await json(await ctx.call(`/api/admin/clients/${a.org}/files`, { headers: admin }));
    expect(r.files[0].forStep ?? null).toBeNull();
  });
});

describe("the client's own checklist of documents asked for", () => {
  it('the team ticks an item off for itself; staff never see it and the item stays Still needed', async () => {
    const a = await seed('Harbor', 'dana@harbor.example');
    const b = await seed('Other', 'sam@other.example');
    await pg.query(`update portal.people set invited_at = now()`);
    await pg.query(`update portal.organizations set status = 'active'`);
    const mine = await json(await ctx.call('/api/me/files', { headers: as('dana@harbor.example') }));
    const item = mine.outstanding[0].id as string;
    const tick = (email: string, id: string, ticked: boolean) => ctx.send('PUT', `/api/me/ticks/${id}`, { ticked }, as(email));
    expect((await tick('dana@harbor.example', item, true)).status).toBe(200);
    expect(await json(await ctx.call('/api/me/ticks', { headers: as('dana@harbor.example') }))).toEqual({ itemIds: [item] });
    // another client sees none and cannot tick it
    expect(await json(await ctx.call('/api/me/ticks', { headers: as('sam@other.example') }))).toEqual({ itemIds: [] });
    expect((await tick('sam@other.example', item, true)).status).toBe(404);
    // the owner's view is unchanged: still needed, no tick anywhere
    const staff = await json(await ctx.call(`/api/admin/clients/${a.org}/files`, { headers: admin }));
    expect(staff.outstanding.map((x: any) => x.label)).toEqual(['Style guide']);
    expect(JSON.stringify(staff)).not.toContain('tick');
    const status = await pg.query<{ status: string }>(`select status from portal.upload_request_items where id = $1`, [item]);
    expect(status.rows[0]!.status).toBe('still_needed');
    // untick
    expect((await tick('dana@harbor.example', item, false)).status).toBe(200);
    expect(await json(await ctx.call('/api/me/ticks', { headers: as('dana@harbor.example') }))).toEqual({ itemIds: [] });
    void b;
  });
});
