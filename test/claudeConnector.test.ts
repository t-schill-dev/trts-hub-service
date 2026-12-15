import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Claude connector (migration 0097): reports wait for the owner, the switch starts Off. Real migrations in memory.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const NOW = '2026-12-15T15:00:00Z';
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const post = (path: string, data: unknown, headers = admin) =>
  ctx.call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
async function reservedLead(name: string) {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle, source, tags) values ($1, 'lead', 'LinkedIn', '{Youth camp}') returning id`, [name])).rows[0]!.id;
  await pg.query(`insert into portal.crm_contacts (organization_id, name, email, is_main) values ($1, $2, $3, true)`, [o, `Pat ${name}`, `pat@${name.toLowerCase()}.example`]);
  await pg.query(`insert into portal.crm_deals (organization_id, title, stage) values ($1, $2, 'to_contact')`, [o, name]);
  await db.rpc('admin_outreach_settings_set', { adminId: ADMIN, paused: false, now: NOW });
  await post('/api/admin/outreach/drafts', { organizationIds: [o], writer: 'claude' });
  return o;
}

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: ADMIN, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('Claude connector', () => {
  it('starts Off and refuses to hand out leads or take reports while Off', async () => {
    expect(await json(await ctx.call('/api/admin/outreach/connector', { headers: admin }))).toEqual({ connectorOn: false, waiting: 0 });
    await expect(db.rpc('admin_outreach_reserved', { adminId: ADMIN })).rejects.toMatchObject({ reason: 'connector_off' });
    await expect(db.rpc('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: ADMIN, status: 'sent' }] })).rejects.toMatchObject({ reason: 'connector_off' });
  });
  it('only the owner switches it', async () => {
    expect((await post('/api/admin/outreach/connector', { on: true }, asst)).status).toBe(403);
    expect(await json(await post('/api/admin/outreach/connector', { on: true }))).toEqual({ connectorOn: true, waiting: 0 });
  });
  it('hands Claude the reserved leads only, then a report waits and changes nothing until applied', async () => {
    const o = await reservedLead('Sunrise');
    await post('/api/admin/outreach/connector', { on: true });
    const res = await db.rpc<any>('admin_outreach_reserved', { adminId: ADMIN });
    expect(res.leads).toHaveLength(1);
    expect(res.leads[0]).toMatchObject({ organizationId: o, contactEmail: 'pat@sunrise.example' });
    expect(res.optOutLine).toContain('no thanks');

    await db.rpc('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: o, status: 'opted_out', note: 'Asked to stop' }] });
    // Nothing changed yet.
    expect((await pg.query<any>(`select do_not_contact from portal.organizations where id = $1`, [o])).rows[0].do_not_contact).toBe(false);
    const list = await json(await ctx.call('/api/admin/outreach/pending', { headers: admin }));
    expect(list.reports).toHaveLength(1);
    expect(list.reports[0].items[0]).toMatchObject({ organizationName: 'Sunrise', status: 'opted_out', draftStatus: 'draft' });
    // Applying runs the report.
    const r = await json(await post(`/api/admin/outreach/pending/${list.reports[0].id}`, { action: 'apply' }));
    expect(r.applied).toBe(1);
    expect((await pg.query<any>(`select do_not_contact from portal.organizations where id = $1`, [o])).rows[0].do_not_contact).toBe(true);
    expect((await json(await ctx.call('/api/admin/outreach/pending', { headers: admin }))).reports).toEqual([]);
    // A closed report cannot be applied twice.
    expect((await post(`/api/admin/outreach/pending/${list.reports[0].id}`, { action: 'apply' })).status).toBe(409);
  });
  it('reject closes a report without changing anything; an assistant cannot apply', async () => {
    const o = await reservedLead('Sunrise');
    await post('/api/admin/outreach/connector', { on: true });
    const { id } = await db.rpc<any>('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: o, status: 'opted_out' }] });
    expect((await post(`/api/admin/outreach/pending/${id}`, { action: 'apply' }, asst)).status).toBe(403);
    expect(await json(await post(`/api/admin/outreach/pending/${id}`, { action: 'reject' }))).toEqual({ applied: 0, skipped: [] });
    expect((await pg.query<any>(`select do_not_contact from portal.organizations where id = $1`, [o])).rows[0].do_not_contact).toBe(false);
  });
  it('shows a report line for a lead that does not exist as unknown, and stops at 50 waiting', async () => {
    await post('/api/admin/outreach/connector', { on: true });
    await db.rpc('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: '00000000-0000-4000-8000-0000000000ff', status: 'sent' }] });
    expect((await json(await ctx.call('/api/admin/outreach/pending', { headers: admin }))).reports[0].items[0].organizationName).toBe('Unknown lead');
    for (let i = 0; i < 49; i++) await db.rpc('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: ADMIN, status: 'sent' }] });
    await expect(db.rpc('admin_outreach_pending_add', { adminId: ADMIN, items: [{ organizationId: ADMIN, status: 'sent' }] })).rejects.toMatchObject({ reason: 'too_many_rows' });
  });
});
