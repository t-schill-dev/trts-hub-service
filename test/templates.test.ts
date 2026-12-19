import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import { applyTemplateToProject } from '../src/lib/templates';

// Project templates, Tally intake answers, stage windows and the stage email choice, on the real migrations.

const owner = 'owner@trts.example';
const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const admin = { Cookie: `trts_session=tok:user-${owner}:aal2` };
const as = (email: string) => ({ Cookie: `trts_session=tok:user-${email}:aal1` });
const SECRET = 'tally-test-secret';

let pg: PGlite;
let ctx: ReturnType<typeof setup>;
let db: PgDb;

beforeEach(async () => {
  pg = await freshDatabase();
  db = new PgDb(pg);
  await pg.query(`insert into portal.admins (id, email) values ($1, $2)`, [ADMIN_ID, owner]);
  ctx = setup({ db, env: { TALLY_SIGNING_SECRET: SECRET } });
  ctx.directory.admins.push({ id: ADMIN_ID, authUserId: `user-${owner}`, email: owner });
  ctx.auth.verifiedFactors.set(`user-${owner}`, 'factor-1');
});

const json = async (res: Response) => (await res.json()) as any;
const get = async (path: string, headers = admin) => ctx.call(path, { headers });

async function addClient(name: string, email: string) {
  const res = await ctx.post(
    '/api/admin/clients',
    {
      organization: { name, peopleLimit: 3 },
      project: { name: `${name} course` },
      contacts: [{ displayName: `${name} Person`, email }],
      approverIndex: 0,
      steps: [{ type: 'info', forWhom: 'client_team', title: 'Welcome', body: '' }],
      send: true,
    },
    admin,
  );
  expect(res.status).toBe(201);
  const created = await json(res);
  const page = await json(await get(`/api/admin/clients/${created.organizationId}`));
  for (const p of page.people) {
    ctx.directory.people.push({ id: p.id, organizationId: created.organizationId, authUserId: `user-${p.email}`, email: p.email, displayName: p.displayName });
  }
  return { ...created, page, personId: page.people[0].id as string };
}

describe('service templates', () => {
  it('keeps onboarding templates apart from project templates', async () => {
    const items = [{ type: 'info', forWhom: 'client_team', title: 'Say hello', body: '', link: null, linkSlot: null }];
    const made = await ctx.post('/api/admin/templates', { service: 'Quick start', stage: 'onboarding', description: '', items }, admin);
    expect(made.status).toBe(201);
    const onboarding = await json(await get('/api/admin/templates?stage=onboarding'));
    expect(onboarding.templates.map((t: any) => t.service)).toEqual(['Quick start']);
    expect(onboarding.templates[0].stage).toBe('onboarding');
    const project = await json(await get('/api/admin/templates'));
    expect(project.templates.map((t: any) => t.service)).not.toContain('Quick start');
  });

  it('seeds one template per service and lists them for staff only', async () => {
    const r = await json(await get('/api/admin/templates'));
    expect(r.templates.map((t: any) => t.service)).toEqual(['Accessibility review', 'Custom eLearning course', 'Plain-language rewrite']);
    expect(r.templates.every((t: any) => t.stepCount > 0)).toBe(true);
    const a = await addClient('Acme', 'a@acme.example');
    expect((await get('/api/admin/templates', as('a@acme.example'))).status).toBe(403);
    expect(a.organizationId).toBeTruthy();
  });

  it('creates, edits and removes a template; one per service name', async () => {
    const items = [{ type: 'info', forWhom: 'client_team', title: 'Start', body: 'Hello', dueDayOffset: 0 }];
    const made = await ctx.post('/api/admin/templates', { service: 'Audio description', description: 'x', items }, admin);
    expect(made.status).toBe(201);
    const { id } = await json(made);
    expect((await ctx.post('/api/admin/templates', { service: 'audio description', items }, admin)).status).toBe(409);
    const put = await ctx.call(`/api/admin/templates/${id}`, {
      method: 'PUT',
      headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: 'Audio description', items: [...items, { type: 'approval', forWhom: 'approver', title: 'Approve', dueDayOffset: 10 }] }),
    });
    expect(put.status).toBe(200);
    const t = await json(await get(`/api/admin/templates/${id}`));
    expect(t.items.map((i: any) => i.dueDayOffset)).toEqual([0, 10]);
    const del = await ctx.call(`/api/admin/templates/${id}`, { method: 'DELETE', headers: { ...admin, 'Content-Type': 'application/json' }, body: '{}' });
    expect(del.status).toBe(200);
    expect((await get(`/api/admin/templates/${id}`)).status).toBe(404);
  });

  it('applies a template to a project: steps are copies with real due dates from the kickoff day', async () => {
    const c = await addClient('Acme', 'a@acme.example');
    const list = await json(await get('/api/admin/templates'));
    const course = list.templates.find((t: any) => t.service === 'Custom eLearning course');
    const projectId = c.page.projects[0].id;
    const res = await ctx.post(`/api/admin/projects/${projectId}/apply-template`, { templateId: course.id, kickoffDate: '2027-03-01' }, admin);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ added: course.stepCount, kickoffDate: '2027-03-01' });
    const steps = (await pg.query(`select title, due_at, sort_order from portal.steps where project_id = $1 order by sort_order`, [projectId])).rows as any[];
    expect(steps).toHaveLength(1 + course.stepCount);
    const outline = steps.find((s) => s.title === 'Approve the course outline');
    // 14 days after 1 March, noon US Eastern (17:00 UTC, standard time)
    expect(new Date(outline.due_at).toISOString()).toBe('2027-03-15T16:00:00.000Z');
    // copied, not linked: editing the template later leaves the project's steps alone
    await pg.query(`update portal.step_template_items set title = 'Changed' where template_id = $1`, [course.id]);
    expect(((await pg.query(`select count(*)::int as n from portal.steps where title = 'Changed'`)).rows[0] as any).n).toBe(0);
  });

  it('adds one step by hand at the end of the list, with its own due date, and refuses a bad one or a closed project', async () => {
    const c = await addClient('Acme', 'a@acme.example');
    const projectId = c.page.projects[0].id;
    const res = await ctx.post(`/api/admin/projects/${projectId}/steps`, { title: 'Send the brand guide', type: 'upload_request', forWhom: 'client_team', dueOn: '2027-03-10' }, admin);
    expect(res.status).toBe(201);
    const { id } = await json(res);
    const rows = (await pg.query(`select id, title, type, status, sort_order, due_at from portal.steps where project_id = $1 order by sort_order`, [projectId])).rows as any[];
    expect(rows.map((r) => r.title)).toEqual(['Welcome', 'Send the brand guide']);
    expect(rows[1]).toMatchObject({ id, type: 'upload_request', status: 'open', sort_order: 2 });
    expect(new Date(rows[1].due_at).toISOString()).toBe('2027-03-10T17:00:00.000Z');
    expect(((await pg.query(`select count(*)::int as n from portal.activity_log where event = 'step_added'`)).rows[0] as any).n).toBe(1);
    // a link only belongs on a link step; a missing title is refused; a client cannot add steps
    expect((await ctx.post(`/api/admin/projects/${projectId}/steps`, { title: 'x', type: 'acknowledge', link: 'https://example.com' }, admin)).status).toBe(400);
    expect((await ctx.post(`/api/admin/projects/${projectId}/steps`, { title: '  ' }, admin)).status).toBe(400);
    expect((await ctx.post(`/api/admin/projects/${projectId}/steps`, { title: 'Sneaky' }, as('a@acme.example'))).status).toBe(403);
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [projectId]);
    expect((await ctx.post(`/api/admin/projects/${projectId}/steps`, { title: 'Too late' }, admin)).status).toBeGreaterThanOrEqual(400);
  });

  it('edits, moves and removes a step; one with history needs the warning confirmed (force)', async () => {
    const c = await addClient('Acme', 'a@acme.example');
    const projectId = c.page.projects[0].id;
    const add = async (title: string) => (await json(await ctx.post(`/api/admin/projects/${projectId}/steps`, { title }, admin))).id as string;
    const a1 = await add('First');
    const a2 = await add('Second');
    const order = async () => ((await pg.query(`select title from portal.steps where project_id = $1 order by sort_order`, [projectId])).rows as any[]).map((r) => r.title);
    const patch = (id: string, b: object) => ctx.call(`/api/admin/steps/${id}`, { method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(b) });

    // edit: title, note, who it is for and a due date; done steps can be edited too
    expect((await patch(a1, { status: 'done' })).status).toBe(200);
    expect((await patch(a1, { title: 'First, renamed', body: 'Read this', forWhom: 'approver', dueOn: '2027-04-01' })).status).toBe(200);
    const row = (await pg.query(`select title, body, for_whom, status, due_at from portal.steps where id = $1`, [a1])).rows[0] as any;
    expect(row).toMatchObject({ title: 'First, renamed', body: 'Read this', for_whom: 'approver', status: 'done' });
    expect(new Date(row.due_at).toISOString()).toBe('2027-04-01T16:00:00.000Z');
    expect((await patch(a1, { dueOn: null })).status).toBe(200);
    expect(((await pg.query(`select due_at from portal.steps where id = $1`, [a1])).rows[0] as any).due_at).toBeNull();
    expect((await patch(a1, { title: '  ' })).status).toBe(400);

    // move: swap with the neighbour; moving past the end changes nothing
    expect(await order()).toEqual(['Welcome', 'First, renamed', 'Second']);
    expect((await ctx.post(`/api/admin/steps/${a2}/move`, { direction: 'up' }, admin)).status).toBe(200);
    expect(await order()).toEqual(['Welcome', 'Second', 'First, renamed']);
    expect((await ctx.post(`/api/admin/steps/${a1}/move`, { direction: 'down' }, admin)).status).toBe(200);
    expect(await order()).toEqual(['Welcome', 'Second', 'First, renamed']);

    // drag and drop sends the place it was dropped on, counted from 0
    expect((await ctx.post(`/api/admin/steps/${a1}/move`, { toIndex: 0 }, admin)).status).toBe(200);
    expect(await order()).toEqual(['First, renamed', 'Welcome', 'Second']);
    expect((await ctx.post(`/api/admin/steps/${a1}/move`, { toIndex: 2 }, admin)).status).toBe(200);
    expect(await order()).toEqual(['Welcome', 'Second', 'First, renamed']);
    expect((await ctx.post(`/api/admin/steps/${a1}/move`, {}, admin)).status).toBe(400);

    // remove: a clean step goes at once; one that was marked done is refused until the warning is confirmed
    expect((await ctx.post(`/api/admin/steps/${a2}/remove`, {}, admin)).status).toBe(200);
    expect(await order()).toEqual(['Welcome', 'First, renamed']);
    const refused = await ctx.post(`/api/admin/steps/${a1}/remove`, {}, admin);
    expect(refused.status).toBe(409);
    expect(await json(refused)).toEqual({ error: 'step_has_history' });
    expect((await ctx.post(`/api/admin/steps/${a1}/remove`, { force: true }, admin)).status).toBe(200);
    expect(await order()).toEqual(['Welcome']);
    expect((await ctx.post(`/api/admin/steps/${a1}/remove`, { force: true }, as('a@acme.example'))).status).toBe(403);
  });

  it('applyTemplateToProject works without an admin (for an automation) and refuses a closed project', async () => {
    const c = await addClient('Acme', 'a@acme.example');
    const projectId = c.page.projects[0].id;
    const tpl = (await pg.query(`select id from portal.step_templates where service = 'Plain-language rewrite'`)).rows[0] as any;
    const r = await applyTemplateToProject(db, { projectId, templateId: tpl.id, kickoffDate: '2027-01-04' });
    expect(r.added).toBe(4);
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [projectId]);
    await expect(applyTemplateToProject(db, { projectId, templateId: tpl.id })).rejects.toMatchObject({ reason: 'wrong_phase' });
  });

  it('Add client with template steps and a kickoff date sets the due dates', async () => {
    const tpl = await json(await get(`/api/admin/templates/${(await json(await get('/api/admin/templates'))).templates[0].id}`));
    const res = await ctx.post(
      '/api/admin/clients',
      {
        organization: { name: 'Beta', peopleLimit: 3 },
        project: { name: 'Beta course' },
        contacts: [{ displayName: 'B', email: 'b@beta.example' }],
        approverIndex: 0,
        steps: tpl.items,
        kickoffDate: '2027-02-01',
      },
      admin,
    );
    expect(res.status).toBe(201);
    const due = (await pg.query(`select title, due_at from portal.steps where due_at is not null order by sort_order`)).rows as any[];
    expect(due.length).toBe(tpl.items.length);
    expect(new Date(due[0].due_at).toISOString().slice(0, 10)).toBe('2027-02-01');
  });
});

describe('Tally intake webhook', () => {
  async function sign(body: string, secret = SECRET) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
    return btoa(String.fromCharCode(...sig));
  }
  const event = (over: Record<string, unknown> = {}, email = 'A@Acme.example') =>
    JSON.stringify({
      eventId: 'evt-1',
      eventType: 'FORM_RESPONSE',
      data: {
        formId: 'form1',
        fields: [
          { key: 'q1', label: 'Your email', type: 'INPUT_EMAIL', value: email },
          { key: 'q2', label: 'What is your project about?', type: 'TEXTAREA', value: 'A course on <b>safe</b> lifting.<script>alert(1)</script>\u0007' },
          { key: 'q3', label: 'Who is it for?', type: 'MULTIPLE_CHOICE', value: ['o1'], options: [{ id: 'o1', text: 'New staff' }] },
        ],
      },
      ...over,
    });
  const send = async (body: string, signature?: string) =>
    ctx.call('/api/webhooks/tally', { method: 'POST', headers: { 'Content-Type': 'application/json', 'tally-signature': signature ?? (await sign(body)) }, body });

  it('refuses a wrong or missing signature, and 503 without the secret', async () => {
    const body = event();
    expect((await send(body, 'nope')).status).toBe(401);
    expect((await send(body, await sign(body, 'other'))).status).toBe(401);
    const off = setup({ db, env: { TALLY_SIGNING_SECRET: undefined } });
    expect((await off.call('/api/webhooks/tally', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status).toBe(503);
    expect(((await pg.query(`select count(*)::int as n from portal.intake_submissions`)).rows[0] as any).n).toBe(0);
  });

  it('saves cleaned answers and a note on the matching client, once per event id', async () => {
    const c = await addClient('Acme', 'a@acme.example');
    const first = await send(event());
    expect(first.status).toBe(200);
    expect((await json(first)).stored).toBe(true);
    expect((await json(await send(event()))).stored).toBe(false);
    const r = await json(await get(`/api/admin/clients/${c.organizationId}/intake-answers`));
    expect(r.submissions).toHaveLength(1);
    const text = JSON.stringify(r.submissions[0].answers);
    expect(text).toContain('safe');
    expect(text).toContain('New staff');
    expect(text).not.toMatch(/<|script|\u0007/);
    const note = (await pg.query(`select body from portal.private_notes where organization_id = $1`, [c.organizationId])).rows[0] as any;
    expect(note.body.startsWith('What their project is about')).toBe(true);
    const timeline = (await pg.query(`select title, body from portal.crm_timeline where title = 'Intake form answered'`)).rows as any[];
    expect(timeline).toHaveLength(1);
    expect(timeline[0].body).toBeNull();
  });

  it('keeps nothing when no record matches or there is no email', async () => {
    expect((await json(await send(event({ eventId: 'evt-2' }, 'nobody@x.example')))).stored).toBe(false);
    const noEmail = JSON.stringify({ eventId: 'evt-3', eventType: 'FORM_RESPONSE', data: { fields: [{ label: 'x', type: 'TEXTAREA', value: 'y' }] } });
    expect((await send(noEmail)).status).toBe(200);
    expect(((await pg.query(`select count(*)::int as n from portal.intake_submissions`)).rows[0] as any).n).toBe(0);
    const other = JSON.stringify({ eventId: 'evt-4', eventType: 'FORM_RESPONSE_UPDATED' });
    expect((await json(await send(other))).stored).toBe(false);
  });

  it('refuses an oversized body', async () => {
    const big = event({ padding: 'x'.repeat(250_000) });
    expect((await send(big)).status).toBe(413);
  });
});

describe('stage windows', () => {
  it('staff set a window, a change keeps the old wording, the client sees only their own project', async () => {
    const a = await addClient('Acme', 'a@acme.example');
    const b = await addClient('Beta', 'b@beta.example');
    const pid = a.page.projects[0].id;
    const put = (text: string) => ctx.call(`/api/admin/projects/${pid}/stage-windows/project`, { method: 'PUT', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    expect((await json(await put('early March'))).windows[0]).toMatchObject({ phase: 'project', text: 'early March', movedFrom: null });
    expect((await json(await put('late March'))).windows[0]).toMatchObject({ text: 'late March', movedFrom: 'early March' });
    const plan = await json(await get('/api/me/stage-plan', as('a@acme.example')));
    expect(plan.project.phase).toBe('onboarding');
    expect(plan.windows[0].text).toBe('late March');
    expect((await json(await get('/api/me/stage-plan', as('b@beta.example')))).windows).toEqual([]);
    expect(b.organizationId).toBeTruthy();
    expect((await json(await put(''))).windows).toEqual([]);
    expect((await get(`/api/admin/projects/${pid}/stage-windows`, as('a@acme.example'))).status).toBe(403);
  });
});

describe('stage email choice', () => {
  const choose = (email: string, choice: string) => ctx.call('/api/me/stage-email', { method: 'PUT', headers: { ...as(email), 'Content-Type': 'application/json' }, body: JSON.stringify({ choice }) });
  const notices = async () => (await pg.query(`select recipient_person_id, event, title from portal.notifications where event like 'stage_%'`)).rows as any[];

  it('is off by default and sends nothing', async () => {
    const a = await addClient('Acme', 'a@acme.example');
    expect((await json(await get('/api/me/stage-email', as('a@acme.example')))).choice).toBe('off');
    await pg.query(`update portal.projects set phase = 'project' where id = $1`, [a.page.projects[0].id]);
    expect(await notices()).toEqual([]);
  });

  it('every stage: one notification for the person who chose it, nobody else, once per stage', async () => {
    const a = await addClient('Acme', 'a@acme.example');
    await ctx.post(`/api/admin/clients/${a.organizationId}/people`, { displayName: 'Second', email: 'second@acme.example' }, admin);
    expect((await choose('a@acme.example', 'every')).status).toBe(200);
    const pid = a.page.projects[0].id;
    await pg.query(`update portal.projects set phase = 'project' where id = $1`, [pid]);
    await pg.query(`update portal.projects set name = 'Renamed' where id = $1`, [pid]);
    const n = await notices();
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ recipient_person_id: a.personId, event: 'stage_project' });
    expect(n[0].title).not.toMatch(/overdue|urgent|missing|late/i);
    expect((await choose('a@acme.example', 'sometimes')).status).toBe(400);
  });

  it('only when I need to act: skipped when nothing is waiting, sent when something is', async () => {
    const a = await addClient('Acme', 'a@acme.example');
    await choose('a@acme.example', 'act');
    const pid = a.page.projects[0].id;
    await pg.query(`update portal.projects set phase = 'project' where id = $1`, [pid]);
    // the approver has the first review of the Project stage waiting
    expect(await notices()).toHaveLength(1);
    await pg.query(`delete from portal.notifications`);
    await pg.query(`update portal.projects set approver_person_id = approver_person_id where id = $1`, [pid]);
    await pg.query(`update portal.projects set phase = 'closed' where id = $1`, [pid]);
    expect(await notices()).toEqual([]);
  });
});
