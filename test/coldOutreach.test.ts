import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { claudeWriter, templateWriter } from '../src/lib/outreach';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Cold outreach (migration 0095): the database guards, then the API. Real migrations on an in-memory Postgres.
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const ADMIN = '00000000-0000-4000-8000-000000000001';
const ASSISTANT_ID = '00000000-0000-4000-8000-000000000002';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asst = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
// Drafts are stamped with the real time, so "today" must be the real today, not a fixed date.
const NOW = new Date().toISOString();
const TOMORROW = new Date(Date.now() + 86_400_000).toISOString();
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const json = async (res: Response) => (await res.json()) as any;
const post = (path: string, data: unknown, headers = admin) =>
  ctx.call(path, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
async function lead(name: string, opts: { email?: string | null; dnc?: boolean; stage?: string; tags?: string[] } = {}) {
  const o = (await pg.query<{ id: string }>(
    `insert into portal.organizations (name, lifecycle, source, tags, do_not_contact) values ($1, 'lead', 'LinkedIn', $2, $3) returning id`,
    [name, opts.tags ?? ['Youth camp'], opts.dnc ?? false])).rows[0]!.id;
  if (opts.email !== null) await pg.query(`insert into portal.crm_contacts (organization_id, name, email, title, is_main) values ($1, $2, $3, 'Director', true)`, [o, `Pat ${name}`, opts.email ?? `pat@${name.toLowerCase().replace(/\W/g, '')}.example`]);
  await pg.query(`insert into portal.crm_deals (organization_id, title, stage) values ($1, $2, $3)`, [o, name, opts.stage ?? 'to_contact']);
  return o;
}
const on = () => db.rpc('admin_outreach_settings_set', { adminId: ADMIN, paused: false, now: NOW });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [ADMIN, owner, ASSISTANT_ID, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: ADMIN, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT_ID, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'factor-2');
});

describe('cold outreach (database)', () => {
  it('starts paused and recommends only leads still in To contact, with an email, not suppressed', async () => {
    await lead('Sunrise Camps');
    await lead('Quiet Co', { dnc: true });
    await lead('No Email Co', { email: null });
    await lead('Already Talking', { stage: 'contacted' });
    const ov = await db.rpc<any>('admin_outreach_overview', { adminId: ADMIN, now: NOW });
    expect(ov.paused).toBe(true);
    expect(ov.dailyCap).toBe(10);
    expect(ov.candidates.map((c: any) => c.organizationName)).toEqual(['Sunrise Camps']);
    expect(ov.candidates[0].fit).toContain('Youth camp');
  });

  it('refuses while paused, adds the opt-out line, and drafts a lead only once', async () => {
    const o = await lead('Sunrise Camps');
    const save = () => db.rpc<any>('admin_outreach_save_draft', { adminId: ADMIN, organizationId: o, subject: 'Hello', body: 'Hi Pat', fit: 'x', now: NOW });
    await expect(save()).rejects.toMatchObject({ reason: 'outreach_paused' });
    await on();
    const r = await save();
    const d = (await pg.query<any>(`select kind, status, body, details from portal.staff_drafts where id = $1`, [r.id])).rows[0];
    expect(d.kind).toBe('outreach');
    expect(d.body).toContain('Hi Pat');
    expect(d.body).toContain('just reply "no thanks"');
    expect(d.details.to).toBe('pat@sunrisecamps.example');
    expect((await pg.query<any>(`select origin from portal.organizations where id = $1`, [o])).rows[0].origin).toBe('outbound');
    await expect(save()).rejects.toMatchObject({ reason: 'conflict' });
    const ov = await db.rpc<any>('admin_outreach_overview', { adminId: ADMIN, now: NOW });
    expect(ov.candidates).toEqual([]);
    expect(ov.usedToday).toBe(1);
  });

  it('stops at the daily cap and refuses a suppressed lead', async () => {
    await on();
    await db.rpc('admin_outreach_settings_set', { adminId: ADMIN, dailyCap: 2, now: NOW });
    const a = await lead('Alpha'); const b = await lead('Beta'); const c = await lead('Gamma'); const dnc = await lead('Delta', { dnc: true });
    const save = (o: string) => db.rpc<any>('admin_outreach_save_draft', { adminId: ADMIN, organizationId: o, subject: 's', body: 'b', now: NOW });
    await expect(save(dnc)).rejects.toMatchObject({ reason: 'do_not_contact' });
    await save(a); await save(b);
    await expect(save(c)).rejects.toMatchObject({ reason: 'outreach_cap' });
    const ov = await db.rpc<any>('admin_outreach_overview', { adminId: ADMIN, now: NOW });
    expect(ov.leftToday).toBe(0);
    expect(ov.candidates).toEqual([]);
    // A new US Eastern day resets the count.
    expect((await db.rpc<any>('admin_outreach_overview', { adminId: ADMIN, now: TOMORROW })).leftToday).toBe(2);
  });

  it('marking an outreach draft Sent moves the lead to Contacted', async () => {
    await on();
    const o = await lead('Sunrise Camps');
    const r = await db.rpc<any>('admin_outreach_save_draft', { adminId: ADMIN, organizationId: o, subject: 's', body: 'b', now: NOW });
    expect(await db.rpc('admin_outreach_sent', { adminId: ADMIN, draftId: r.id, now: NOW })).toEqual({ moved: true });
    expect((await pg.query<any>(`select stage from portal.crm_deals where organization_id = $1`, [o])).rows[0].stage).toBe('contacted');
  });
});

describe('cold outreach (API)', () => {
  it('lists the popup data, drafts what the owner approves, and refuses everyone else', async () => {
    const a = await lead('Alpha'); const b = await lead('Beta');
    expect((await post('/api/admin/outreach/drafts', { organizationIds: [a] })).status).toBe(409); // paused
    expect((await post('/api/admin/outreach/settings', { paused: false }, asst)).status).toBe(403);
    expect((await post('/api/admin/outreach/settings', { paused: false })).status).toBe(200);
    const ov = await json(await ctx.call('/api/admin/outreach', { headers: admin }));
    expect(ov.candidates).toHaveLength(2);
    expect(ov.researchOn).toBe(false);
    expect((await post('/api/admin/outreach/drafts', { organizationIds: [a] }, asst)).status).toBe(403);
    const r = await json(await post('/api/admin/outreach/drafts', { organizationIds: [a, '00000000-0000-4000-8000-0000000000ff'] }));
    expect(r.drafted).toHaveLength(1);
    expect(r.skipped).toEqual([{ organizationId: '00000000-0000-4000-8000-0000000000ff', reason: 'not_on_list' }]);
    const drafts = await json(await ctx.call('/api/admin/drafts', { headers: admin }));
    expect(drafts.drafts[0].kind).toBe('outreach');
    expect(drafts.drafts[0].body).toContain('Hi Pat');
    // Marking it sent moves Alpha to Contacted; Beta stays.
    expect((await post(`/api/admin/drafts/${drafts.drafts[0].id}`, { status: 'sent' })).status).toBe(200);
    expect((await pg.query<any>(`select stage from portal.crm_deals where organization_id = $1`, [a])).rows[0].stage).toBe('contacted');
    expect((await pg.query<any>(`select stage from portal.crm_deals where organization_id = $1`, [b])).rows[0].stage).toBe('to_contact');
  });
});

describe('outreach writers', () => {
  const lead1 = { organizationId: '00000000-0000-4000-8000-000000000009', organizationName: 'Sunrise Camps', contactName: 'Pat Sunrise', contactEmail: 'p@x.example', title: 'Director', source: null, tags: [], need: null, fit: 'Tagged Youth camp' };
  const site = { brandName: 'Brand', ownerName: 'Owner', ownerTitle: 'Founder', contactEmail: 'h@x.example' };
  it('the template greets by first name and never includes the opt-out line itself', async () => {
    const d = await templateWriter(lead1, site);
    expect(d.body).toMatch(/^Hi Pat,/);
    expect(d.body).not.toContain('no thanks');
  });
  it('the Claude writer falls back to the template when the call fails', async () => {
    const w = claudeWriter({ anthropicKey: 'k', fetchFn: (async () => new Response('no', { status: 500 })) as typeof fetch });
    expect((await w(lead1, site)).writtenBy).toBe('template');
  });
  it('the Claude writer uses research and the model text when the calls work', async () => {
    const seen: string[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push(String(url));
      if (String(url).includes('firecrawl')) return new Response(JSON.stringify({ data: { web: [{ title: 'Sunrise', url: 'https://s.example', description: 'Camp staff training' }] } }));
      expect(String((init as any).body)).toContain('Camp staff training');
      return new Response(JSON.stringify({ content: [{ type: 'text', text: '{"subject":"Hi","body":"Hello Pat"}' }] }));
    }) as unknown as typeof fetch;
    const d = await claudeWriter({ anthropicKey: 'k', firecrawlKey: 'f', fetchFn: f })(lead1, site);
    expect(d).toMatchObject({ subject: 'Hi', body: 'Hello Pat', writtenBy: 'claude' });
    expect(d.research[0]).toContain('s.example');
    expect(seen).toHaveLength(2);
  });
});

describe('Claude status report (migration 0096)', () => {
  const report = (items: unknown[]) => post('/api/admin/outreach/report', { items });
  async function reserved(name: string) {
    const o = await lead(name);
    await on();
    await post('/api/admin/outreach/drafts', { organizationIds: [o], writer: 'claude' });
    return o;
  }
  it('reserves placeholders for a Claude chat, then drafted fills the text and keeps one opt-out line', async () => {
    const o = await reserved('Sunrise Camps');
    const before = (await pg.query<any>(`select body, details from portal.staff_drafts where organization_id = $1`, [o])).rows[0];
    expect(before.details.writtenBy).toBe('claude_chat');
    const r = await json(await report([{ organizationId: o, status: 'drafted', subject: 'Hello Pat', body: 'Hi Pat, a note.' }]));
    expect(r).toEqual({ applied: 1, skipped: [] });
    const d = (await pg.query<any>(`select subject, body, details from portal.staff_drafts where organization_id = $1`, [o])).rows[0];
    expect(d.subject).toBe('Hello Pat');
    expect(d.body.match(/no thanks/g)).toHaveLength(1);
    expect(d.details.inGmail).toBe(true);
    // Sending the same words twice does not stack the opt-out line.
    await report([{ organizationId: o, status: 'drafted', body: d.body }]);
    expect((await pg.query<any>(`select body from portal.staff_drafts where organization_id = $1`, [o])).rows[0].body.match(/no thanks/g)).toHaveLength(1);
  });
  it('sent and replied move the lead to Contacted; opted_out suppresses; skipped discards', async () => {
    const a = await reserved('Alpha'); const b = await reserved('Beta'); const c = await reserved('Gamma'); const e = await reserved('Delta');
    const r = await json(await report([
      { organizationId: a, status: 'sent' }, { organizationId: b, status: 'replied' },
      { organizationId: c, status: 'opted_out' }, { organizationId: e, status: 'skipped' },
      { organizationId: '00000000-0000-4000-8000-0000000000ff', status: 'sent' },
    ]));
    expect(r.applied).toBe(4);
    expect(r.skipped).toEqual([{ organizationId: '00000000-0000-4000-8000-0000000000ff', reason: 'no_draft' }]);
    const stage = async (o: string) => (await pg.query<any>(`select stage from portal.crm_deals where organization_id = $1`, [o])).rows[0].stage;
    const tl = (await pg.query<any>(`select kind, title from portal.crm_timeline where organization_id = $1 and kind = 'email'`, [b])).rows;
    expect(tl).toEqual([{ kind: 'email', title: 'Reply received' }]);
    expect(await stage(a)).toBe('contacted');
    expect(await stage(b)).toBe('contacted');
    expect(await stage(c)).toBe('to_contact');
    expect((await pg.query<any>(`select do_not_contact from portal.organizations where id = $1`, [c])).rows[0].do_not_contact).toBe(true);
    expect((await pg.query<any>(`select status from portal.staff_drafts where organization_id = $1`, [e])).rows[0].status).toBe('discarded');
  });
  it('is owner only', async () => {
    const o = await reserved('Sunrise Camps');
    expect((await post('/api/admin/outreach/report', { items: [{ organizationId: o, status: 'sent' }] }, asst)).status).toBe(403);
  });
});
