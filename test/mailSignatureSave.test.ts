import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Change a signature from Settings (migration 0124). Owner only.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const asOwner = { Cookie: 'trts_session=tok:user-owner@trts.example:aal2', 'Content-Type': 'application/json' };
const asAssistant = { Cookie: 'trts_session=tok:user-assistant@trts.example:aal2', 'Content-Type': 'application/json' };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner'), ($2, 'assistant@trts.example', 'assistant')`, [OWNER, ASSISTANT]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: OWNER, authUserId: 'user-owner@trts.example', email: 'owner@trts.example', role: 'owner' }, { id: ASSISTANT, authUserId: 'user-assistant@trts.example', email: 'assistant@trts.example', role: 'assistant' });
  ctx.auth.verifiedFactors.set('user-owner@trts.example', 'f1');
  ctx.auth.verifiedFactors.set('user-assistant@trts.example', 'f2');
});

const put = (key: string, body: unknown, h = asOwner) => ctx.call(`/api/admin/email/signatures/${key}`, { method: 'PUT', headers: h, body: JSON.stringify(body) });

describe('signature save', () => {
  it('changes one signature and the list shows it', async () => {
    expect((await put('general', { name: 'Main', html: '<p>Saige</p>', plain: 'Saige' })).status).toBe(200);
    const j = (await (await ctx.call('/api/admin/email/signatures', { headers: asOwner })).json()) as { signatures: { key: string; name: string; plain: string }[] };
    expect(j.signatures.find((s) => s.key === 'general')).toMatchObject({ name: 'Main', plain: 'Saige' });
    expect(j.signatures).toHaveLength(3);
  });
  it('refuses the assistant, an empty text and an unknown key', async () => {
    expect((await put('general', { name: 'x', html: '<p>x</p>', plain: 'x' }, asAssistant)).status).toBe(403);
    expect((await put('general', { name: 'x', html: '', plain: 'x' })).status).toBe(400);
    expect((await put('nope', { name: 'x', html: '<p>x</p>', plain: 'x' })).status).toBe(404);
  });
});
