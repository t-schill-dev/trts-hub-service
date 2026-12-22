import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Each current name answers with exactly what its old name answered, signed in as the owner. The import
// list has to win over the organization-by-id route, or GET /organizations/imports would read it as an id.
const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner')`, [ADMIN_ID, owner]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner, role: 'owner' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

describe('current route names', () => {
  it.each([
    ['/api/admin/organizations/imports', '/api/admin/crm/imports'],
    ['/api/admin/organizations', '/api/admin/crm/contacts'],
    ['/api/admin/today', '/api/admin/crm/today'],
    ['/api/admin/tasks', '/api/admin/crm/tasks'],
    ['/api/admin/pipeline/board', '/api/admin/crm/board'],
    ['/api/admin/projects', '/api/admin/clients'],
  ])('%s answers like %s', async (current, old) => {
    const a = await ctx.call(old, { headers: admin });
    const b = await ctx.call(current, { headers: admin });
    expect(b.status).toBe(a.status);
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual(await a.json());
  });
});
