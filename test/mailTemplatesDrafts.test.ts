import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { syncMail, type GmailFetcher, type GmailMessage } from '../src/lib/gmailSync';
import { AiError, type AiClient } from '../src/lib/aiStart';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Mail templates, draft edits, AI wording help and the live HTML of a conversation (migration 0116).
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const asOwner = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asAssistant = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const MAILBOX = 'saige@mail.example';
const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let org: string;
let draftId: string;
let prompts: string[];

const htmlMsg: GmailMessage = {
  id: 'm1', threadId: 't1', labelIds: ['INBOX'], snippet: 's', internalDate: String(Date.parse('2026-12-18T12:00:00Z')),
  payload: {
    mimeType: 'multipart/alternative', headers: [{ name: 'From', value: 'Jordan <jordan@camp.example>' }, { name: 'To', value: MAILBOX }, { name: 'Subject', value: 'Hello' }],
    parts: [{ mimeType: 'text/plain', body: { data: enc('Hi plain') } }, { mimeType: 'text/html', body: { data: enc('<p>Hi <b>html</b> <a href="https://x.test">link</a></p>') } }],
  },
};

beforeEach(async () => {
  pg = await freshDatabase();
  const db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  const fake: GmailFetcher = {
    fetch: async (input) => {
      const path = new URL(String(input)).pathname.replace('/gmail/v1/users/me', '');
      const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
      if (path === '/profile') return json({ emailAddress: MAILBOX, historyId: '100' });
      if (path === '/messages') return json({ messages: [{ id: 'm1' }] });
      if (path === '/messages/m1') return json(htmlMsg);
      if (path === '/threads/t1') return json({ messages: [htmlMsg] });
      if (path === '/history') return json({ history: [], historyId: '101' });
      if (path === '/labels') return json({ labels: [] });
      return json({}, 404);
    },
  };
  ctx = setup({ db, env: { GMAIL: fake } as never });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
  await syncMail(db, fake, new Date('2026-12-19T01:00:00Z'));
  org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle) values ('Camp', 'client') returning id`)).rows[0]!.id;
  draftId = (await pg.query<{ id: string }>(
    `insert into portal.staff_drafts (kind, organization_id, period_key, title, subject, body) values ('welcome', $1, 'k1', 'Welcome draft', 'Welcome', 'Hello Jordan, mail me at jordan@camp.example. It is a long note.') returning id`, [org])).rows[0]!.id;
  prompts = [];
  const ai: AiClient = { complete: async ({ user }) => { prompts.push(user); return { text: 'Short note to [Email 1].', inputTokens: 1, outputTokens: 1, stopReason: 'end_turn' }; } };
  ctx.deps.ai = ai;
});

describe('mail templates', () => {
  it('starts with the owner\'s outreach templates, owner only', async () => {
    const r = await ctx.call('/api/admin/email/templates', { headers: asOwner });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { templates: { name: string; body: string }[] };
    expect(j.templates.length).toBeGreaterThanOrEqual(15);
    expect(j.templates[0]!.name).toBe('First outreach to a new organization');
    expect((await ctx.call('/api/admin/email/templates', { headers: asAssistant })).status).toBe(403);
  });
  it('adds, changes and removes one', async () => {
    const made = await ctx.post('/api/admin/email/templates', { name: 'Thanks', category: 'Mine', subject: 'Thank you', body: 'Hi [NAME]' }, asOwner);
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    expect((await ctx.call(`/api/admin/email/templates/${id}`, { method: 'PUT', headers: { ...asOwner, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Thanks!', body: 'Hi again' }) })).status).toBe(200);
    const row = (await pg.query<{ name: string; category: string; body: string }>(`select name, category, body from portal.mail_templates where id = $1`, [id])).rows[0]!;
    expect(row).toMatchObject({ name: 'Thanks!', category: 'Other', body: 'Hi again' });
    expect((await ctx.send('DELETE', `/api/admin/email/templates/${id}`, undefined, asOwner)).status).toBe(200);
    expect((await pg.query(`select 1 from portal.mail_templates where id = $1`, [id])).rows).toHaveLength(0);
    expect((await ctx.post('/api/admin/email/templates', { name: '', body: 'x' }, asOwner)).status).toBe(400);
  });
});

describe('draft edits and wording help', () => {
  const put = (body: unknown, h = asOwner) => ctx.call(`/api/admin/drafts/${draftId}`, { method: 'PUT', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  it('saves edited subject and text, owner only', async () => {
    expect((await put({ subject: 'New subject', body: 'New text' })).status).toBe(200);
    expect((await pg.query<{ subject: string; body: string }>(`select subject, body from portal.staff_drafts where id = $1`, [draftId])).rows[0]).toEqual({ subject: 'New subject', body: 'New text' });
    expect((await put({ subject: 'x', body: 'y' }, asAssistant)).status).toBe(403);
    expect((await put({ subject: 'x', body: '   ' })).status).toBe(400);
  });
  it('does not change a draft that is already sent', async () => {
    await pg.query(`update portal.staff_drafts set status = 'sent' where id = $1`, [draftId]);
    expect((await put({ subject: 'x', body: 'y' })).status).toBe(404);
  });
  it('rewords with Claude, masking addresses, and saves nothing', async () => {
    const r = await ctx.post(`/api/admin/drafts/${draftId}/refine`, { action: 'shorten', body: 'Mail me at jordan@camp.example please. Long text.' }, asOwner);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { body: string }).body).toBe('Short note to jordan@camp.example.');
    expect(prompts[0]).toContain('[Email 1]');
    expect(prompts[0]).not.toContain('jordan@camp.example');
    expect((await pg.query<{ body: string }>(`select body from portal.staff_drafts where id = $1`, [draftId])).rows[0]!.body).toContain('long note');
  });
  it('needs the owner, an instruction for custom, and a configured AI', async () => {
    expect((await ctx.post(`/api/admin/drafts/${draftId}/refine`, { action: 'warmer', body: 'x' }, asAssistant)).status).toBe(403);
    expect((await ctx.post(`/api/admin/drafts/${draftId}/refine`, { action: 'custom', body: 'x' }, asOwner)).status).toBe(400);
    ctx.deps.ai = null;
    expect((await ctx.post(`/api/admin/drafts/${draftId}/refine`, { action: 'warmer', body: 'x' }, asOwner)).status).toBe(503);
    ctx.deps.ai = { complete: async () => { throw new AiError('ai_unavailable'); } };
    expect((await ctx.post(`/api/admin/drafts/${draftId}/refine`, { action: 'warmer', body: 'x' }, asOwner)).status).toBe(502);
  });
});

describe('GET /email/threads/:id/html', () => {
  it('returns the HTML read live from Gmail, owner only', async () => {
    const r = await ctx.call('/api/admin/email/threads/t1/html', { headers: asOwner });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { messages: { id: string; html: string | null }[] };
    expect(j.messages[0]!.html).toContain('<b>html</b>');
    expect((await ctx.call('/api/admin/email/threads/t1/html', { headers: asAssistant })).status).toBe(403);
    expect((await ctx.call('/api/admin/email/threads/unknown/html', { headers: asOwner })).status).toBe(404);
  });
});
