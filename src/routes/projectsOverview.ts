import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin } from '../middleware';
import { handle, nowIso, send } from '../lib/http';
import * as api from '../contract';

// Staff Projects overview: every client project in one read (one database function, no query per row).
// Staff only (owner and assistant), authenticator step done. Read only.

const admin = new Hono<AppEnv>();
admin.use('/projects/overview', requireAdmin, requireAal2);
admin.get(
  '/projects/overview',
  handle(async (c) => {
    // Active only unless the caller says "0" or "false".
    const activeOnly = !['0', 'false'].includes(c.req.query('activeOnly') ?? '1');
    const projects = await c.get('deps').db.rpc<unknown[]>('admin_projects_overview', {
      adminId: c.get('admin')!.id,
      activeOnly,
      now: nowIso(c),
    });
    return send(c, api.projectsOverviewResponse, { projects });
  }),
);

export const projectsOverviewRoutes = { admin };
