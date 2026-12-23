import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildRaw, syncMail, UnsafeHeader, type GmailFetcher, type GmailMessage } from '../src/lib/gmailSync';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Sending from the hub (routes/mail.ts POST /email/send, lib/gmailSync.ts sendMail, migration 0114) with a fake Gmail.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const asOwner = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asAssistant = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const MAILBOX = 'saige@mail.example';
const NOW = new Date('2026-12-19T01:00:00Z');
const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const decodeRaw = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');
let pg: PGlite;
let db: PgDb;

const inbound: GmailMessage = {
  id: 'm1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], snippet: 's', internalDate: String(Date.parse('2026-12-18T12:00:00Z')),
  payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Jordan P <jordan@camp.example>' }, { name: 'To', value: MAILBOX }, { name: 'Subject', value: 'Hello' }], body: { data: enc('Hi') } },
};

describe('building the message', () => {
  const base = { from: MAILBOX, to: ['a@x.test'], subject: 'Hello', body: 'Line one\nLine two' };
  it('encodes headers and body as UTF-8 and keeps replies in the conversation headers', () => {
    const text = decodeRaw(buildRaw({ ...base, cc: ['c@x.test'], subject: 'Café ☕', inReplyTo: '<abc@mail.x>', references: '<old@mail.x> <abc@mail.x>' }));
    expect(text).toContain(`From: ${MAILBOX}\r\nTo: a@x.test\r\nCc: c@x.test\r\n`);
    expect(text).toContain('Subject: =?UTF-8?B?');
    expect(text).toContain('In-Reply-To: <abc@mail.x>\r\nReferences: <old@mail.x> <abc@mail.x>');
    const body = text.split('\r\n\r\n')[1]!;
    expect(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe('Line one\r\nLine two');
  });
  it('refuses anything that could add a header or a recipient', () => {
    for (const bad of [{ subject: 'Hi\r\nBcc: x@y.test' }, { to: ['a@x.test\nBcc: b@y.test'] }, { to: ['a@x.test, b@y.test'] }, { to: ['Name <a@x.test>'] }, { cc: ['a@x.test\r'] }]) {
      expect(() => buildRaw({ ...base, ...bad })).toThrow(UnsafeHeader);
    }
  });
});

describe('POST /email/send', () => {
  let ctx: ReturnType<typeof setup>;
  let sends: { raw: string; threadId?: string }[];
  let status: number;
  beforeEach(async () => {
    pg = await freshDatabase();
    db = new PgDb(pg);
    await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
    sends = [];
    status = 200;
    const fake: GmailFetcher = {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname.replace('/gmail/v1/users/me', '');
        const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
        if (path === '/messages/send') {
          if (status !== 200) return json({}, status);
          sends.push(JSON.parse(String(init?.body)));
          return json({ id: 'sent1', threadId: sends.at(-1)!.threadId ?? 'tnew' });
        }
        if (path === '/profile') return json({ emailAddress: MAILBOX, historyId: '100' });
        if (path === '/threads/t1') return json({ messages: [{ payload: { headers: [{ name: 'Message-ID', value: '<abc@mail.x>' }, { name: 'References', value: '<old@mail.x>' }] } }] });
        if (path === '/messages') return json({ messages: [] });
        if (path === '/history') return json({ history: [], historyId: '101' });
        if (path === '/labels') return json({ labels: [] });
        return json({}, 404);
      },
    };
    ctx = setup({ db, env: { GMAIL: fake } as never });
    ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
    ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
    ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
    const seed: GmailFetcher = { fetch: async (input) => {
      const path = new URL(String(input)).pathname.replace('/gmail/v1/users/me', '');
      if (path === '/profile') return new Response(JSON.stringify({ emailAddress: MAILBOX, historyId: '100' }));
      if (path === '/messages') return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }));
      if (path === '/messages/m1') return new Response(JSON.stringify(inbound));
      return new Response('{}', { status: 404 });
    } };
    await syncMail(db, seed, NOW);
  });
  const post = (body: unknown, h = asOwner) => ctx.post('/api/admin/email/send', body, h);

  it('the owner switch disconnects and reconnects the mailbox (migration 0122)', async () => {
    const conn = (enabled: boolean, h = asOwner) => ctx.post('/api/admin/email/connection', { enabled }, h);
    expect((await ctx.call('/api/admin/email/connection', { headers: asOwner })).status).toBe(200);
    expect((await conn(false, asAssistant)).status).toBe(403);
    expect((await conn(false)).status).toBe(200);
    const off = await ctx.call('/api/admin/email/connection', { headers: asOwner });
    expect(off.status).toBe(503);
    expect(await off.json()).toMatchObject({ connected: false, available: true, paused: true });
    expect((await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' })).status).toBe(503);
    expect(sends).toHaveLength(0);
    expect((await conn(true)).status).toBe(200);
    expect((await ctx.call('/api/admin/email/connection', { headers: asOwner })).status).toBe(200);
    expect((await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' })).status).toBe(200);
  });
  it('sends a new message from the mailbox, owner only', async () => {
    expect((await post({ to: ['jordan@camp.example'], subject: 'Hi', body: 'Hello' })).status).toBe(200);
    expect(decodeRaw(sends[0]!.raw)).toContain(`From: ${MAILBOX}\r\nTo: jordan@camp.example\r\nSubject: Hi`);
    expect(sends[0]!.threadId).toBeUndefined();
    expect((await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' }, asAssistant)).status).toBe(403);
    expect((await ctx.post('/api/admin/email/send', { to: ['a@x.test'], subject: 'Hi', body: 'x' })).status).toBe(401);
  });
  it('adds the chosen signature as plain text and HTML, and refuses an unknown one', async () => {
    expect((await post({ to: ['jordan@camp.example'], subject: 'Hi', body: 'Hello <b>there</b>\n\nSee https://x.test/a.', signature: 'general' })).status).toBe(200);
    const raw = decodeRaw(sends[0]!.raw);
    expect(raw).toContain('multipart/alternative');
    const parts = [...raw.matchAll(/Content-Type: (text\/\w+); charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([^-]+)/g)].map((m) => [m[1], Buffer.from(m[2]!.replace(/\s/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n')]);
    expect(parts[0]![1]).toContain('-- \nSaige Schill\nInstructional Designer');
    expect(parts[1]![1]).toContain('&lt;b&gt;there&lt;/b&gt;');
    expect(parts[1]![1]).toContain('<a href="https://x.test/a">');
    expect(parts[1]![1]).toContain('TRAUMA RESPONSIVE TRAINING SOLUTIONS LLC');
    expect((await post({ to: ['jordan@camp.example'], subject: 'Hi', body: 'Hello', signature: 'nope' })).status).toBe(400);
    expect(sends).toHaveLength(1);
  });
  it('lists the three signatures, owner only', async () => {
    const r = await ctx.call('/api/admin/email/signatures', { headers: asOwner });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { signatures: { key: string }[] }).signatures.map((x) => x.key)).toEqual(['general', 'friendly', 'trauma']);
    expect((await ctx.call('/api/admin/email/signatures', { headers: asAssistant })).status).toBe(403);
  });
  it('a reply goes into the same conversation with In-Reply-To and References', async () => {
    expect((await post({ to: ['jordan@camp.example'], subject: 'Re: Hello', body: 'Thanks', replyToThreadId: 't1' })).status).toBe(200);
    expect(sends[0]!.threadId).toBe('t1');
    expect(decodeRaw(sends[0]!.raw)).toContain('In-Reply-To: <abc@mail.x>\r\nReferences: <old@mail.x> <abc@mail.x>');
    expect((await post({ to: ['a@x.test'], subject: 'Re: x', body: 'x', replyToThreadId: 'nope' })).status).toBe(404);
  });
  it('rejects bad input and header injection before Gmail is called', async () => {
    expect((await post({ to: [], subject: 'Hi', body: 'x' })).status).toBe(400);
    expect((await post({ to: ['a@x.test'], subject: 'Hi\r\nBcc: z@y.test', body: 'x' })).status).toBe(400);
    expect((await post({ to: ['a@x.test, b@y.test'], subject: 'Hi', body: 'x' })).status).toBe(400);
    expect(sends).toHaveLength(0);
  });
  it('does not write to someone marked do not contact', async () => {
    const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle) values ('Camp', 'lead') returning id`)).rows[0]!.id;
    await pg.query(`insert into portal.crm_contacts (organization_id, name, email, is_main) values ($1, 'Jordan', 'jordan@camp.example', true)`, [org]);
    await pg.query(`update portal.organizations set do_not_contact = true where id = $1`, [org]);
    const r = await post({ to: ['jordan@camp.example'], subject: 'Hi', body: 'x' });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).error).toBe('do_not_contact');
    expect(sends).toHaveLength(0);
  });
  it('stops at the daily cap', async () => {
    await pg.query(`insert into portal.mail_threads (id, last_message_at) values ('tx', now())`);
    for (let i = 0; i < 50; i += 1) {
      await pg.query(`insert into portal.mail_messages (id, thread_id, direction, sent_at) values ($1, 'tx', 'out', now())`, [`o${i}`]);
    }
    const r = await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' });
    expect(r.status).toBe(429);
    expect(sends).toHaveLength(0);
  });
  it('says when Google has not allowed sending yet, or refused', async () => {
    status = 403;
    expect(((await (await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' })).json()) as any).error).toBe('gmail_scope_missing');
    status = 500;
    expect(((await (await post({ to: ['a@x.test'], subject: 'Hi', body: 'x' })).json()) as any).error).toBe('gmail_refused');
  });
});
