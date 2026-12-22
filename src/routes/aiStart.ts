import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import {
  AI_MAX_TOKENS, AI_MODEL_LIST, AI_SYSTEM, AiError, DEFAULT_AI_MODEL, buildOutgoing, contactBlock, estimateCostUsd, maskText, unmask,
} from '../lib/aiStart';
import * as api from '../contract';

// AI start page. Owner only (it spends money and reads contact records). Two steps and nothing in between:
//   POST /ai/preview  builds the masked text and returns it. It calls nothing outside.
//   POST /ai/send     needs approved: true and sends exactly the text the owner approved to Claude, then saves the answer
//                     as a draft ("Summary by Claude") and logs model, tokens and estimated cost (migration 0115).
// Claude never sends an email, changes a stage or edits a contact from here. The key is the ANTHROPIC_API_KEY Cloudflare secret.
const admin = new Hono<AppEnv>();
admin.use('/ai', requireAdmin, requireAal2, requireOwner);
admin.use('/ai/*', requireAdmin, requireAal2, requireOwner);
const rpc = <T = unknown>(c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<T>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

admin.get(
  '/ai',
  handle(async (c) => {
    const o = await rpc<{ monthCalls: number; monthCostUsd: number | string; drafts: unknown[] }>(c, 'admin_ai_overview');
    return send(c, api.aiStartResponse, {
      configured: !!c.get('deps').ai,
      models: AI_MODEL_LIST,
      defaultModel: DEFAULT_AI_MODEL,
      maxTokens: AI_MAX_TOKENS,
      monthCalls: Number(o.monthCalls),
      monthCostUsd: Number(o.monthCostUsd),
      drafts: o.drafts.map((d) => ({ ...(d as object), estCostUsd: Number((d as { estCostUsd: unknown }).estCostUsd) })),
    });
  }),
);

admin.post(
  '/ai/preview',
  handle(async (c) => {
    const b = await body(c, api.aiPreviewRequest);
    let block: string | null = null;
    let names: string[] = [];
    let organization: string | null = null;
    if (b.organizationId) {
      const record = await c.get('deps').db.rpc<unknown>('crm_get_contact', { organizationId: b.organizationId });
      if (!record) return c.json({ error: 'not_found' }, 404);
      const r = api.crmRecordResponse.parse(record);
      block = contactBlock(r);
      names = [...r.contacts.map((p) => p.name), ...(r.portal?.people ?? []).map((p) => p.name ?? '')].filter(Boolean);
      organization = r.organization.name;
    }
    // The owner's own question is masked too, so a pasted email or number never travels by accident.
    // Hard cap: question and summary together stay within AI_MAX_CHARS after masking. The summary is cut, never the question.
    let budget = block ? block.length : 0;
    let masked = maskText(buildOutgoing(b.text, block), { names, organization });
    let trimmed = false;
    while (masked.text.length > api.AI_MAX_CHARS && block && budget > 0) {
      budget = Math.max(0, budget - Math.max(50, masked.text.length - api.AI_MAX_CHARS));
      trimmed = true;
      masked = maskText(buildOutgoing(b.text, budget > 0 ? block.slice(0, budget) : null), { names, organization });
    }
    if (masked.text.length > api.AI_MAX_CHARS) return c.json({ error: 'invalid_input', field: 'text' }, 400);
    return send(c, api.aiPreviewResponse, {
      contextTrimmed: trimmed,
      system: AI_SYSTEM,
      outgoing: masked.text,
      restore: masked.restore,
      masked: masked.counts,
      organizationName: organization,
    });
  }),
);

admin.post(
  '/ai/send',
  handle(async (c) => {
    const ai = c.get('deps').ai;
    if (!ai) return c.json({ error: 'not_configured' }, 503);
    const b = await body(c, api.aiSendRequest);
    let result;
    try {
      result = await ai.complete({ model: b.model, system: AI_SYSTEM, user: b.outgoing, maxTokens: AI_MAX_TOKENS });
    } catch (e) {
      if (e instanceof AiError) return c.json({ error: e.reason }, e.reason === 'ai_refused' ? 422 : 502);
      throw e;
    }
    const answer = unmask(result.text, b.restore);
    const [first, ...rest] = answer.split('\n');
    const title = (first ?? '').replace(/^#+\s*/, '').trim().slice(0, 120) || 'Answer from Claude';
    const text = (rest.join('\n').trim() || answer || 'Claude returned no text. Try again with a shorter question.').slice(0, 20000);
    const cost = estimateCostUsd(b.model, result.inputTokens, result.outputTokens);
    const saved = await rpc<{ id: string }>(c, 'admin_ai_save', {
      organizationId: b.organizationId, title, body: text, model: b.model,
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, estCostUsd: cost,
    });
    const overview = await rpc<{ drafts: { id: string }[] }>(c, 'admin_ai_overview');
    const draft = overview.drafts.find((d) => d.id === saved.id);
    return send(c, api.aiSendResponse, {
      draft: { ...draft, estCostUsd: cost },
      stopReason: result.stopReason,
    });
  }),
);

admin.post('/ai/drafts/:id/discard', handle(async (c) => send(c, api.aiDiscardResponse, await rpc(c, 'admin_ai_discard', { id: pathId(c) }))));

export const aiStartRoutes = { admin };
