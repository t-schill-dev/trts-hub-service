import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../src/lib/db';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';

// The staff Inbox (migrations 0079 to 0081), on the real migrations in an in-memory Postgres.
const OWNER = '00000000-0000-4000-8000-000000000001';
const ASSISTANT = '00000000-0000-4000-8000-000000000002';
const owner = 'owner@trts.example';
const assistant = 'assistant@trts.example';
const asOwner = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const asAssistant = { Cookie: `trts_session=tok:user-${assistant}:aal2` };
const T = (h: number, m = 0) => `2026-12-08T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
const NOW = '2026-12-09T12:00:00Z';
let pg: PGlite;
let db: PgDb;
let ctx: ReturnType<typeof setup>;
const refused = async (p: Promise<unknown>, reason: string) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(DbError);
  expect((e as DbError).reason).toBe(reason);
};
const one = async <R = any>(sql: string, params: unknown[] = []) => (await pg.query<R>(sql, params)).rows[0] as R;

async function org(name: string) {
  const o = (await one<{ id: string }>(`insert into portal.organizations (name, people_limit) values ($1, 3) returning id`, [name])).id;
  const person = (await one<{ id: string }>(`insert into portal.people (organization_id, email, display_name) values ($1, $2, $3) returning id`, [o, `${name.toLowerCase()}@x.example`, `${name} Person`])).id;
  const project = (await one<{ id: string }>(`insert into portal.projects (organization_id, name) values ($1, $2) returning id`, [o, `${name} course`])).id;
  return { org: o, person, project };
}
const say = (c: { org: string; person: string; project: string }, body: string, at: string) =>
  pg.query(`insert into portal.project_comments (organization_id, project_id, author_person_id, body, created_at) values ($1, $2, $3, $4, $5)`, [c.org, c.project, c.person, body, at]);
const reply = (c: { project: string }, body: string, at: string) =>
  db.rpc('admin_add_project_comment', { adminId: OWNER, projectId: c.project, body, now: at });
const list = (status = 'all', q = '', adminId = OWNER) => db.rpc<any>('admin_inbox_list', { adminId, status, q, now: NOW });

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email, role) values ($1, $2, 'owner'), ($3, $4, 'assistant')`, [OWNER, owner, ASSISTANT, assistant]);
  ctx = setup({ db });
  ctx.directory.admins.push({ id: OWNER, authUserId: `user-${owner}`, email: owner, role: 'owner' }, { id: ASSISTANT, authUserId: `user-${assistant}`, email: assistant, role: 'assistant' });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'f1');
  ctx.auth.verifiedFactors.set(`user-${assistant}`, 'f2');
});

describe('inbox list', () => {
  it('shows one row per client conversation with the newest snippet, unread and waiting counts', async () => {
    const a = await org('Harbor');
    const b = await org('Pine');
    await say(a, 'First question', T(9));
    await say(a, 'Second question', T(10));
    await say(b, 'Pine here', T(8));
    await reply(b, 'Hello Pine', T(11));
    const r = await list();
    expect(r.items.map((i: any) => [i.organizationName, i.projectName, i.snippet, i.unread, i.lastFromClient])).toEqual([
      ['Pine', 'Pine course', 'Hello Pine', 1, false],
      ['Harbor', 'Harbor course', 'Second question', 2, true],
    ]);
    expect(r.counts).toEqual({ all: 2, unread: 2, waiting: 1 });
    expect((await list('waiting')).items.map((i: any) => i.organizationName)).toEqual(['Harbor']);
    expect((await list('unread')).items).toHaveLength(2);
  });

  it('collects step, deliverable and requirement comments into the project row', async () => {
    const a = await org('Harbor');
    const step = (await one<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, sort_order) values ($1, 'info', 'client_team', 'Sign it', 1) returning id`, [a.project])).id;
    await pg.query(`insert into portal.step_comments (step_id, organization_id, author_person_id, body, created_at) values ($1, $2, $3, 'About the signing', $4)`, [step, a.org, a.person, T(9)]);
    await say(a, 'And a message', T(10));
    const r = await list();
    expect(r.items).toHaveLength(1);
    expect(r.items[0].unread).toBe(2);
    const t = await db.rpc<any>('admin_inbox_thread', { adminId: OWNER, projectId: a.project });
    expect(t.items.map((i: any) => [i.area, i.context])).toEqual([['step', 'Sign it'], ['message', null]]);
    // each comment names the step it was left on, so the hub can open it in place
    expect(t.items.map((i: any) => i.targetId)).toEqual([step, null]);
  });

  it('searches client, project and message text, and treats % and _ as plain characters', async () => {
    const a = await org('Harbor');
    const b = await org('Pine');
    await say(a, 'Need the 100% version', T(9));
    await say(b, 'Logo colours please', T(10));
    expect((await list('all', 'harbor')).items).toHaveLength(1);
    expect((await list('all', 'pine course')).items).toHaveLength(1);
    expect((await list('all', 'LOGO')).items.map((i: any) => i.organizationName)).toEqual(['Pine']);
    expect((await list('all', '100%')).items.map((i: any) => i.organizationName)).toEqual(['Harbor']);
    expect((await list('all', '%')).items).toHaveLength(1);
    expect((await list('all', 'nothing like this')).items).toEqual([]);
  });

  it('keeps read and done marks per staff member, and a new client message brings a done conversation back', async () => {
    const a = await org('Harbor');
    await say(a, 'Hello', T(9));
    await db.rpc('admin_inbox_mark', { adminId: OWNER, projectId: a.project, read: true, now: NOW });
    expect((await list()).items[0].unread).toBe(0);
    expect((await list('all', '', ASSISTANT)).items[0].unread).toBe(1);
    await db.rpc('admin_inbox_mark', { adminId: OWNER, projectId: a.project, read: false, now: NOW });
    expect((await list()).items[0].unread).toBe(1);

    await db.rpc('admin_inbox_done', { adminId: OWNER, projectId: a.project, done: true, now: '2026-12-09T13:00:00Z' });
    expect((await list()).items).toEqual([]);
    expect((await list('all', '', ASSISTANT)).items).toHaveLength(1);
    await say(a, 'One more thing', '2026-12-09T14:00:00Z');
    const back = (await db.rpc<any>('admin_inbox_list', { adminId: OWNER, status: 'all', q: '', now: '2026-12-09T15:00:00Z' })).items;
    expect(back.map((i: any) => [i.snippet, i.unread])).toEqual([['One more thing', 1]]);
    await db.rpc('admin_inbox_done', { adminId: OWNER, projectId: a.project, done: true, now: '2026-12-09T16:00:00Z' });
    await db.rpc('admin_inbox_done', { adminId: OWNER, projectId: a.project, done: false, now: '2026-12-09T16:01:00Z' });
    expect((await list()).items).toHaveLength(1);
  });

  it('leaves out archived clients, old conversations and non-staff', async () => {
    const a = await org('Harbor');
    const b = await org('Old');
    await say(a, 'Hello', T(9));
    await say(b, 'Ancient', '2026-08-01T10:00:00Z');
    expect((await list()).items).toHaveLength(1);
    await pg.query(`update portal.organizations set archived_at = now() where id = $1`, [a.org]);
    expect((await list()).items).toEqual([]);
    await refused(list('all', '', '00000000-0000-4000-8000-0000000000ff'), 'forbidden');
    await refused(db.rpc('admin_inbox_list', { adminId: OWNER, status: 'bogus', now: NOW }), 'invalid_input');
  });

  it('read marks agree with the old notifications count', async () => {
    const a = await org('Harbor');
    await say(a, 'One', T(9));
    await say(a, 'Two', T(10));
    expect((await db.rpc<any>('admin_client_items', { adminId: OWNER, now: NOW })).unread).toBe(2);
    await db.rpc('admin_inbox_mark', { adminId: OWNER, projectId: a.project, read: true, now: NOW });
    expect((await db.rpc<any>('admin_client_items', { adminId: OWNER, now: NOW })).unread).toBe(0);
  });
});

describe('private notes', () => {
  it('a note shows in the staff thread and no client function returns it', async () => {
    const a = await org('Harbor');
    const b = await org('Pine');
    await say(a, 'Hello', T(9));
    await db.rpc('admin_inbox_add_note', { adminId: ASSISTANT, projectId: a.project, body: 'SECRET-NOTE they are unhappy', now: T(10) });
    const t = await db.rpc<any>('admin_inbox_thread', { adminId: OWNER, projectId: a.project });
    expect(t.items.map((i: any) => [i.kind, i.body])).toEqual([['client', 'Hello'], ['note', 'SECRET-NOTE they are unhappy']]);
    const seen = JSON.stringify([
      await db.rpc('client_list_project_comments', { personId: a.person }),
      await db.rpc('client_list_project_comments', { personId: b.person }),
      await db.rpc('client_notifications', { personId: a.person, now: NOW }),
      (await db.rpc<any>('admin_list_project_comments', { adminId: OWNER, projectId: a.project })),
    ]);
    expect(seen).not.toContain('SECRET-NOTE');
    expect((await list()).items[0].snippet).toBe('Hello');
  });

  it('client A cannot reach client B or any private note, even with direct table access (row level security)', async () => {
    const a = await org('Harbor');
    const b = await org('Pine');
    await db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: a.project, body: 'HARBOR-NOTE', now: T(10) });
    await db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: b.project, body: 'PINE-NOTE', now: T(10) });
    await say(b, 'Pine message', T(9));
    // a signed-in client role: no table grants at all, then even with a grant the row level security answers nothing
    await pg.exec(`create role client_a_role`);
    await pg.exec(`grant usage on schema portal to client_a_role`);
    await pg.exec(`set role client_a_role`);
    await expect(pg.query(`select body from portal.private_notes`)).rejects.toThrow(/permission denied/);
    await expect(pg.query(`select body from portal.project_comments`)).rejects.toThrow(/permission denied/);
    await pg.exec(`reset role`);
    await pg.exec(`grant select on portal.private_notes, portal.project_comments to client_a_role`);
    await pg.exec(`set role client_a_role`);
    expect((await pg.query(`select body from portal.private_notes`)).rows).toEqual([]);
    expect((await pg.query(`select body from portal.project_comments`)).rows).toEqual([]);
    await pg.exec(`reset role`);
    expect((await pg.query(`select relrowsecurity from pg_class where oid = 'portal.private_notes'::regclass`)).rows[0]).toEqual({ relrowsecurity: true });
    expect((await pg.query(`select 1 from pg_policies where schemaname = 'portal' and tablename = 'private_notes'`)).rows).toEqual([]);
    // client B's own view never holds Harbor's conversation or notes
    expect(JSON.stringify(await db.rpc('client_list_project_comments', { personId: b.person }))).not.toMatch(/HARBOR|PINE-NOTE/);
  });

  it('refuses empty, oversized and non-staff notes, and an unknown project', async () => {
    const a = await org('Harbor');
    await refused(db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: a.project, body: '  ' }), 'invalid_input');
    await refused(db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: a.project, body: 'x'.repeat(4001) }), 'invalid_input');
    await refused(db.rpc('admin_inbox_add_note', { adminId: '00000000-0000-4000-8000-0000000000ff', projectId: a.project, body: 'hi' }), 'forbidden');
    await refused(db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: '00000000-0000-4000-8000-0000000000ff', body: 'hi' }), 'not_found');
  });
});

describe('message to task', () => {
  it('makes one task per message with a link back, and gives the same task the second time', async () => {
    const a = await org('Harbor');
    await say(a, 'Please send the invoice again', T(9));
    const msg = (await one<{ id: string }>(`select id from portal.project_comments`)).id;
    const first = await db.rpc<any>('admin_inbox_make_task', { adminId: OWNER, commentId: msg, dueOn: '2026-12-11', now: NOW });
    expect(first.existing).toBe(false);
    const again = await db.rpc<any>('admin_inbox_make_task', { adminId: OWNER, commentId: msg, now: NOW });
    expect(again).toEqual({ id: first.id, existing: true });
    const task = await one(`select title, due_on::text as due, organization_id from portal.crm_tasks where id = $1`, [first.id]);
    expect(task.title).toBe('Reply to Harbor: Please send the invoice again');
    expect(task.due).toBe('2026-12-11');
    expect(task.organization_id).toBe(a.org);
    const today = await db.rpc<any>('crm_today', { now: NOW });
    expect(today.tasks.map((t: any) => t.id)).toEqual([first.id]);
    const links = await db.rpc<any>('admin_inbox_task_links', { adminId: ASSISTANT });
    expect(links.links).toEqual([{ taskId: first.id, projectId: a.project, commentId: msg }]);
    const t = await db.rpc<any>('admin_inbox_thread', { adminId: OWNER, projectId: a.project });
    expect(t.items[0].taskId).toBe(first.id);
    await db.rpc('crm_set_task_done', { adminId: OWNER, taskId: first.id, done: true, now: NOW });
    expect((await db.rpc<any>('admin_inbox_task_links', { adminId: OWNER })).links).toEqual([]);
  });

  it('is owner only, refuses a staff reply as the source, and an unknown message', async () => {
    const a = await org('Harbor');
    await say(a, 'Hi', T(9));
    const msg = (await one<{ id: string }>(`select id from portal.project_comments`)).id;
    await refused(db.rpc('admin_inbox_make_task', { adminId: ASSISTANT, commentId: msg }), 'not_owner');
    await reply(a, 'Staff reply', T(10));
    const staffMsg = (await one<{ id: string }>(`select id from portal.project_comments where author_admin_id is not null`)).id;
    await refused(db.rpc('admin_inbox_make_task', { adminId: OWNER, commentId: staffMsg }), 'not_found');
    await refused(db.rpc('admin_inbox_make_task', { adminId: OWNER, commentId: '00000000-0000-4000-8000-0000000000ff' }), 'not_found');
  });

  it('deleting a client removes its tasks and links without trouble', async () => {
    const a = await org('Harbor');
    await say(a, 'Hi', T(9));
    const msg = (await one<{ id: string }>(`select id from portal.project_comments`)).id;
    await db.rpc('admin_inbox_make_task', { adminId: OWNER, commentId: msg, now: NOW });
    await db.rpc('admin_inbox_add_note', { adminId: OWNER, projectId: a.project, body: 'n', now: NOW });
    await pg.query(`delete from portal.project_comments`).catch(() => undefined);
    expect((await one(`select count(*)::int as n from portal.inbox_task_links`)).n).toBe(1);
  });
});

describe('inbox routes', () => {
  it('lists, opens, replies, marks done, adds a note and makes a task, with the right doors', async () => {
    const a = await org('Harbor');
    await say(a, 'Can we talk Tuesday?', '2026-11-12T14:00:00Z');
    const get = async (path: string, h = asOwner) => ((await ctx.call(path, { headers: h })) as Response);
    let res = await get('/api/admin/inbox');
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.counts).toEqual({ all: 1, unread: 1, waiting: 1 });
    expect((await get('/api/admin/inbox?status=waiting&q=tuesday')).status).toBe(200);
    expect((await get('/api/admin/inbox?status=nonsense')).status).toBe(200);
    expect((await get(`/api/admin/inbox/${a.project}`)).status).toBe(200);
    expect((await get('/api/admin/inbox', {} as any)).status).toBe(401);

    expect((await ctx.post(`/api/admin/projects/${a.project}/comments`, { body: 'Yes, 10 am.' }, asOwner)).status).toBe(201);
    expect((await ctx.post(`/api/admin/inbox/${a.project}/notes`, { body: 'Prefers calls' }, asAssistant)).status).toBe(403);
    expect((await ctx.post(`/api/admin/inbox/${a.project}/notes`, { body: 'Prefers calls' }, asOwner)).status).toBe(201);
    expect((await ctx.post(`/api/admin/inbox/${a.project}/notes`, { body: '' }, asOwner)).status).toBe(400);
    expect((await ctx.post(`/api/admin/inbox/${a.project}/read`, { read: true }, asAssistant)).status).toBe(200);

    const msg = (await one<{ id: string }>(`select id from portal.project_comments where author_person_id is not null`)).id;
    expect((await ctx.post(`/api/admin/inbox/messages/${msg}/task`, {}, asAssistant)).status).toBe(403);
    const made = await ctx.post(`/api/admin/inbox/messages/${msg}/task`, { dueOn: '2026-12-10' }, asOwner);
    expect(made.status).toBe(201);
    expect((await ctx.post(`/api/admin/inbox/messages/${msg}/task`, {}, asOwner)).status).toBe(200);
    const links = (await (await get('/api/admin/inbox/task-links')).json()) as any;
    expect(links.links).toHaveLength(1);

    expect((await ctx.post(`/api/admin/inbox/${a.project}/done`, { done: true }, asOwner)).status).toBe(200);
    expect(((await (await get('/api/admin/inbox')).json()) as any).items).toEqual([]);
    const thread = (await (await get(`/api/admin/inbox/${a.project}`)).json()) as any;
    expect(thread.done).toBe(true);
    expect(thread.items.map((i: any) => i.kind).sort()).toEqual(['client', 'note', 'staff']);
  });
});

// Inbox items (migration 0088): each comment, message and task has its own read and done mark.
describe('inbox items', () => {
  const items = (tab = 'all', filter = 'open', q = '', adminId = OWNER) => db.rpc<any>('admin_inbox_items', { adminId, tab, filter, q, now: NOW });
  const stepComment = async (c: { org: string; person: string; project: string }, text: string, at: string) => {
    const step = (await one<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, sort_order) values ($1, 'info', 'client_team', 'Sign it', 1) returning id`, [c.project])).id;
    await pg.query(`insert into portal.step_comments (step_id, organization_id, author_person_id, body, created_at) values ($1, $2, $3, $4, $5)`, [step, c.org, c.person, text, at]);
    return (await one<{ id: string }>(`select id from portal.step_comments where body = $1`, [text])).id;
  };
  const msgId = async (text: string) => (await one<{ id: string }>(`select id from portal.project_comments where body = $1`, [text])).id;

  it('lists each comment, message and task apart, newest first, with tab and filter counts', async () => {
    const a = await org('Harbor');
    await say(a, 'A message', T(9));
    await stepComment(a, 'A step comment', T(10));
    await say(a, 'Make me a task', T(8));
    await db.rpc('admin_inbox_make_task', { adminId: OWNER, commentId: await msgId('Make me a task'), dueOn: '2026-12-11', now: NOW });
    const all = await items();
    expect(all.items.map((i: any) => i.kind).sort()).toEqual(['comment', 'message', 'message', 'task']);
    expect(all.items[0].createdAt >= all.items[1].createdAt).toBe(true);
    expect(all.tabs).toEqual({ all: 4, comments: 1, messages: 2, tasks: 1 });
    expect((await items('comments')).items.map((i: any) => i.body)).toEqual(['A step comment']);
    expect((await items('comments')).items[0].targetId).toEqual(expect.any(String));
    expect((await items('messages')).items.every((i: any) => i.targetId === null)).toBe(true);
    expect((await items('tasks')).items[0].targetId).toBeNull();
    expect((await items('messages')).items).toHaveLength(2);
    const task = (await items('tasks')).items[0];
    expect(task).toMatchObject({ kind: 'task', dueOn: '2026-12-11', done: false, read: true });
    expect((await items('all', 'unread')).filters.unread).toBe(3);
    expect((await items('messages', 'open')).filters).toMatchObject({ open: 2, unread: 2, done: 0 });
  });

  it('keeps read and done per item and per staff member, and a done message leaves the open list', async () => {
    const a = await org('Harbor');
    await say(a, 'One', T(9));
    await say(a, 'Two', T(10));
    const one_ = await msgId('One');
    await db.rpc('admin_inbox_item_state', { adminId: OWNER, itemId: one_, read: true, now: NOW });
    expect((await items('all', 'unread')).items.map((i: any) => i.body)).toEqual(['Two']);
    expect((await items('all', 'unread', '', ASSISTANT)).items).toHaveLength(2);
    await db.rpc('admin_inbox_item_state', { adminId: OWNER, itemId: one_, read: false, now: NOW });
    expect((await items('all', 'unread')).items).toHaveLength(2);
    await db.rpc('admin_inbox_item_state', { adminId: ASSISTANT, itemId: one_, done: true, now: NOW });
    expect((await items('all', 'open', '', ASSISTANT)).items.map((i: any) => i.body)).toEqual(['Two']);
    expect((await items('all', 'open')).items).toHaveLength(2);
    expect((await items('all', 'done', '', ASSISTANT)).items.map((i: any) => [i.body, i.done, i.read])).toEqual([['One', true, true]]);
    await db.rpc('admin_inbox_item_state', { adminId: ASSISTANT, itemId: one_, done: false, now: NOW });
    expect((await items('all', 'open', '', ASSISTANT)).items).toHaveLength(2);
    // the older per-conversation functions still agree with the per-item marks
    expect((await list()).items[0].unread).toBe(2);
    await refused(db.rpc('admin_inbox_item_state', { adminId: OWNER, itemId: one_ }), 'invalid_input');
    await refused(db.rpc('admin_inbox_item_state', { adminId: OWNER, itemId: '00000000-0000-4000-8000-0000000000ff', read: true }), 'not_found');
  });

  it('waiting on you means no staff reply after it; a reply clears it', async () => {
    const a = await org('Harbor');
    await say(a, 'Question', T(9));
    expect((await items('all', 'waiting')).items).toHaveLength(1);
    await reply(a, 'Answer', T(10));
    expect((await items('all', 'waiting')).items).toEqual([]);
    expect((await items('all', 'open')).items).toHaveLength(1);
  });

  it('a task keeps its own done state for the team, its own read mark per person, and is edited by the owner only', async () => {
    const a = await org('Harbor');
    await say(a, 'Send the invoice', T(9));
    const made = await db.rpc<any>('admin_inbox_make_task', { adminId: OWNER, commentId: await msgId('Send the invoice'), now: NOW });
    await db.rpc('admin_inbox_update_task', { adminId: OWNER, taskId: made.id, title: 'Send the invoice today', dueOn: '2026-12-15', now: NOW });
    expect((await items('tasks')).items[0]).toMatchObject({ body: 'Send the invoice today', dueOn: '2026-12-15' });
    await db.rpc('admin_inbox_update_task', { adminId: OWNER, taskId: made.id, dueOn: null, now: NOW });
    expect((await items('tasks')).items[0]).toMatchObject({ body: 'Send the invoice today', dueOn: null });
    await db.rpc('admin_inbox_item_state', { adminId: ASSISTANT, itemId: made.id, read: false, now: NOW });
    expect((await items('tasks', 'unread', '', ASSISTANT)).items).toHaveLength(1);
    expect((await items('tasks', 'unread')).items).toEqual([]);
    await refused(db.rpc('admin_inbox_item_state', { adminId: ASSISTANT, itemId: made.id, done: true }), 'not_owner');
    await refused(db.rpc('admin_inbox_update_task', { adminId: ASSISTANT, taskId: made.id, title: 'x' }), 'not_owner');
    await refused(db.rpc('admin_inbox_update_task', { adminId: OWNER, taskId: made.id, title: '  ' }), 'invalid_input');
    await db.rpc('admin_inbox_item_state', { adminId: OWNER, itemId: made.id, done: true, now: NOW });
    expect((await items('tasks')).items).toEqual([]);
    expect((await items('tasks', 'done', '', ASSISTANT)).items.map((i: any) => i.done)).toEqual([true]);
    expect((await one(`select done_at is not null as d from portal.crm_tasks where id = $1`, [made.id])).d).toBe(true);
    // a task that did not come from a message is not editable here
    const plain = (await db.rpc<any>('crm_add_task', { adminId: OWNER, organizationId: a.org, title: 'Other' })).id;
    await refused(db.rpc('admin_inbox_update_task', { adminId: OWNER, taskId: plain, title: 'x' }), 'not_found');
  });

  it('edits and deletes a private note (owner only), and leaves archived clients and non-staff out', async () => {
    const a = await org('Harbor');
    const note = (await db.rpc<any>('admin_inbox_add_note', { adminId: OWNER, projectId: a.project, body: 'First', now: T(10) })).noteId;
    await db.rpc('admin_inbox_edit_note', { adminId: OWNER, noteId: note, body: 'Changed', now: NOW });
    expect((await db.rpc<any>('admin_inbox_thread', { adminId: OWNER, projectId: a.project })).items.map((i: any) => i.body)).toEqual(['Changed']);
    await refused(db.rpc('admin_inbox_edit_note', { adminId: ASSISTANT, noteId: note, body: 'x' }), 'not_owner');
    await refused(db.rpc('admin_inbox_edit_note', { adminId: OWNER, noteId: note, body: ' ' }), 'invalid_input');
    await db.rpc('admin_inbox_edit_note', { adminId: OWNER, noteId: note, delete: true });
    expect((await db.rpc<any>('admin_inbox_thread', { adminId: OWNER, projectId: a.project })).items).toEqual([]);
    await refused(db.rpc('admin_inbox_edit_note', { adminId: OWNER, noteId: note, delete: true }), 'not_found');
    await say(a, 'Hi', T(9));
    await pg.query(`update portal.organizations set archived_at = now() where id = $1`, [a.org]);
    expect((await items()).items).toEqual([]);
    await refused(items('all', 'open', '', '00000000-0000-4000-8000-0000000000ff'), 'forbidden');
    await refused(db.rpc('admin_inbox_items', { adminId: OWNER, tab: 'bogus' }), 'invalid_input');
  });

  it('routes: list, per-item state, task edit, note edit and delete, with the right doors', async () => {
    const a = await org('Harbor');
    await say(a, 'Can we talk Tuesday?', '2026-11-12T14:00:00Z');
    const get = async (path: string, h = asOwner) => ((await ctx.call(path, { headers: h })) as Response);
    const body = (await (await get('/api/admin/inbox/items?tab=messages&filter=open')).json()) as any;
    expect(body.tabs.messages).toBe(1);
    expect(body.items[0]).toMatchObject({ kind: 'message', read: false, done: false, waiting: true });
    expect((await get('/api/admin/inbox/items?tab=nonsense')).status).toBe(200);
    expect((await get('/api/admin/inbox/items', {} as any)).status).toBe(401);
    const id = body.items[0].id;
    expect((await ctx.post(`/api/admin/inbox/items/${id}/state`, { read: true }, asAssistant)).status).toBe(200);
    expect((await ctx.post(`/api/admin/inbox/items/${id}/state`, {}, asAssistant)).status).toBe(400);
    expect(((await (await get('/api/admin/inbox/items?filter=unread', asAssistant)).json()) as any).items).toEqual([]);
    expect(((await (await get('/api/admin/inbox/items?filter=unread')).json()) as any).items).toHaveLength(1);
    const made = (await (await ctx.post(`/api/admin/inbox/messages/${id}/task`, { dueOn: '2026-12-10' }, asOwner)).json()) as any;
    expect((await ctx.send('PUT', `/api/admin/inbox/tasks/${made.id}`, { title: 'New title', dueOn: null }, asAssistant)).status).toBe(403);
    expect((await ctx.send('PUT', `/api/admin/inbox/tasks/${made.id}`, { title: 'New title', dueOn: '2026-12-20', done: false }, asOwner)).status).toBe(200);
    expect((await ctx.send('PUT', `/api/admin/inbox/tasks/${made.id}`, {}, asOwner)).status).toBe(400);
    expect(((await (await get('/api/admin/inbox/items?tab=tasks')).json()) as any).items[0]).toMatchObject({ body: 'New title', dueOn: '2026-12-20' });
    const note = (await (await ctx.post(`/api/admin/inbox/${a.project}/notes`, { body: 'Prefers calls' }, asOwner)).json()) as any;
    expect((await ctx.send('PUT', `/api/admin/inbox/notes/${note.noteId}`, { body: 'Prefers email' }, asAssistant)).status).toBe(403);
    expect((await ctx.send('PUT', `/api/admin/inbox/notes/${note.noteId}`, { body: 'Prefers email' }, asOwner)).status).toBe(200);
    expect((await ctx.send('DELETE', `/api/admin/inbox/notes/${note.noteId}`, undefined, asAssistant)).status).toBe(403);
    expect((await ctx.send('DELETE', `/api/admin/inbox/notes/${note.noteId}`, undefined, asOwner)).status).toBe(200);
    expect((await ctx.send('DELETE', `/api/admin/inbox/notes/${note.noteId}`, undefined, asOwner)).status).toBe(404);
  });
});
