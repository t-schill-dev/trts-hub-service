import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app';
import { DbError } from '../lib/db';
import { sameSecret } from './documenso';

// Tally intake form webhook. Tally POSTs one JSON event per submission to POST /api/webhooks/tally and
// signs the raw body with the signing secret set in its webhook settings (HMAC SHA-256, base64, in the
// Tally-Signature header). The route is public (no portal session): the signature is the only check, so
// it is verified in constant time before the body is read or stored.
//
// Stored: the answers, matched to a contact or client by the email answer, as a staff-only submission,
// a private note "What their project is about" and a timeline line. Answers are untrusted text: markup
// and control characters are removed, sizes are limited, and the answers are never logged or passed on.
// The Tally event id is the replay key (a redelivered event is stored once).

export const tallyWebhookRoutes = new Hono<AppEnv>();

const MAX_BODY = 200_000;
const MAX_FIELDS = 80;
const MAX_LABEL = 200;
const MAX_VALUE = 2000;
const NOTE_MAX = 9000;

const field = z.object({
  label: z.unknown().optional(),
  type: z.string().max(60).optional(),
  value: z.unknown().optional(),
  options: z.array(z.object({ id: z.unknown(), text: z.unknown() })).max(200).optional(),
});
const eventBody = z.object({
  eventId: z.string().min(1).max(200),
  eventType: z.string().max(80),
  data: z
    .object({
      formId: z.string().max(200).optional(),
      fields: z.array(field).max(300),
    })
    .optional(),
});

async function signatureBase64(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Plain text only: no tags, no control characters, no runs of blank lines, cut to max. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

function valueText(f: z.infer<typeof field>): string {
  const names = new Map<string, string>();
  for (const o of f.options ?? []) if (typeof o.id === 'string') names.set(o.id, cleanText(o.text, 200));
  const one = (x: unknown): string => {
    if (typeof x === 'string') return cleanText(names.get(x) ?? x, MAX_VALUE);
    if (typeof x === 'number' && Number.isFinite(x)) return String(x);
    if (typeof x === 'boolean') return x ? 'Yes' : 'No';
    // File uploads: the file's name only, never its address.
    if (x && typeof x === 'object' && 'name' in x) return cleanText((x as { name: unknown }).name, 200);
    return '';
  };
  const v = f.value;
  const text = Array.isArray(v) ? v.map(one).filter(Boolean).join(', ') : one(v);
  return text.slice(0, MAX_VALUE);
}

tallyWebhookRoutes.post('/tally', async (c) => {
  const secret = c.env.TALLY_SIGNING_SECRET;
  if (!secret) {
    console.error('webhook refused: TALLY_SIGNING_SECRET is not set');
    return c.json({ error: 'not_configured' }, 503);
  }
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > MAX_BODY) return c.json({ error: 'too_large' }, 413);
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) return c.json({ error: 'too_large' }, 413);
  const given = c.req.header('tally-signature') ?? '';
  if (!given || !sameSecret(given, await signatureBase64(secret, raw))) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return c.json({ error: 'invalid_input' }, 400);
  }
  const parsed = eventBody.safeParse(json);
  if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
  const e = parsed.data;
  if (e.eventType !== 'FORM_RESPONSE') return c.json({ ok: true, stored: false });
  if (!e.data) return c.json({ error: 'invalid_input' }, 400);

  let email = '';
  const answers: { label: string; value: string }[] = [];
  for (const f of e.data.fields) {
    const value = valueText(f);
    if (f.type === 'INPUT_EMAIL' && !email) {
      const candidate = value.toLowerCase();
      if (/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(candidate) && candidate.length <= 320) email = candidate;
    }
    const label = cleanText(f.label, MAX_LABEL);
    if (value && label && answers.length < MAX_FIELDS) answers.push({ label, value });
  }
  // No email, no match: acknowledged so Tally does not retry, and nothing is kept.
  if (!email) return c.json({ ok: true, stored: false });

  let note = '';
  for (const a of answers) {
    const line = `${a.label}\n${a.value}\n\n`;
    if (note.length + line.length > NOTE_MAX) break;
    note += line;
  }

  try {
    const r = await c.get('deps').db.rpc<{ stored: boolean }>('crm_intake_answers', {
      eventId: e.eventId,
      formId: e.data.formId ?? null,
      email,
      answers,
      note: note.trim() || null,
    });
    return c.json({ ok: true, stored: r.stored });
  } catch (err) {
    if (err instanceof DbError) return c.json({ error: 'invalid_input' }, 400);
    throw err;
  }
});
