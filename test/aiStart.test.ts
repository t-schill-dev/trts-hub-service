import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { AiError, estimateCostUsd, maskText, unmask, type AiClient } from '../src/lib/aiStart';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// AI start page (migration 0115): masking, the approval gate, the log and the drafts. Claude is replaced by a fake.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const post = (path: string, data: unknown, headers = admin) =>
  ctx.call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const sent: { model: string; user: string; system: string; maxTokens: number }[] = [];
const fake = (text = 'Quick summary\n\nPat Lee asked about training.', fail?: AiError): AiClient => ({
  async complete(a) {
    sent.push({ model: a.model, user: a.user, system: a.system, maxTokens: a.maxTokens });
    if (fail) throw fail;
    return { text, inputTokens: 3000, outputTokens: 500, stopReason: 'end_turn' };
  },
});
async function lead() {
  const o = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle, source) values ('Sunrise Camps', 'lead', 'LinkedIn') returning id`)).rows[0]!.id;
  await pg.query(`insert into portal.crm_contacts (organization_id, name, email, phone, title, is_main) values ($1, 'Pat Lee', 'pat@sunrise.example', '(813) 555-0142', 'Director', true)`, [o]);
  await pg.query(`insert into portal.crm_deals (organization_id, title, need, stage) values ($1, 'Sunrise staff course', 'Call Pat Lee at 813-555-0142 about training', 'contacted')`, [o]);
  return o;
}

beforeEach(async () => {
  sent.length = 0;
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db: new PgDb(pg) });
  ctx.directory.admins.push({ id: ADMIN, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
  ctx.deps.ai = fake();
});

describe('masking', () => {
  it('masks emails, phone numbers, names and the organization, and restores them', () => {
    const r = maskText('Email pat@sunrise.example or call +1 813 555 0142. Pat Lee of Sunrise Camps said hi, pat too. On 2026-12-17.', { names: ['Pat Lee'], organization: 'Sunrise Camps' });
    expect(r.text).not.toMatch(/pat@|555|Lee|Sunrise/i);
    expect(r.text).toContain('2026-12-17');
    expect(r.counts).toEqual({ names: 2, emails: 1, phones: 1, organizations: 1 });
    expect(unmask(r.text, r.restore).toLowerCase()).toContain('pat@sunrise.example');
  });
  it('uses one placeholder for the same value', () => {
    const r = maskText('a@b.example and A@B.example', {});
    expect(r.text).toBe('[Email 1] and [Email 1]');
  });
  it('estimates cost from tokens', () => {
    expect(estimateCostUsd('claude-sonnet-5-5', 3000, 500)).toBeCloseTo(0.011, 5);
    expect(estimateCostUsd('claude-opus-5-5', 3000, 500)).toBeCloseTo(0.022, 5);
    expect(estimateCostUsd('claude-haiku-5-5', 3000, 500)).toBeCloseTo(0.00055, 6);
  });
});

describe('AI start page API', () => {
  it('offers three models and defaults to the cheapest (Haiku)', async () => {
    const j = (await (await ctx.call('/api/admin/ai', { headers: { Cookie: `trts_session=tok:user-${owner}:aal2` } })).json()) as { models: { id: string }[]; defaultModel: string };
    expect(j.models.map((m) => m.id)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(j.defaultModel).toBe('claude-haiku-5-5');
  });

  it('keeps question and client summary within 2000 characters, cutting the summary', async () => {
    const org = await lead();
    const q = 'x'.repeat(1990);
    const res = await post('/api/admin/ai/preview', { text: q, organizationId: org });
    expect(res.status).toBe(200);
    const j = await json(res);
    expect(j.outgoing.length).toBeLessThanOrEqual(2000);
    expect(j.outgoing.startsWith(q)).toBe(true);
    expect(j.contextTrimmed).toBe(true);
    expect((await post('/api/admin/ai/preview', { text: 'y'.repeat(2001) })).status).toBe(400);
    expect((await post('/api/admin/ai/send', { approved: true, outgoing: 'z'.repeat(2001), restore: {}, model: 'claude-haiku-5-5' })).status).toBe(400);
  });

  it('is owner only', async () => {
    expect((await ctx.call('/api/admin/ai', { headers: asst })).status).toBe(403);
    expect((await post('/api/admin/ai/preview', { text: 'hi' }, asst)).status).toBe(403);
  });

  it('preview masks the picked contact and sends nothing', async () => {
    const org = await lead();
    const res = await post('/api/admin/ai/preview', { text: 'Summarize where we are with Pat', organizationId: org });
    expect(res.status).toBe(200);
    const j = await json(res);
    expect(j.outgoing).not.toMatch(/pat@sunrise|555|Lee|Sunrise Camps/i);
    expect(j.outgoing).toContain('[Name 1]');
    expect(j.masked.emails).toBe(1);
    expect(j.masked.phones).toBe(1); // the same number written two ways is one placeholder
    expect(sent).toHaveLength(0);
  });

  it('refuses to send without approval, then sends exactly the approved text and logs it', async () => {
    const org = await lead();
    const prev = await json(await post('/api/admin/ai/preview', { text: 'Summarize where we are', organizationId: org }));
    const base = { outgoing: prev.outgoing, restore: prev.restore, model: 'claude-sonnet-5-5', organizationId: org };
    expect((await post('/api/admin/ai/send', { ...base, approved: false })).status).toBe(400);
    expect((await post('/api/admin/ai/send', base)).status).toBe(400);
    expect(sent).toHaveLength(0);

    ctx.deps.ai = fake('Where we are\n\n[Name 1] asked about training.');
    const res = await post('/api/admin/ai/send', { ...base, approved: true });
    expect(res.status).toBe(200);
    const j = await json(res);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toBe(prev.outgoing);
    expect(sent[0]!.maxTokens).toBe(1500);
    expect(j.draft.label).toBe('Summary by Claude');
    expect(j.draft.title).toBe('Where we are');
    expect(j.draft.body).toContain('Pat Lee asked about training');
    expect(j.draft.inputTokens).toBe(3000);
    expect(j.draft.estCostUsd).toBeCloseTo(0.011, 5);

    const start = await json(await ctx.call('/api/admin/ai', { headers: admin }));
    expect(start.configured).toBe(true);
    expect(start.monthCalls).toBe(1);
    expect(start.monthCostUsd).toBeCloseTo(0.011, 5);
    expect(start.drafts).toHaveLength(1);
    // Nothing about the contact changed.
    const deal = (await pg.query<{ stage: string }>(`select stage from portal.crm_deals`)).rows[0]!;
    expect(deal.stage).toBe('contacted');
  });

  it('refuses a model that is not on the list, and answers 503 without a key', async () => {
    const body = { approved: true, outgoing: 'hi', restore: {}, model: 'claude-fable-5-2' };
    expect((await post('/api/admin/ai/send', body)).status).toBe(400);
    ctx.deps.ai = null;
    expect((await post('/api/admin/ai/send', { ...body, model: 'claude-sonnet-5-5' })).status).toBe(503);
    expect((await json(await ctx.call('/api/admin/ai', { headers: admin }))).configured).toBe(false);
  });

  it('passes an unavailable Claude on as 502 and saves nothing', async () => {
    ctx.deps.ai = fake('', new AiError('ai_unavailable'));
    const res = await post('/api/admin/ai/send', { approved: true, outgoing: 'hi', restore: {}, model: 'claude-opus-5-5' });
    expect(res.status).toBe(502);
    expect((await pg.query(`select 1 from portal.ai_drafts`)).rows).toHaveLength(0);
  });

  it('discards a draft but keeps the log row', async () => {
    const res = await json(await post('/api/admin/ai/send', { approved: true, outgoing: 'hi', restore: {}, model: 'claude-sonnet-5-5' }));
    expect((await post(`/api/admin/ai/drafts/${res.draft.id}/discard`, {})).status).toBe(200);
    expect((await json(await ctx.call('/api/admin/ai', { headers: admin }))).drafts).toHaveLength(0);
    expect((await pg.query(`select 1 from portal.ai_drafts`)).rows).toHaveLength(1);
  });
});
