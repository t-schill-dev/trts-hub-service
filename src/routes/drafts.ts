import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';
import { AI_MAX_TOKENS, AiError, DEFAULT_AI_MODEL, maskText, unmask } from '../lib/aiStart';
import { REFINE_SYSTEM, refinePrompt } from '../lib/draftRefine';

// Staff drafts (A5 welcome after a Won deal, A9 weekly update). Text only, for the owner to review and send by hand.
// Any staff member can read; only the owner marks one sent, discards it or brings it back. Nothing is sent from here.

const admin = new Hono<AppEnv>();
admin.use('/drafts', requireAdmin, requireAal2);
admin.use('/drafts/*', requireAdmin, requireAal2);
const rpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get('/drafts', handle(async (c) => send(c, api.staffDraftsResponse, await rpc(c, 'admin_list_drafts'))));
admin.post(
  '/drafts/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.resolveDraftRequest);
    const draftId = pathId(c);
    const r = await rpc(c, 'admin_resolve_draft', { ...b, draftId });
    // A first-touch outreach draft marked Sent moves its lead from To contact to Contacted (other drafts: nothing happens).
    if (b.status === 'sent') await rpc(c, 'admin_outreach_sent', { draftId });
    return send(c, api.resolveDraftResponse, r);
  }),
);

// Edit a draft's text before sending it by hand (migration 0116). Owner only. Nothing is sent.
admin.put(
  '/drafts/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.updateDraftRequest);
    return c.json(await rpc(c, 'admin_update_draft', { ...b, draftId: pathId(c) }));
  }),
);

// Ask Claude to reword the text in the editor (shorter, warmer, more formal, simpler, clearer, or the owner's own words).
// Returns a suggestion only: nothing is saved or sent. Emails and phone numbers are masked before the text leaves the hub.
admin.post(
  '/drafts/:id/refine',
  requireOwner,
  handle(async (c) => {
    const ai = c.get('deps').ai;
    if (!ai) return c.json({ error: 'not_configured' }, 503);
    const b = await body(c, api.refineDraftRequest);
    if (b.action === 'custom' && !b.instruction) return c.json({ error: 'invalid_input' }, 400);
    pathId(c);
    const masked = maskText(b.body, {});
    try {
      const r = await ai.complete({ model: DEFAULT_AI_MODEL, system: REFINE_SYSTEM, user: refinePrompt(b.action, b.instruction, masked.text), maxTokens: AI_MAX_TOKENS });
      const text = unmask(r.text, masked.restore).trim().slice(0, 8000);
      if (!text) return c.json({ error: 'ai_unavailable' }, 502);
      return send(c, api.refineDraftResponse, { body: text });
    } catch (e) {
      if (e instanceof AiError) return c.json({ error: e.reason }, e.reason === 'ai_refused' ? 422 : 502);
      throw e;
    }
  }),
);

export const draftRoutes = { admin };
