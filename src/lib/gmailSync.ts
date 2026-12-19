import type { Db } from './db';
import { JOB_IDLE, JobFailed } from './jobHealth';

// Read-only mail sync (step 3 of docs/phases/email-steps-and-rules-2026-12-08.md). Every few minutes the Worker asks
// Gmail, through the GMAIL federated-credential binding, for new mail and stores plain text in portal.mail_* (migration
// 0110). The sync only reads; star, read, unread and Trash are separate actions (modifyThread). The first run reads the last 30 days a page at a
// time; after that it follows Gmail's history position, and starts the 30-day read again if Gmail says the position is
// too old. Email is untrusted data: only text is kept, and nothing in a message is ever followed.

export interface GmailFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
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

async function fetchAndStore(db: Db, g: GmailFetcher, mailbox: string, ids: string[]): Promise<number> {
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
  if (messages.length) await db.rpc('mail_store_messages', { messages });
  return messages.length;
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

    if (!state.backfillDone) {
      const q = new URLSearchParams({ q: BACKFILL_QUERY, maxResults: String(BATCH) });
      if (state.pageToken) q.set('pageToken', state.pageToken);
      const list = await get<{ messages?: { id: string }[]; nextPageToken?: string }>(g, `/messages?${q}`);
      const stored = await fetchAndStore(db, g, mailbox, (list.messages ?? []).map((x) => x.id));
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
    const stored = await fetchAndStore(db, g, mailbox, [...ids]);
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
