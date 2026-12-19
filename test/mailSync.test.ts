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
function gmail(opts: { messages: GmailMessage[]; history?: { ids: string[]; historyId: string }; historyStatus?: number; pageSize?: number; labels?: { id: string; name: string; type: string }[] }) {
  const calls: string[] = [];
  const posts: { path: string; body: any }[] = [];
  const g: GmailFetcher = {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace('/gmail/v1/users/me', '');
      calls.push(path + url.search);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (init?.method === 'POST') {
        posts.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
        return json({});
      }
      if (path === '/labels') return json({ labels: opts.labels ?? [] });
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
  return { g, calls, posts };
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
  it('counts the unread inbox conversations for the menu, for the owner only', async () => {
    const r = await ctx.call('/api/admin/email/unread', { headers: asOwner });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).unread).toBe(1);
    expect((await ctx.call('/api/admin/email/unread', { headers: asAssistant })).status).toBe(403);
    expect((await ctx.call('/api/admin/email/unread')).status).toBe(401);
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


describe('lead check', () => {
  const lead = (subject: string, from: string) => msg('9', 't9', { subject, from, body: 'Can we talk about a training course and your rates?' });
  it('lists a likely lead from new mail and adds it as a normal lead when the owner says so', async () => {
    const { g } = gmail({ messages: [lead('Training course for our staff?', 'Sam Roe <sam@school.example>')] });
    await syncMail(db, g, NOW);
    const l = await db.rpc<any>('admin_mail_leads', { adminId: OWNER });
    expect(l.pending).toBe(1);
    expect(l.items[0].email).toBe('sam@school.example');
    expect(l.items[0].reasons.length).toBeGreaterThan(0);
    const r = await db.rpc<any>('admin_mail_lead_decide', { adminId: OWNER, email: 'sam@school.example', action: 'add' });
    expect(r.status).toBe('lead');
    expect(r.organizationId).toBeTruthy();
    expect((await db.rpc<any>('admin_mail_leads', { adminId: OWNER })).pending).toBe(0);
    const decided = await db.rpc<any>('admin_mail_leads', { adminId: OWNER, state: 'decided' });
    expect(decided.items[0].status).toBe('lead');
    const known = await db.rpc<any>('mail_senders_screen', { mailbox: MAILBOX, senders: [{ email: 'sam@school.example', name: 'Sam', score: 5, reasons: ['x'], auto: false }] });
    expect(known.screened).toBe(0);
    expect((await db.rpc<any>('admin_mail_leads', { adminId: OWNER })).pending).toBe(0);
  });
  it('files automatic senders as not a lead at once, and the owner can reopen or block', async () => {
    const { g } = gmail({ messages: [msg('8', 't8', { from: 'Shop <noreply@shop.example>', subject: 'Your order' })] });
    await syncMail(db, g, NOW);
    expect((await db.rpc<any>('admin_mail_leads', { adminId: OWNER })).pending).toBe(0);
    const d = await db.rpc<any>('admin_mail_leads', { adminId: OWNER, state: 'decided' });
    expect(d.items[0]).toMatchObject({ email: 'noreply@shop.example', status: 'not_lead', auto: true });
    expect((await db.rpc<any>('admin_mail_lead_decide', { adminId: OWNER, email: 'noreply@shop.example', action: 'reopen' })).status).toBe('pending');
    expect((await db.rpc<any>('admin_mail_lead_decide', { adminId: OWNER, email: 'noreply@shop.example', action: 'block' })).status).toBe('blocked');
  });
  it('is owner only', async () => {
    const e = await db.rpc('admin_mail_leads', { adminId: ASSISTANT }).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(DbError);
  });
});

describe('folders and filters', () => {
  const FOLDER = { id: 'Label_7', name: 'Camps', type: 'user' };
  it('keeps Gmail user labels as folders and ignores system labels', async () => {
    const { g } = gmail({ messages: [], labels: [FOLDER, { id: 'INBOX', name: 'INBOX', type: 'system' }] });
    await syncMail(db, g, NOW);
    expect(await db.rpc('admin_mail_labels', { adminId: OWNER })).toEqual({ items: [{ id: 'Label_7', name: 'Camps' }] });
  });

  it('runs filters on new mail only, never on the first 30-day read', async () => {
    const old = msg('1', 't1', { from: 'Old <old@camp.example>' });
    const all = [old];
    const { g, posts } = gmail({ messages: all, labels: [FOLDER], history: { ids: ['2'], historyId: '120' } });
    await syncMail(db, g, NOW); // first read, stores the old message
    await db.rpc('admin_mail_rule_save', { adminId: OWNER, name: 'Camps', field: 'from', value: '@camp.example', labelId: 'Label_7', star: true, markRead: true, skipInbox: true });
    expect(posts).toHaveLength(0); // the rule did not touch the old mail
    all.push(msg('2', 't2', { from: 'New <new@camp.example>' }), msg('3', 't3', { from: 'Else <x@other.example>' }));
    (g as any); // history lists message 2 only
    const r = await syncMail(db, g, NOW);
    expect(r.mode).toBe('history');
    expect(posts).toEqual([{ path: '/threads/t2/modify', body: { addLabelIds: ['Label_7', 'STARRED'], removeLabelIds: ['UNREAD', 'INBOX'] } }]);
    const inFolder = await db.rpc<any>('admin_mail_threads', { adminId: OWNER, folder: 'label:Label_7' });
    expect(inFolder.items.map((i: any) => i.id)).toEqual(['t2']);
    expect(inFolder.items[0]).toMatchObject({ unread: false, starred: true });
    expect((await list('inbox')).items.find((i: any) => i.id === 't1').starred).toBe(false);
  });

  it('subject filters match too, and a filter that cannot reach Gmail does not stop the sync', async () => {
    const all = [msg('1', 't1')];
    const f = gmail({ messages: all, history: { ids: ['2'], historyId: '120' } });
    await syncMail(db, f.g, NOW);
    await db.rpc('admin_mail_rule_save', { adminId: OWNER, field: 'subject', value: 'invoice', star: true });
    all.push(msg('2', 't2', { subject: 'Your Invoice 12' }));
    const failing: GmailFetcher = { fetch: (i, init) => (init?.method === 'POST' ? Promise.resolve(new Response('{}', { status: 500 })) : f.g.fetch(i, init)) };
    expect((await syncMail(db, failing, NOW)).stored).toBe(1);
    expect((await state()).lastError).toBeNull();
  });

  describe('through the API', () => {
    let ctx: ReturnType<typeof setup>;
    let posts: { method: string; path: string; body: any }[];
    beforeEach(async () => {
      posts = [];
      const fake: GmailFetcher = {
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname.replace('/gmail/v1/users/me', '');
          posts.push({ method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(String(init.body)) : null });
          if (path === '/labels' && init?.method === 'POST') return new Response(JSON.stringify({ id: 'Label_9', name: JSON.parse(String(init.body)).name }), { status: 200 });
          return new Response('{}', { status: 200 });
        },
      };
      ctx = setup({ db, env: { GMAIL: fake } as never });
      ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
      ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
      ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
      await syncMail(db, gmail({ messages: [msg('1', 't1')] }).g, NOW);
    });
    it('makes a folder in Gmail, files a conversation in it and takes it out again', async () => {
      const made = await ctx.post('/api/admin/email/labels', { name: 'Clients' }, asOwner);
      expect(made.status).toBe(200);
      expect(posts.at(-1)).toEqual({ method: 'POST', path: '/labels', body: { name: 'Clients', labelListVisibility: 'labelShow', messageListVisibility: 'show' } });
      const labels = (await (await ctx.call('/api/admin/email/labels', { headers: asOwner })).json()) as any;
      expect(labels.items).toEqual([{ id: 'Label_9', name: 'Clients' }]);
      expect((await ctx.post('/api/admin/email/threads/t1/label', { labelId: 'Label_9', on: true }, asOwner)).status).toBe(200);
      expect(posts.at(-1)?.body).toEqual({ addLabelIds: ['Label_9'], removeLabelIds: [] });
      expect(((await (await ctx.call('/api/admin/email/threads/t1', { headers: asOwner })).json()) as any).labels).toEqual(['Label_9']);
      expect((await list('label:Label_9')).items).toHaveLength(1);
      await ctx.post('/api/admin/email/threads/t1/label', { labelId: 'Label_9', on: false }, asOwner);
      expect((await list('label:Label_9')).items).toHaveLength(0);
      expect((await ctx.post('/api/admin/email/threads/t1/label', { labelId: 'Nope', on: true }, asOwner)).status).toBe(404);
    });
    it('deleting a folder removes it in Gmail and clears it from filters', async () => {
      await ctx.post('/api/admin/email/labels', { name: 'Clients' }, asOwner);
      await ctx.post('/api/admin/email/rules', { field: 'from', value: 'jordan', labelId: 'Label_9', star: true }, asOwner);
      const del = await ctx.call('/api/admin/email/labels/Label_9', { method: 'DELETE', headers: { ...asOwner, 'Content-Type': 'application/json' } });
      expect(del.status).toBe(200);
      expect(posts.at(-1)).toMatchObject({ method: 'DELETE', path: '/labels/Label_9' });
      const rules = (await (await ctx.call('/api/admin/email/rules', { headers: asOwner })).json()) as any;
      expect(rules.items[0]).toMatchObject({ labelId: null, star: true, enabled: true });
    });
    it('saves, lists and deletes filters; a filter must do something; only the owner may', async () => {
      const saved = await ctx.post('/api/admin/email/rules', { name: 'Jordan', field: 'from', value: 'jordan@', star: true }, asOwner);
      expect(saved.status).toBe(200);
      const id = ((await saved.json()) as any).id;
      expect(((await (await ctx.call('/api/admin/email/rules', { headers: asOwner })).json()) as any).items).toHaveLength(1);
      expect((await ctx.post('/api/admin/email/rules', { field: 'from', value: 'x' }, asOwner)).status).toBe(400);
      expect((await ctx.post('/api/admin/email/rules', { field: 'from', value: 'x', star: true }, asAssistant)).status).toBe(403);
      expect((await ctx.call(`/api/admin/email/rules/${id}`, { method: 'DELETE', headers: { ...asOwner, 'Content-Type': 'application/json' } })).status).toBe(200);
      expect(((await (await ctx.call('/api/admin/email/rules', { headers: asOwner })).json()) as any).items).toHaveLength(0);
    });
  });
});
