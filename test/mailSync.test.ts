import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { JobFailed, JOB_IDLE } from '../src/lib/jobHealth';
import { htmlToText, parseAddress, runMailSync, syncMail, toStored, type GmailFetcher, type GmailMessage } from '../src/lib/gmailSync';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// Read-only mail sync (migration 0110, lib/gmailSync.ts) on the real migrations, with a fake Gmail.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const asOwner = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asAssistant = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const MAILBOX = 'saige@mail.example';
const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const NOW = new Date('2026-12-19T01:00:00Z');
let pg: PGlite;
let db: PgDb;

function msg(id: string, threadId: string, over: Partial<GmailMessage> & { from?: string; body?: string; subject?: string } = {}): GmailMessage {
  return {
    id,
    threadId,
    labelIds: over.labelIds ?? ['INBOX', 'UNREAD'],
    snippet: `snippet ${id}`,
    internalDate: String(Date.parse('2026-12-18T12:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 60000),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: over.from ?? 'Jordan P <jordan@camp.example>' },
        { name: 'To', value: MAILBOX },
        { name: 'Subject', value: over.subject ?? 'Hello' },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: enc(over.body ?? `Body of ${id}`) } }, { mimeType: 'application/pdf', filename: 'a.pdf', body: { attachmentId: 'x' } }],
    },
  };
}

/** A fake Gmail: a mailbox of messages, a history list and a count of requests. */
function gmail(opts: { messages: GmailMessage[]; history?: { ids: string[]; historyId: string }; historyStatus?: number; pageSize?: number }) {
  const calls: string[] = [];
  const g: GmailFetcher = {
    fetch: async (input) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/gmail/v1/users/me', '');
      calls.push(path + url.search);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (path === '/profile') return json({ emailAddress: MAILBOX, historyId: '100' });
      if (path === '/messages') {
        const size = Number(url.searchParams.get('maxResults'));
        const from = Number(url.searchParams.get('pageToken') ?? 0);
        const slice = opts.messages.slice(from, from + size);
        return json({ messages: slice.map((m) => ({ id: m.id })), nextPageToken: from + size < opts.messages.length ? String(from + size) : undefined });
      }
      if (path.startsWith('/messages/')) {
        const m = opts.messages.find((x) => x.id === decodeURIComponent(path.slice('/messages/'.length)));
        return m ? json(m) : json({}, 404);
      }
      if (path === '/history') {
        if (opts.historyStatus) return json({}, opts.historyStatus);
        return json({ history: (opts.history?.ids ?? []).map((id) => ({ messagesAdded: [{ message: { id } }] })), historyId: opts.history?.historyId ?? '100' });
      }
      return json({}, 404);
    },
  };
  return { g, calls };
}
const state = () => db.rpc<any>('mail_sync_state_get', {});
const list = (folder = 'inbox', q = '') => db.rpc<any>('admin_mail_threads', { adminId: OWNER, folder, q });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
});

describe('reading one message', () => {
  it('keeps plain text only, finds the direction and counts attachments', () => {
    const s = toStored(msg('1', 't1', { body: 'Hi there' }), MAILBOX);
    expect(s).toMatchObject({ direction: 'in', fromName: 'Jordan P', fromEmail: 'jordan@camp.example', body: 'Hi there', attachments: 1, to: [MAILBOX] });
    expect(toStored(msg('2', 't1', { labelIds: ['SENT'], from: MAILBOX }), MAILBOX).direction).toBe('out');
  });
  it('turns HTML into text with no markup or scripts, and parses addresses', () => {
    expect(htmlToText('<p>Hi <b>you</b></p><script>alert(1)</script><br>Bye &amp; thanks')).toBe('Hi you\n\nBye & thanks');
    expect(parseAddress('"Doe, Jo" <JO@X.test>')).toEqual({ name: 'Doe, Jo', email: 'jo@x.test' });
  });
});

describe('the sync', () => {
  it('reads the last 30 days a page at a time, then only what is new', async () => {
    const all = Array.from({ length: 30 }, (_, i) => msg(String(i + 1), `t${i + 1}`));
    const { g } = gmail({ messages: all, history: { ids: ['31'], historyId: '120' } });
    expect((await syncMail(db, g, NOW)).mode).toBe('first_read'); // 25 of 30
    expect((await state()).backfillDone).toBe(false);
    expect((await syncMail(db, g, NOW)).mode).toBe('first_read'); // the last 5
    const s = await state();
    expect(s).toMatchObject({ mailbox: MAILBOX, backfillDone: true, pageToken: null, lastError: null });
    expect((await list()).items).toHaveLength(30);
    all.push(msg('31', 't31'));
    const r = await syncMail(db, g, NOW);
    expect(r).toEqual({ stored: 1, mode: 'history' });
    expect((await state()).historyId).toBe('120');
    expect((await list()).items).toHaveLength(31);
  });

  it('runs the same message twice without doubling it, and refreshes a read mark', async () => {
    const a = msg('1', 't1');
    const { g } = gmail({ messages: [a], history: { ids: ['1'], historyId: '101' } });
    await syncMail(db, g, NOW);
    expect((await list()).items[0].unread).toBe(true);
    a.labelIds = ['INBOX']; // read in Gmail
    await syncMail(db, g, NOW);
    const l = await list();
    expect(l.items).toHaveLength(1);
    expect(l.items[0]).toMatchObject({ unread: false, messageCount: 1 });
  });

  it('groups a conversation, sorts inbox and sent, and searches', async () => {
    const msgs = [msg('1', 't1', { subject: 'Camp course' }), msg('2', 't1', { labelIds: ['SENT'], from: MAILBOX, subject: 'Re: Camp course' }), msg('3', 't2', { subject: 'Invoice', from: 'Pat <pat@other.example>' })];
    const { g } = gmail({ messages: msgs });
    await syncMail(db, g, NOW);
    const inbox = (await list('inbox')).items;
    expect(inbox.map((t: any) => t.subject)).toEqual(['Invoice', 'Camp course']);
    expect((await list('sent')).items.map((t: any) => t.id)).toEqual(['t1']);
    expect((await list('inbox', 'pat@other')).items.map((t: any) => t.id)).toEqual(['t2']);
    const t = await db.rpc<any>('admin_mail_thread', { adminId: OWNER, threadId: 't1' });
    expect(t.messages.map((m: any) => m.direction)).toEqual(['in', 'out']);
    expect(t.messages[0].body).toBe('Body of 1');
  });

  it('starts the 30-day read again when Gmail no longer has the saved position, and when too much changed', async () => {
    const msgs = [msg('1', 't1')];
    const old = gmail({ messages: msgs, historyStatus: 404 });
    await syncMail(db, old.g, NOW);
    expect((await syncMail(db, old.g, NOW)).mode).toBe('restart');
    expect((await state()).backfillDone).toBe(false);
    const many = gmail({ messages: msgs, history: { ids: Array.from({ length: 60 }, (_, i) => `x${i}`), historyId: '300' } });
    await syncMail(db, many.g, NOW); // finishes the repeat read
    expect((await syncMail(db, many.g, NOW)).mode).toBe('restart');
  });

  it('notes a Gmail refusal as a short reason code and flags the job', async () => {
    const g: GmailFetcher = { fetch: async () => new Response('{}', { status: 403 }) };
    await expect(syncMail(db, g, NOW)).rejects.toBeInstanceOf(JobFailed);
    expect((await state()).lastError).toBe('gmail_403');
  });

  it('is idle where no mailbox is connected', async () => {
    expect(await runMailSync(db, undefined, NOW)).toBe(JOB_IDLE);
  });
});

describe('who can read the mail', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(async () => {
    ctx = setup({ db });
    ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
    ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
    ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
    const { g } = gmail({ messages: [msg('1', 't1')] });
    await syncMail(db, g, NOW);
  });
  it('the owner reads the list and a conversation; the assistant and signed-out visitors cannot', async () => {
    const r = await ctx.call('/api/admin/email/threads', { headers: asOwner });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).items[0].id).toBe('t1');
    expect((await ctx.call('/api/admin/email/threads/t1', { headers: asOwner })).status).toBe(200);
    expect((await ctx.call('/api/admin/email/threads/nope', { headers: asOwner })).status).toBe(404);
    expect((await ctx.call('/api/admin/email/threads', { headers: asAssistant })).status).toBe(403);
    expect((await ctx.call('/api/admin/email/threads')).status).toBe(401);
  });
  it('the database refuses a non-owner too', async () => {
    const e = await db.rpc('admin_mail_threads', { adminId: ASSISTANT, folder: 'inbox' }).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(DbError);
  });
  it('Check now answers 503 without the Gmail binding', async () => {
    const r = await ctx.post('/api/admin/email/sync', {}, asOwner);
    expect(r.status).toBe(503);
  });
});

describe('star, read, unread and Trash', () => {
  let ctx: ReturnType<typeof setup>;
  let sent: { path: string; body: string | null }[];
  let status: number;
  beforeEach(async () => {
    sent = [];
    status = 200;
    const fake: GmailFetcher = {
      fetch: async (input, init) => {
        sent.push({ path: new URL(String(input)).pathname.replace('/gmail/v1/users/me', ''), body: (init?.body as string) ?? null });
        return new Response('{}', { status });
      },
    };
    ctx = setup({ db, env: { GMAIL: fake } as never });
    ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
    ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
    ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
    const { g } = gmail({ messages: [msg('1', 't1'), msg('2', 't2')] });
    await syncMail(db, g, NOW);
  });
  const act = (id: string, action: string, headers: Record<string, string> = asOwner) => ctx.post(`/api/admin/email/threads/${id}/action`, { action }, headers);

  it('stars a conversation in Gmail and in the hub, and lists it under Starred', async () => {
    expect((await act('t1', 'star')).status).toBe(200);
    expect(sent[0]).toEqual({ path: '/threads/t1/modify', body: JSON.stringify({ addLabelIds: ['STARRED'], removeLabelIds: [] }) });
    expect((await list('starred')).items.map((i: any) => i.id)).toEqual(['t1']);
    expect((await list('inbox')).items.find((i: any) => i.id === 't1').starred).toBe(true);
    await act('t1', 'unstar');
    expect((await list('starred')).items).toHaveLength(0);
  });
  it('marks read and unread', async () => {
    expect((await list()).items.every((i: any) => i.unread)).toBe(true);
    await act('t1', 'read');
    expect((await list()).items.find((i: any) => i.id === 't1').unread).toBe(false);
    await act('t1', 'unread');
    expect((await list()).items.find((i: any) => i.id === 't1').unread).toBe(true);
  });
  it('Delete moves to Trash (never a permanent delete) and Restore brings it back', async () => {
    expect((await act('t2', 'trash')).status).toBe(200);
    expect(sent[0]).toEqual({ path: '/threads/t2/trash', body: null });
    expect((await list('inbox')).items.map((i: any) => i.id)).toEqual(['t1']);
    expect((await list('trash')).items.map((i: any) => i.id)).toEqual(['t2']);
    expect((await act('t2', 'restore')).status).toBe(200);
    expect(sent[1]?.path).toBe('/threads/t2/untrash');
    expect((await list('inbox')).items).toHaveLength(2);
    expect((await list('trash')).items).toHaveLength(0);
  });
  it('changes nothing here when Gmail refuses, and says why', async () => {
    status = 403;
    const r = await act('t1', 'star');
    expect(r.status).toBe(502);
    expect(((await r.json()) as any).error).toBe('gmail_read_only');
    expect((await list('starred')).items).toHaveLength(0);
  });
  it('is owner only, needs a real conversation and a known action', async () => {
    expect((await act('t1', 'star', asAssistant)).status).toBe(403);
    expect((await act('nope', 'star')).status).toBe(404);
    expect((await act('t1', 'explode')).status).toBe(400);
    expect(sent).toHaveLength(0);
  });
});
