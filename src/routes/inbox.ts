import { Hono } from 'hono';
import type { AppEnv } from '../app';
import { requireAal2, requireAdmin, requireOwner } from '../middleware';
import { body, handle, nowIso, pathId, send, type Ctx } from '../lib/http';
import * as api from '../contract';

// The staff Inbox: one row per client conversation (a project), read from the existing comments of Messages, steps,
// deliverable rounds and requirements. Every active staff member (owner or assistant) reads and marks their own copy read or done; replies, private notes and tasks are owner only, like every
// other change (the assistant reads).
// Team chat is not here. Private notes are never sent to a client.

const adminId = (c: Ctx) => c.get('admin')!.id;
const rpc = (c: Ctx, name: string, args: Record<string, unknown> = {}) =>
  c.get('deps').db.rpc<unknown>(name, { adminId: adminId(c), ...args, now: nowIso(c) });

const admin = new Hono<AppEnv>();
admin.use('/inbox', requireAdmin, requireAal2);
admin.use('/inbox/*', requireAdmin, requireAal2);

admin.get(
  '/inbox',
  handle(async (c) => {
    const status = api.inboxStatus.safeParse(c.req.query('status') ?? 'all');
    const q = (c.req.query('q') ?? '').slice(0, 100);
    return send(c, api.inboxListResponse, await rpc(c, 'admin_inbox_list', { status: status.success ? status.data : 'all', q }));
  }),
);
admin.get(
  '/inbox/items',
  handle(async (c) => {
    const tab = api.inboxItemsTab.safeParse(c.req.query('tab') ?? 'all');
    const filter = api.inboxItemsFilter.safeParse(c.req.query('filter') ?? 'open');
    const q = (c.req.query('q') ?? '').slice(0, 100);
    return send(c, api.inboxItemsResponse, await rpc(c, 'admin_inbox_items', { tab: tab.success ? tab.data : 'all', filter: filter.success ? filter.data : 'open', q }));
  }),
);
admin.post(
  '/inbox/items/:id/state',
  handle(async (c) => {
    const b = await body(c, api.inboxItemStateRequest);
    await rpc(c, 'admin_inbox_item_state', { itemId: pathId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.put(
  '/inbox/tasks/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.inboxTaskUpdateRequest);
    await rpc(c, 'admin_inbox_update_task', { taskId: pathId(c), ...b });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.put(
  '/inbox/notes/:id',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.inboxNoteEditRequest);
    await rpc(c, 'admin_inbox_edit_note', { noteId: pathId(c), body: b.body });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.delete(
  '/inbox/notes/:id',
  requireOwner,
  handle(async (c) => {
    await rpc(c, 'admin_inbox_edit_note', { noteId: pathId(c), delete: true });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.get('/inbox/task-links', handle(async (c) => send(c, api.inboxTaskLinksResponse, await rpc(c, 'admin_inbox_task_links'))));
admin.post(
  '/inbox/messages/:id/task',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.inboxTaskRequest);
    const r = (await rpc(c, 'admin_inbox_make_task', { commentId: pathId(c), dueOn: b.dueOn })) as { existing: boolean };
    return send(c, api.inboxTaskResponse, r, r.existing ? 200 : 201);
  }),
);
admin.get('/inbox/:id', handle(async (c) => send(c, api.inboxThreadResponse, await rpc(c, 'admin_inbox_thread', { projectId: pathId(c) }))));
admin.post(
  '/inbox/:id/read',
  handle(async (c) => {
    const b = await body(c, api.inboxReadRequest);
    await rpc(c, 'admin_inbox_mark', { projectId: pathId(c), read: b.read });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.post(
  '/inbox/:id/done',
  handle(async (c) => {
    const b = await body(c, api.inboxDoneRequest);
    await rpc(c, 'admin_inbox_done', { projectId: pathId(c), done: b.done });
    return send(c, api.okResponse, { ok: true });
  }),
);
admin.post(
  '/inbox/:id/notes',
  requireOwner,
  handle(async (c) => {
    const b = await body(c, api.inboxNoteRequest);
    return send(c, api.inboxNoteResponse, await rpc(c, 'admin_inbox_add_note', { projectId: pathId(c), body: b.body }), 201);
  }),
);

export const inboxRoutes = { admin };
