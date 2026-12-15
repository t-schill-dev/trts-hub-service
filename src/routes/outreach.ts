import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, send, type Ctx } from '../lib/http';
import { DbError } from '../lib/db';
import { claudeChatWriter, templateWriter } from '../lib/outreach';
import * as api from '../contract';

// Cold outreach (migration 0095). The owner picks leads from "not contacted", approves the list, and gets one DRAFT per
// lead to read and send by hand. Nothing here sends an email. The pause switch, daily cap, suppression and the opt-out
// line are enforced in the database (admin_outreach_save_draft), not here.
const admin = new Hono<AppEnv>();
admin.use('/outreach', requireAdmin, requireAal2);
admin.use('/outreach/*', requireAdmin, requireAal2);
const rpc = <T = unknown>(c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<T>(name, { adminId: c.get('admin')!.id, ...args, now: nowIso(c) });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function overview(c: Ctx): Promise<Record<string, any>> {
  const o = await rpc<Record<string, unknown>>(c, 'admin_outreach_overview');
  return { ...o, researchOn: !!c.get('deps').outreachResearchOn };
}

admin.get('/outreach', handle(async (c) => send(c, api.outreachOverviewResponse, await overview(c))));
admin.post(
  '/outreach/settings',
  requireOwner,
  handle(async (c) => {
    await rpc(c, 'admin_outreach_settings_set', { ...(await body(c, api.outreachSettingsRequest)) });
    return send(c, api.outreachSettingsResponse, { ok: true });
  }),
);
admin.post(
  '/outreach/drafts',
  requireOwner,
  handle(async (c) => {
    const { organizationIds, writer: mode } = await body(c, api.outreachDraftRequest);
    const deps = c.get('deps');
    const writer = mode === 'claude' ? claudeChatWriter : (deps.outreachWriter ?? templateWriter);
    // Only leads the database itself recommends right now can be drafted; anything else is skipped with a reason.
    const ov = await overview(c);
    if (ov.paused) throw new DbError('outreach_paused');
    const allowed = new Map((ov.candidates as api.OutreachCandidate[]).map((x) => [x.organizationId, x]));
    const drafted: { organizationId: string; draftId: string }[] = [];
    const skipped: { organizationId: string; reason: string }[] = [];
    for (const orgId of [...new Set(organizationIds)]) {
      const lead = allowed.get(orgId);
      if (!lead) { skipped.push({ organizationId: orgId, reason: 'not_on_list' }); continue; }
      try {
        const d = await writer(lead, deps.site);
        const r = await rpc<{ id: string }>(c, 'admin_outreach_save_draft', {
          organizationId: orgId, subject: d.subject, body: d.body, fit: lead.fit, research: d.research, writtenBy: d.writtenBy,
        });
        drafted.push({ organizationId: orgId, draftId: r.id });
      } catch (e) {
        if (e instanceof DbError && e.reason === 'outreach_cap') { skipped.push({ organizationId: orgId, reason: 'daily_cap' }); break; }
        if (e instanceof DbError) { skipped.push({ organizationId: orgId, reason: e.reason }); continue; }
        throw e;
      }
    }
    return send(c, api.outreachDraftResponse, { drafted, skipped });
  }),
);

admin.post(
  '/outreach/report',
  requireOwner,
  handle(async (c) => send(c, api.outreachReportResponse, await rpc(c, 'admin_outreach_report', { ...(await body(c, api.outreachReportRequest)) }))),
);

export const outreachRoutes = { admin };
