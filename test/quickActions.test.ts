import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Saved quick actions (migration 0099). Real migrations in memory.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const post = (data: unknown, headers = admin) =>
  ctx.call('/api/admin/quick-actions', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const list = async (headers = admin) => ctx.call('/api/admin/quick-actions', { headers });

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('saved quick actions', () => {
  it('saves, lists, edits and deletes a shortcut', async () => {
    const made = await json(await post({ label: 'Call back', kind: 'task', body: 'Call back about the course', dueInDays: 2 }));
    expect(made.id).toBeTruthy();
    let l = await json(await list());
    expect(l.actions).toEqual([{ id: made.id, label: 'Call back', kind: 'task', body: 'Call back about the course', dueInDays: 2 }]);
    await post({ id: made.id, label: 'Call back', kind: 'task', body: 'Call back this week', dueInDays: 3 });
    l = await json(await list());
    expect(l.actions).toHaveLength(1);
    expect(l.actions[0].dueInDays).toBe(3);
    expect((await ctx.call(`/api/admin/quick-actions/${made.id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200);
    expect((await json(await list())).actions).toEqual([]);
  });

  it('allows a follow-up with a date only and refuses a note with a date or a task with no words', async () => {
    expect((await post({ label: 'Nudge in a week', kind: 'followup', dueInDays: 7 })).status).toBe(200);
    expect((await post({ label: 'Bad note', kind: 'note', body: 'Hello', dueInDays: 1 })).status).toBe(400);
    expect((await post({ label: 'Empty task', kind: 'task', body: '' })).status).toBe(400);
  });

  it('is owner only and keeps no contact data', async () => {
    expect((await list(asst)).status).toBe(403);
    expect((await post({ label: 'x', kind: 'note', body: 'y' }, asst)).status).toBe(403);
    const cols = await pg.query<{ column_name: string }>(`select column_name from information_schema.columns where table_name = 'quick_actions'`);
    expect(cols.rows.map((r) => r.column_name)).not.toContain('organization_id');
  });

  it('stops at 30 shortcuts', async () => {
    for (let i = 0; i < 30; i++) await post({ label: `n${i}`, kind: 'note', body: 'x' });
    expect((await post({ label: 'one more', kind: 'note', body: 'x' })).status).toBe(409);
  });

  it('delete of a missing shortcut is 404', async () => {
    expect((await ctx.call('/api/admin/quick-actions/00000000-0000-4000-8000-0000000000aa', { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404);
  });
});
