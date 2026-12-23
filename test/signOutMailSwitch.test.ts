import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// The mailbox switch goes back to off at sign-out everywhere except prod.

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
let pg: PGlite;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
});

async function signOutAs(environment: 'uat' | 'prod', idle: boolean) {
  const ctx = setup({ db: new PgDb(pg), env: { ENVIRONMENT: environment } });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  await pg.query(`update portal.mail_sync_state set paused = false where id`);
  const out = await ctx.post('/api/auth/sign-out', idle ? { idle: true } : {}, { Cookie: `trts_session=tok:user-${owner}:aal2` });
  expect(out.status).toBe(200);
  return (await pg.query<{ paused: boolean }>(`select paused from portal.mail_sync_state where id`)).rows[0]!.paused;
}

describe('sign-out and the mailbox switch', () => {
  it('turns the switch off on QA, on purpose or idle', async () => {
    expect(await signOutAs('uat', false)).toBe(true);
    expect(await signOutAs('uat', true)).toBe(true);
  });
  it('leaves the switch alone on prod', async () => {
    expect(await signOutAs('prod', false)).toBe(false);
  });
});
