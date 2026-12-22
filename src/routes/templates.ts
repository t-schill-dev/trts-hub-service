import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireClient, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import { applyTemplateToProject } from '../lib/templates';
import { parse } from '../lib/validate';
import * as api from '../contract';

// Project templates (one step list per service), expected windows per stage, the saved intake answers
// (staff side), and the client's stage plan and stage email choice (client side).

const admin = new Hono<AppEnv>();
for (const path of ['/templates', '/templates/*', '/projects/:id/apply-template', '/projects/:id/steps', '/projects/:id/stage-windows', '/projects/:id/stage-windows/*', '/clients/:id/intake-answers']) {
  admin.use(path, requireAdmin, requireAal2);
}
const adminId = (c: Ctx) => c.get('admin')!.id;
const rpc = <T = unknown>(c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<T>(name, { adminId: adminId(c), ...args, now: nowIso(c) });

admin.get('/templates', handle(async (c) => send(c, api.templatesResponse, await rpc(c, 'admin_list_templates', { stage: c.req.query('stage') === 'onboarding' ? 'onboarding' : 'project' }))));
admin.get(
  '/templates/:id',
  handle(async (c) => send(c, api.templateResponse, await rpc(c, 'admin_get_template', { templateId: pathId(c) }))),
);
admin.post(
  '/templates',
  requireOwner,
  handle(async (c) => send(c, api.saveTemplateResponse, await rpc(c, 'admin_save_template', await body(c, api.saveTemplateRequest)), 201)),
);
admin.put(
  '/templates/:id',
  requireOwner,
  handle(async (c) => {
    const templateId = pathId(c);
    return send(c, api.saveTemplateResponse, await rpc(c, 'admin_save_template', { templateId, ...(await body(c, api.saveTemplateRequest)) }));
  }),
);
admin.delete(
  '/templates/:id',
  requireOwner,
  handle(async (c) => send(c, api.okResponse, await rpc(c, 'admin_delete_template', { templateId: pathId(c) }))),
);

admin.post(
  '/projects/:id/apply-template',
  handle(async (c) => {
    const projectId = pathId(c);
    const b = await body(c, api.applyTemplateRequest);
    const r = await applyTemplateToProject(c.get('deps').db, {
      projectId,
      templateId: b.templateId,
      kickoffDate: b.kickoffDate,
      adminId: adminId(c),
      now: c.get('deps').now(),
    });
    return send(c, api.applyTemplateResponse, r);
  }),
);

admin.post(
  '/projects/:id/steps',
  handle(async (c) => {
    const projectId = pathId(c);
    const b = await body(c, api.addStepRequest);
    return send(c, api.addStepResponse, await rpc(c, 'admin_add_step', { projectId, ...b }), 201);
  }),
);

admin.get(
  '/projects/:id/stage-windows',
  handle(async (c) => send(c, api.stageWindowsResponse, { windows: await rpc(c, 'admin_get_phase_windows', { projectId: pathId(c) }) })),
);
admin.put(
  '/projects/:id/stage-windows/:phase',
  handle(async (c) => {
    const projectId = pathId(c);
    const phase = parse(api.stageWindow.shape.phase, c.req.param('phase'), 'phase');
    const b = await body(c, api.setStageWindowRequest);
    return send(c, api.stageWindowsResponse, { windows: await rpc(c, 'admin_set_phase_window', { projectId, phase, text: b.text }) });
  }),
);

admin.get(
  '/organizations/:id/intake-answers',
  handle(async (c) => send(c, api.intakeAnswersResponse, await rpc(c, 'admin_intake_answers', { organizationId: pathId(c) }))),
);

const client = new Hono<AppEnv>();
client.use('/stage-plan', requireClient);
client.use('/stage-email', requireClient);
const crpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { personId: c.get('person')!.id, ...args, now: nowIso(c) });
client.get('/stage-plan', handle(async (c) => send(c, api.stagePlanResponse, await crpc(c, 'client_stage_plan'))));
client.get('/stage-email', handle(async (c) => send(c, api.stageEmailSetting, await crpc(c, 'client_get_stage_email'))));
client.put(
  '/stage-email',
  handle(async (c) => send(c, api.stageEmailSetting, await crpc(c, 'client_set_stage_email', { choice: (await body(c, api.setStageEmailRequest)).choice }))),
);

export const templateRoutes = { admin, client };
