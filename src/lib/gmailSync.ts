import type { Db } from './db';
import { JOB_IDLE, JobFailed } from './jobHealth';
import { screenSender } from './leadScreen';

// Read-only mail sync (step 3 of docs/phases/email-steps-and-rules-2026-12-08.md). Every few minutes the Worker asks
// Gmail, through the GMAIL federated-credential binding, for new mail and stores plain text in portal.mail_* (migration
// 0110). The sync only reads; star, read, unread and Trash are separate actions (modifyThread). The first run reads the last 30 days a page at a
// time; after that it follows Gmail's history position, and starts the 30-day read again if Gmail says the position is
// too old. Email is untrusted data: only text is kept, and nothing in a message is ever followed.

export interface GmailFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const UPLOAD_API = 'https://gmail.googleapis.com/upload/gmail/v1/users/me';
/** Messages read per run. Each costs one request, and a Worker run has a request limit. */
export const BATCH = 25;
const BACKFILL_QUERY = 'newer_than:30d -in:spam -in:trash -in:chats';
const BODY_MAX = 100_000;
const TIMEOUT_MS = 8000;

export class GmailHttpError extends Error {
  constructor(public readonly status: number) {
    super(`gmail answered ${status}`);
    this.name = 'GmailHttpError';
  }
}

async function get<T>(g: GmailFetcher, path: string): Promise<T> {
  const res = await g.fetch(`${API}${path}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new GmailHttpError(res.status);
  return (await res.json()) as T;
}

/** What each action does to a conversation in Gmail, and the same labels to keep in the hub's copy. */
export const MAIL_ACTIONS = {
  star: { add: ['STARRED'], remove: [] as string[] },
  unstar: { add: [] as string[], remove: ['STARRED'] },
  read: { add: [] as string[], remove: ['UNREAD'] },
  unread: { add: ['UNREAD'], remove: [] as string[] },
  trash: { add: ['TRASH'], remove: ['INBOX'] },
  restore: { add: ['INBOX'], remove: ['TRASH'] },
} as const;
export type MailActionName = keyof typeof MAIL_ACTIONS;

/** Change one thread in Gmail (needs the gmail.modify scope). Delete is Trash, never a permanent delete. */
export async function modifyThread(g: GmailFetcher, threadId: string, action: MailActionName): Promise<void> {
  const a = MAIL_ACTIONS[action];
  const id = encodeURIComponent(threadId);
  const [path, body] =
    action === 'trash'
      ? [`/threads/${id}/trash`, undefined]
      : action === 'restore'
        ? [`/threads/${id}/untrash`, undefined]
        : [`/threads/${id}/modify`, JSON.stringify({ addLabelIds: a.add, removeLabelIds: a.remove })];
  const res = await g.fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new GmailHttpError(res.status);
}

async function send<T>(g: GmailFetcher, method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const res = await g.fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new GmailHttpError(res.status);
  return (res.status === 204 ? {} : await res.json().catch(() => ({}))) as T;
}

// ------------------------------------------------------------------------------------------ sending
export interface OutgoingMail {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  /** The same message as HTML (a signature with formatting). When set, the mail goes out as plain text plus HTML. */
  html?: string;
  /** Reply in this Gmail conversation: threads the message and sets In-Reply-To and References. */
  threadId?: string;
  /** Files sent with the message (a proposal PDF). The message then goes out as multipart/mixed. */
  attachments?: MailAttachment[];
  inReplyTo?: string;
  references?: string;
}

export interface MailAttachment {
  name: string;
  contentType: string;
  bytes: Uint8Array;
}

/** A header value may never carry a line break: that is how extra headers (Bcc, another To) get smuggled in. */
export class UnsafeHeader extends Error {
  constructor() {
    super('unsafe header');
    this.name = 'UnsafeHeader';
  }
}
const noBreaks = (v: string): string => {
  if (/[\r\n\u0085\u2028\u2029\0]/.test(v)) throw new UnsafeHeader();
  return v;
};
const ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
/** One plain address only. Display names are not accepted: the owner types addresses. */
export const cleanAddress = (v: string): string => {
  const a = noBreaks(v).trim();
  if (!ADDRESS.test(a) || a.length > 320) throw new UnsafeHeader();
  return a;
};
/** RFC 2047 so a subject with accents or emoji survives; plain ASCII is left as it is. */
const encodeSubject = (v: string): string => {
  const s = noBreaks(v).trim();
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `=?UTF-8?B?${btoa(bin)}?=`;
};
const toB64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64url = (bytes: Uint8Array): string => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A content type as stored for an upload; anything unusual is sent as a plain download. */
const safeType = (v: string): string => (/^[a-z0-9][\w.+-]*\/[a-z0-9][\w.+-]*$/i.test(v) ? v.toLowerCase() : 'application/octet-stream');
/** The file name for the Content-Disposition header: an ASCII fallback plus the exact name in RFC 2231 form. */
const dispositionName = (name: string): string => {
  const clean = noBreaks(name).trim().slice(0, 200) || 'attachment';
  // eslint-disable-next-line no-control-regex
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
};
const wrap76 = (b64: string) => b64.replace(/(.{76})/g, '$1\r\n');

/** The message as RFC 2822 text (UTF-8 plain text, optional HTML, optional files). Throws UnsafeHeader for anything that could add a header. */
export function buildMessage(m: OutgoingMail): string {
  const lines = [
    `From: ${cleanAddress(m.from)}`,
    `To: ${m.to.map(cleanAddress).join(', ')}`,
    ...(m.cc?.length ? [`Cc: ${m.cc.map(cleanAddress).join(', ')}`] : []),
    `Subject: ${encodeSubject(m.subject)}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${noBreaks(m.inReplyTo).trim()}`] : []),
    ...(m.references ? [`References: ${noBreaks(m.references).trim()}`] : []),
    'MIME-Version: 1.0',
  ];
  const part = (type: string, text: string) =>
    [`Content-Type: ${type}; charset="UTF-8"`, 'Content-Transfer-Encoding: base64', '', wrap76(toB64(new TextEncoder().encode(text.replace(/\r?\n/g, '\r\n'))))].join('\r\n');
  // The readable part: plain text, or plain text plus HTML.
  let content: string;
  if (m.html) {
    const boundary = `hub-${crypto.randomUUID()}`;
    content = [`Content-Type: multipart/alternative; boundary="${boundary}"`, '', `--${boundary}`, part('text/plain', m.body), `--${boundary}`, part('text/html', m.html), `--${boundary}--`, ''].join('\r\n');
  } else {
    content = part('text/plain', m.body);
  }
  if (m.attachments?.length) {
    const boundary = `hub-mixed-${crypto.randomUUID()}`;
    const files = m.attachments.map((a) =>
      [`Content-Type: ${safeType(a.contentType)}`, `Content-Disposition: attachment; ${dispositionName(a.name)}`, 'Content-Transfer-Encoding: base64', '', wrap76(toB64(a.bytes))].join('\r\n'),
    );
    content = [`Content-Type: multipart/mixed; boundary="${boundary}"`, '', `--${boundary}`, content, ...files.flatMap((f) => [`--${boundary}`, f]), `--${boundary}--`, ''].join('\r\n');
  }
  // content starts with its own Content-Type header line(s), then a blank line, then the body
  return `${lines.join('\r\n')}\r\n${content}`;
}

/** The message as Gmail wants it in a JSON body: base64url of the RFC 2822 text. */
export function buildRaw(m: OutgoingMail): string {
  return b64url(new TextEncoder().encode(buildMessage(m)));
}

/** The ids Gmail needs to thread a reply: Message-ID of the newest message, and the References chain so far. */
export async function replyHeaders(g: GmailFetcher, threadId: string): Promise<{ inReplyTo?: string; references?: string }> {
  const t = await get<{ messages?: { payload?: { headers?: { name: string; value: string }[] } }[] }>(
    g,
    `/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References`,
  );
  const last = t.messages?.[t.messages.length - 1];
  const h = (n: string) => last?.payload?.headers?.find((x) => x.name.toLowerCase() === n)?.value?.replace(/[\r\n]+/g, ' ').trim();
  const id = h('message-id');
  if (!id) return {};
  const prev = h('references');
  return { inReplyTo: id, references: [prev, id].filter(Boolean).join(' ').slice(-900) };
}

/** Send one message as the mailbox (needs the gmail.send scope). Returns Gmail's message id. */
export async function sendMail(g: GmailFetcher, m: OutgoingMail): Promise<{ id: string; threadId: string }> {
  if (m.attachments?.length) {
    // With files the message can be several MB: Gmail's upload address takes the message itself (up to 35 MB).
    const res = await g.fetch(`${UPLOAD_API}/messages/send?uploadType=media`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822', Accept: 'application/json' },
      body: buildMessage(m),
      signal: AbortSignal.timeout(TIMEOUT_MS * 3),
    });
    if (!res.ok) throw new GmailHttpError(res.status);
    return (await res.json()) as { id: string; threadId: string };
  }
  const raw = buildRaw(m);
  return send<{ id: string; threadId: string }>(g, 'POST', '/messages/send', { raw, ...(m.threadId ? { threadId: m.threadId } : {}) });
}

/** Folders: Gmail's own user labels (system labels such as INBOX are not folders here). */
export async function listUserLabels(g: GmailFetcher): Promise<{ id: string; name: string }[]> {
  const r = await get<{ labels?: { id: string; name: string; type?: string }[] }>(g, '/labels');
  return (r.labels ?? []).filter((l) => l.type === 'user').map((l) => ({ id: l.id, name: l.name }));
}
export const createLabel = (g: GmailFetcher, name: string) =>
  send<{ id: string; name: string }>(g, 'POST', '/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
export const deleteLabel = (g: GmailFetcher, id: string) => send<unknown>(g, 'DELETE', `/labels/${encodeURIComponent(id)}`);
/** Put a conversation in a folder or take it out, and any other label change, in one call. */
export const modifyThreadLabels = (g: GmailFetcher, threadId: string, add: string[], remove: string[]) =>
  send<unknown>(g, 'POST', `/threads/${encodeURIComponent(threadId)}/modify`, { addLabelIds: add, removeLabelIds: remove });

// ------------------------------------------------------------------------------------------ filters (hub rules)
export interface MailRule {
  id: string;
  field: 'from' | 'subject';
  value: string;
  labelId: string | null;
  star: boolean;
  markRead: boolean;
  skipInbox: boolean;
}
interface FreshMessage {
  id: string;
  threadId: string;
  direction: 'in' | 'out';
  fromName: string;
  fromEmail: string;
  subject: string;
}
const matches = (r: MailRule, m: FreshMessage) => (r.field === 'from' ? `${m.fromName} ${m.fromEmail}` : m.subject).toLowerCase().includes(r.value.toLowerCase());

/** Apply the owner's filters to mail that just arrived. One Gmail call per conversation. A failure is logged and the mail stays where it landed. */
export async function applyRules(db: Db, g: GmailFetcher, fresh: FreshMessage[]): Promise<void> {
  const incoming = fresh.filter((m) => m.direction === 'in');
  if (!incoming.length) return;
  const rules = await db.rpc<MailRule[]>('mail_rules_active', {});
  if (!rules.length) return;
  const byThread = new Map<string, { add: Set<string>; remove: Set<string> }>();
  for (const m of incoming) {
    for (const r of rules) {
      if (!matches(r, m)) continue;
      const t = byThread.get(m.threadId) ?? { add: new Set<string>(), remove: new Set<string>() };
      if (r.labelId) t.add.add(r.labelId);
      if (r.star) t.add.add('STARRED');
      if (r.markRead) t.remove.add('UNREAD');
      if (r.skipInbox) t.remove.add('INBOX');
      byThread.set(m.threadId, t);
    }
  }
  for (const [threadId, t] of byThread) {
    try {
      await modifyThreadLabels(g, threadId, [...t.add], [...t.remove]);
      await db.rpc('mail_apply_labels', { threadId, add: [...t.add], remove: [...t.remove] });
    } catch (e) {
      console.log(`mail rule not applied: ${e instanceof GmailHttpError ? `gmail_${e.status}` : 'error'}`);
    }
  }
}

// ------------------------------------------------------------------------------------------ reading one message
interface Part {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: Part[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part & { headers?: { name: string; value: string }[] };
}

export interface StoredMessage {
  id: string;
  threadId: string;
  direction: 'in' | 'out';
  fromName: string;
  fromEmail: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
  body: string;
  sentAt: string;
  labels: string[];
  attachments: number;
}

const b64 = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

/** Plain text from an HTML body: tags and scripts dropped, a few entities decoded. No markup is kept. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

function collect(part: Part | undefined, out: { plain: string[]; html: string[]; files: number }) {
  if (!part) return;
  if (part.filename) {
    out.files++;
    return;
  }
  if (part.body?.data && part.mimeType === 'text/plain') out.plain.push(b64(part.body.data));
  else if (part.body?.data && part.mimeType === 'text/html') out.html.push(b64(part.body.data));
  for (const p of part.parts ?? []) collect(p, out);
}

/** The HTML part of a Gmail message (several parts are joined), or null when it is plain text only. Capped at 400 KB. */
export function htmlOf(m: GmailMessage): string | null {
  const out = { plain: [] as string[], html: [] as string[], files: 0 };
  collect(m.payload, out);
  return out.html.length ? out.html.join('\n').slice(0, 400_000) : null;
}

/**
 * Like htmlOf, but also reads an HTML part that Gmail did not put inline. Gmail leaves bigger parts out of the message and
 * hands back an attachmentId instead (marketing and notification mail is often like this), so those are fetched here.
 */
export async function htmlOfFull(g: GmailFetcher, m: GmailMessage): Promise<string | null> {
  const inline = htmlOf(m);
  if (inline) return inline;
  const ids: string[] = [];
  const walk = (part: Part | undefined) => {
    if (!part) return;
    if (!part.filename && part.mimeType === 'text/html' && !part.body?.data && part.body?.attachmentId) ids.push(part.body.attachmentId);
    for (const p of part.parts ?? []) walk(p);
  };
  walk(m.payload);
  const out: string[] = [];
  for (const id of ids.slice(0, 4)) {
    try {
      const r = await get<{ data?: string }>(g, `/messages/${encodeURIComponent(m.id)}/attachments/${encodeURIComponent(id)}`);
      if (r.data) out.push(b64(r.data));
    } catch {
      /* the plain text stays */
    }
  }
  return out.length ? out.join('\n').slice(0, 400_000) : null;
}

/** "Name <a@b.c>" or "a@b.c" into a name and an address. */
export function parseAddress(value: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  if (m) return { name: m[1]!.trim(), email: m[2]!.trim().toLowerCase() };
  return { name: '', email: value.trim().toLowerCase() };
}
const addressList = (value: string | undefined): string[] =>
  (value ?? '')
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((x) => parseAddress(x).email)
    .filter(Boolean)
    .slice(0, 50);

export function toStored(m: GmailMessage, mailbox: string): StoredMessage {
  const header = (name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value;
  const from = parseAddress(header('from') ?? '');
  const out = { plain: [] as string[], html: [] as string[], files: 0 };
  collect(m.payload, out);
  const body = (out.plain.length ? out.plain.join('\n\n') : htmlToText(out.html.join('\n'))).slice(0, BODY_MAX);
  const labels = m.labelIds ?? [];
  return {
    id: m.id,
    threadId: m.threadId,
    direction: labels.includes('SENT') || from.email === mailbox.toLowerCase() ? 'out' : 'in',
    fromName: from.name,
    fromEmail: from.email,
    to: addressList(header('to')),
    cc: addressList(header('cc')),
    subject: (header('subject') ?? '').slice(0, 500),
    snippet: (m.snippet ?? '').slice(0, 500),
    body,
    sentAt: new Date(Number(m.internalDate) || Date.now()).toISOString(),
    labels,
    attachments: out.files,
  };
}

// ------------------------------------------------------------------------------------------ the sync
interface SyncState {
  mailbox: string | null;
  historyId: string | null;
  pageToken: string | null;
  backfillDone: boolean;
}

/** Check new senders for leads. The owner decides on the Leads page. A failure (for example before migration 0113) never fails the sync. */
async function screenLeads(db: Db, mailbox: string, messages: StoredMessage[], fresh: FreshMessage[]): Promise<void> {
  const ids = new Set(fresh.filter((m) => m.direction === 'in').map((m) => m.id));
  const senders = messages
    .filter((m) => ids.has(m.id) && m.fromEmail)
    .map((m) => screenSender({ email: m.fromEmail, name: m.fromName, subject: m.subject, snippet: m.snippet, body: m.body, toCount: m.to.length, threadId: m.threadId }));
  if (!senders.length) return;
  try {
    await db.rpc('mail_senders_screen', { mailbox, senders });
  } catch {
    console.log('mail lead check skipped');
  }
}

async function fetchAndStore(db: Db, g: GmailFetcher, mailbox: string, ids: string[]): Promise<{ n: number; fresh: FreshMessage[] }> {
  const messages: StoredMessage[] = [];
  for (const id of ids) {
    try {
      messages.push(toStored(await get<GmailMessage>(g, `/messages/${encodeURIComponent(id)}?format=full`), mailbox));
    } catch (e) {
      // A message deleted since it was listed is simply gone.
      if (e instanceof GmailHttpError && e.status === 404) continue;
      throw e;
    }
  }
  if (!messages.length) return { n: 0, fresh: [] };
  const r = await db.rpc<{ fresh?: FreshMessage[] }>('mail_store_messages', { messages });
  await screenLeads(db, mailbox, messages, r.fresh ?? []);
  return { n: messages.length, fresh: r.fresh ?? [] };
}

export interface SyncResult {
  stored: number;
  mode: 'first_read' | 'history' | 'restart';
}

/** One run. Throws JobFailed with a reason code; the caller flags it on Today. */
export async function syncMail(db: Db, g: GmailFetcher, now: Date): Promise<SyncResult> {
  const nowIso = now.toISOString();
  const state = await db.rpc<SyncState>('mail_sync_state_get', {});
  try {
    // Very first run: remember who the mailbox is and Gmail's position now, then read the last 30 days.
    if (!state.mailbox || !state.historyId) {
      const profile = await get<{ emailAddress: string; historyId: string }>(g, '/profile');
      await db.rpc('mail_sync_state_set', { mailbox: profile.emailAddress.toLowerCase(), historyId: profile.historyId, reset: true, now: nowIso });
      state.mailbox = profile.emailAddress.toLowerCase();
      state.historyId = profile.historyId;
      state.pageToken = null;
      state.backfillDone = false;
    }
    const mailbox = state.mailbox!;
    // Folders: keep the hub's list of Gmail labels current (also picks up folders made in Gmail itself).
    await listUserLabels(g).then((labels) => db.rpc('mail_labels_store', { labels }), () => undefined);

    if (!state.backfillDone) {
      const q = new URLSearchParams({ q: BACKFILL_QUERY, maxResults: String(BATCH) });
      if (state.pageToken) q.set('pageToken', state.pageToken);
      const list = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(g, `/messages?${q}`);
      const { n: stored } = await fetchAndStore(db, g, mailbox, (list.messages ?? []).map((x) => x.id));
      await db.rpc('mail_sync_state_set', {
        pageToken: list.nextPageToken ?? '',
        backfillDone: !list.nextPageToken,
        error: '',
        touched: true,
        now: nowIso,
      });
      return { stored, mode: 'first_read' };
    }

    // After that: what changed since the saved position.
    const ids = new Set<string>();
    let newest = state.historyId!;
    let page: string | undefined;
    try {
      for (let i = 0; i < 3; i++) {
        const q = new URLSearchParams({ startHistoryId: state.historyId!, maxResults: '100' });
        for (const t of ['messageAdded', 'labelAdded', 'labelRemoved']) q.append('historyTypes', t);
        if (page) q.set('pageToken', page);
        const h = await get<{
          history?: { messagesAdded?: { message: { id: string } }[]; labelsAdded?: { message: { id: string } }[]; labelsRemoved?: { message: { id: string } }[] }[];
          historyId?: string;
          nextPageToken?: string;
        }>(g, `/history?${q}`);
        for (const x of h.history ?? []) {
          for (const k of [x.messagesAdded, x.labelsAdded, x.labelsRemoved]) for (const e of k ?? []) ids.add(e.message.id);
        }
        if (h.historyId) newest = h.historyId;
        page = h.nextPageToken;
        if (!page) break;
      }
    } catch (e) {
      // Gmail keeps history for about a week. Older than that (404): read the last 30 days again, which is safe to repeat.
      if (e instanceof GmailHttpError && e.status === 404) {
        const profile = await get<{ historyId: string }>(g, '/profile');
        await db.rpc('mail_sync_state_set', { historyId: profile.historyId, reset: true, now: nowIso });
        return { stored: 0, mode: 'restart' };
      }
      throw e;
    }
    if (page || ids.size > BATCH * 2) {
      // More than one run can read: read the 30 days again a page at a time instead of dropping any.
      const profile = await get<{ historyId: string }>(g, '/profile');
      await db.rpc('mail_sync_state_set', { historyId: profile.historyId, reset: true, now: nowIso });
      return { stored: 0, mode: 'restart' };
    }
    const { n: stored, fresh } = await fetchAndStore(db, g, mailbox, [...ids]);
    await applyRules(db, g, fresh); // new mail only: the first 30-day read never runs filters
    await db.rpc('mail_sync_state_set', { historyId: newest, error: '', touched: true, now: nowIso });
    return { stored, mode: 'history' };
  } catch (e) {
    const reason = e instanceof GmailHttpError ? `gmail_${e.status}` : e instanceof JobFailed ? e.reason : 'mail_sync_error';
    await db.rpc('mail_sync_state_set', { error: reason, now: nowIso }).catch(() => undefined);
    throw new JobFailed(reason);
  }
}

/** The scheduled job: idle when no mailbox is connected in this environment. */
export async function runMailSync(db: Db, g: GmailFetcher | undefined, now: Date) {
  if (!g) return JOB_IDLE;
  const r = await syncMail(db, g, now);
  console.log(`mail sync: ${r.mode}, ${r.stored} messages`);
}
