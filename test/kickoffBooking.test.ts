import { beforeEach, describe, expect, it } from 'vitest';
import { setup } from './helpers';
import { freshDatabase, PgDb } from './pgDb';
import type { PGlite } from '@electric-sql/pglite';

// A4 (migration 0089): a signed client's Cal.com booking ticks their "Book your kickoff" step; a cancelled booking
// undoes only its own tick. Real migrations, in-memory Postgres, the real webhook route.
const SECRET = 'test-calcom-secret-123';
const OWNER = '00000000-0000-4000-8000-000000000001';
const EMAIL = 'jordan@camp.example';

let pg: PGlite;
let ctx: ReturnType<typeof setup>;

beforeEach(async () => {
  pg = await freshDatabase();
  await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [OWNER]);
  ctx = setup({ db: new PgDb(pg), env: { CALCOM_WEBHOOK_SECRET: SECRET } });
});

async function sign(body: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const booking = (trigger: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    triggerEvent: trigger,
    payload: { uid: 'k1', title: 'Kickoff call', startTime: '2030-01-08T19:00:00Z', endTime: '2030-01-08T20:00:00Z', attendees: [{ name: 'Jordan P.', email: EMAIL }], ...over },
  });
const send = async (body: string) =>
  ctx.call('/api/webhooks/calcom', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cal-signature-256': await sign(body) }, body });

/** A client with one person and a project with a deposit step and a kickoff step. */
async function client(over: { lifecycle?: string; phase?: string; depositDone?: boolean; kickoffStatus?: string } = {}) {
  const org = (await pg.query<{ id: string }>(`insert into portal.organizations (name, lifecycle) values ('Camp', $1) returning id`, [over.lifecycle ?? 'client'])).rows[0]!.id;
  await pg.query(`insert into portal.people (organization_id, email, display_name) values ($1, $2, 'Jordan')`, [org, EMAIL]);
  const project = (await pg.query<{ id: string }>(`insert into portal.projects (organization_id, name, phase) values ($1, 'Course', $2) returning id`, [org, over.phase ?? 'onboarding'])).rows[0]!.id;
  const deposit = (await pg.query<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, link_slot, sort_order) values ($1, 'external_link', 'client_team', 'Deposit invoice', 'deposit_invoice', 1) returning id`, [project])).rows[0]!.id;
  const kickoff = (await pg.query<{ id: string }>(`insert into portal.steps (project_id, type, for_whom, title, link_slot, sort_order, unlocks_after_step_id) values ($1, 'external_link', 'client_team', 'Book your kickoff call', 'kickoff', 2, $2) returning id`, [project, deposit])).rows[0]!.id;
  if (over.depositDone !== false) await pg.query(`update portal.steps set status = 'done', completed_by_admin = $2, completed_at = now() where id = $1`, [deposit, OWNER]);
  if (over.kickoffStatus === 'skipped') await pg.query(`update portal.steps set status = 'skipped' where id = $1`, [kickoff]);
  return { org, project, deposit, kickoff };
}
const kickoff = async (id: string) => (await pg.query<{ status: string; completed_by_admin: string | null; completed_by: string | null }>(`select status, completed_by_admin, completed_by from portal.steps where id = $1`, [id])).rows[0]!;
const acts = async (event: string) => (await pg.query<{ details: any }>(`select details from portal.activity_log where event = $1 order by id`, [event])).rows;

describe('Cal.com booking ticks the kickoff step', () => {
  it('a signed client books: the step is done, marked as done by the owner account, and the activity says it was the booking', async () => {
    const c = await client();
    const res = (await (await send(booking('BOOKING_CREATED'))).json()) as any;
    expect(res.ok).toBe(true);
    expect(await kickoff(c.kickoff)).toEqual({ status: 'done', completed_by_admin: OWNER, completed_by: null });
    expect((await acts('step_done_by_booking'))[0]!.details).toMatchObject({ bookingUid: 'k1', title: 'Book your kickoff call' });
    const t = (await pg.query<{ title: string }>(`select title from portal.crm_timeline where organization_id = $1 order by id`, [c.org])).rows.map((r) => r.title);
    expect(t.some((x) => x.startsWith('Kickoff step ticked'))).toBe(true);
  });

  it('a 30-minute call (not the 60-minute kickoff) does not tick the step', async () => {
    const c = await client();
    await send(booking('BOOKING_CREATED', { endTime: '2030-01-08T19:30:00Z' }));
    expect((await kickoff(c.kickoff)).status).toBe('open');
  });

  it('Today still lists the booked call', async () => {
    await client();
    await send(booking('BOOKING_CREATED', { startTime: '2026-11-12T16:00:00Z' }));
    const owner = { Cookie: 'trts_session=tok:user-owner@trts.example:aal2' };
    ctx.directory.admins.push({ id: OWNER, authUserId: 'user-owner@trts.example', email: 'owner@trts.example', role: 'owner' });
    ctx.auth.verifiedFactors.set('user-owner@trts.example', 'f1');
    const t = (await (await ctx.call('/api/admin/crm/today', { headers: owner })).json()) as any;
    expect(t.calls).toHaveLength(1);
  });

  it('a redelivered event changes nothing a second time', async () => {
    const c = await client();
    await send(booking('BOOKING_CREATED'));
    await send(booking('BOOKING_CREATED'));
    expect(await acts('step_done_by_booking')).toHaveLength(1);
    expect((await kickoff(c.kickoff)).status).toBe('done');
  });

  it('leaves the step alone for a lead, a past client, a closed project, a locked step (deposit unpaid) and a skipped step', async () => {
    for (const over of [{ lifecycle: 'lead' }, { lifecycle: 'past_client' }, { phase: 'closed' }, { depositDone: false }, { kickoffStatus: 'skipped' }]) {
      pg = await freshDatabase();
      await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [OWNER]);
      ctx = setup({ db: new PgDb(pg), env: { CALCOM_WEBHOOK_SECRET: SECRET } });
      const c = await client(over);
      expect((await send(booking('BOOKING_CREATED'))).status, JSON.stringify(over)).toBe(200);
      expect((await kickoff(c.kickoff)).status, JSON.stringify(over)).toBe(over.kickoffStatus ?? 'open');
      expect(await acts('step_done_by_booking')).toHaveLength(0);
    }
  });

  it('a step the owner already marked done is not touched, and no second tick is written', async () => {
    const c = await client();
    await pg.query(`update portal.steps set status = 'done', completed_by_admin = $2, completed_at = '2026-11-01T12:00:00Z' where id = $1`, [c.kickoff, OWNER]);
    await send(booking('BOOKING_CREATED'));
    expect(await acts('step_done_by_booking')).toHaveLength(0);
    expect(((await pg.query(`select completed_at from portal.steps where id = $1`, [c.kickoff])).rows[0] as any).completed_at.toISOString()).toBe('2026-11-01T12:00:00.000Z');
  });

  it('with no active owner nothing is ticked and the booking is still stored', async () => {
    const c = await client();
    await pg.query(`update portal.admins set active = false`);
    expect((await send(booking('BOOKING_CREATED'))).status).toBe(200);
    expect((await kickoff(c.kickoff)).status).toBe('open');
    expect(((await pg.query(`select count(*)::int as n from portal.crm_bookings`)).rows[0] as any).n).toBe(1);
  });

  it('a cancelled booking reopens the step it ticked, unless another call is booked or the step was changed by hand', async () => {
    const c = await client();
    await send(booking('BOOKING_CREATED'));
    await send(booking('BOOKING_CANCELLED'));
    expect((await kickoff(c.kickoff)).status).toBe('open');
    expect(((await pg.query(`select completed_at, client_opened_at from portal.steps where id = $1`, [c.kickoff])).rows[0] as any)).toMatchObject({ completed_at: null });
    expect(await acts('step_reopened_by_booking')).toHaveLength(1);

    // another call still booked: keep the tick
    await send(booking('BOOKING_CREATED', { uid: 'k2' }));
    await send(booking('BOOKING_CREATED', { uid: 'k3', startTime: '2030-02-08T19:00:00Z' }));
    await pg.query(`update portal.steps set status = 'open', completed_by_admin = null, completed_at = null where id = $1`, [c.kickoff]);
    await send(booking('BOOKING_CREATED', { uid: 'k4' })); // ticks again for k4
    expect((await kickoff(c.kickoff)).status).toBe('done');
    await send(booking('BOOKING_CANCELLED', { uid: 'k4' }));
    expect((await kickoff(c.kickoff)).status).toBe('done'); // k2 and k3 are still booked

    // changed by hand after the tick: the owner re-marks it later, so the cancel leaves it
    pg = await freshDatabase();
    await pg.query(`insert into portal.admins (id, email, role) values ($1, 'owner@trts.example', 'owner')`, [OWNER]);
    ctx = setup({ db: new PgDb(pg), env: { CALCOM_WEBHOOK_SECRET: SECRET } });
    const d = await client();
    await send(booking('BOOKING_CREATED'));
    await pg.query(`update portal.steps set completed_at = '2026-11-20T10:00:00Z' where id = $1`, [d.kickoff]);
    await send(booking('BOOKING_CANCELLED'));
    expect((await kickoff(d.kickoff)).status).toBe('done');
  });

  it('a cancelled booking that never ticked anything leaves a step done by hand alone', async () => {
    const c = await client();
    await pg.query(`update portal.steps set status = 'done', completed_by_admin = $2, completed_at = now() where id = $1`, [c.kickoff, OWNER]);
    await send(booking('BOOKING_CREATED'));
    await send(booking('BOOKING_CANCELLED'));
    expect((await kickoff(c.kickoff)).status).toBe('done');
  });

  it('a reschedule keeps the tick, and cancelling the new booking then undoes it', async () => {
    const c = await client();
    await send(booking('BOOKING_CREATED'));
    await send(booking('BOOKING_RESCHEDULED', { uid: 'k9', rescheduleUid: 'k1', startTime: '2030-01-09T19:00:00Z', endTime: '2030-01-09T20:00:00Z' }));
    expect((await kickoff(c.kickoff)).status).toBe('done');
    await send(booking('BOOKING_CANCELLED', { uid: 'k9', startTime: '2030-01-09T19:00:00Z', endTime: '2030-01-09T20:00:00Z' }));
    expect((await kickoff(c.kickoff)).status).toBe('open');
  });

  it('the tick emits the same events as a hand-made one (step done, stage completed when it was the last step)', async () => {
    const c = await client();
    await send(booking('BOOKING_CREATED'));
    const kinds = (await pg.query<{ kind: string }>(`select kind from portal.automation_events order by seq`)).rows.map((r) => r.kind);
    expect(kinds).toContain('step_done');
    expect(kinds).toContain('stage_completed');
    expect(c.project).toBeTruthy();
  });
});
