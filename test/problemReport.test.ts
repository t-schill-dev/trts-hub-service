import { describe, expect, it } from 'vitest';
import { alice, setup, testSite } from './helpers';
import { problemReportEmail } from '../src/lib/mailer';
import type { FakeMailer } from './helpers';

const cookie = { Cookie: `trts_session=tok:user-${alice.email}:aal1` };
const report = { message: 'That did not go through.', page: '/files', code: 'unknown_error', status: 500, at: '2026-12-23T12:00:00Z', browser: 'TestBrowser', note: 'I was uploading my logo.' };

describe('POST /api/me/problem-report', () => {
  it('emails the support address with the client name and email, and replies go to the client', async () => {
    const { post, directory, deps } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    const res = await post('/api/me/problem-report', report, cookie);
    expect(res.status).toBe(200);
    const sent = (deps.mailer as FakeMailer).problemReports;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: testSite.contactEmail, clientEmail: alice.email, clientName: 'Alice', page: '/files', code: 'unknown_error', note: 'I was uploading my logo.' });
  });

  it('goes to the support alias when the site file has one', async () => {
    const { post, directory, deps } = setup();
    (deps.site as { supportEmail?: string }).supportEmail = 'support@x.example';
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    await post('/api/me/problem-report', report, cookie);
    expect((deps.mailer as FakeMailer).problemReports[0]!.to).toBe('support@x.example');
    delete (deps.site as { supportEmail?: string }).supportEmail;
  });

  it('needs a client session and a message', async () => {
    const { post, directory } = setup();
    expect((await post('/api/me/problem-report', report)).status).toBe(401);
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    expect((await post('/api/me/problem-report', { ...report, message: '' }, cookie)).status).toBe(400);
  });

  it('says so when the email cannot be sent', async () => {
    const { post, directory, deps } = setup();
    directory.people.push({ ...alice, authUserId: `user-${alice.email}` });
    (deps.mailer as FakeMailer).failFor.add(testSite.contactEmail);
    expect((await post('/api/me/problem-report', report, cookie)).status).toBe(500);
  });
});

describe('the problem report email', () => {
  it('shows who sent it, what they saw and their note', () => {
    const e = problemReportEmail({ to: 't@x', clientName: 'Alice', clientEmail: 'alice@x.test', ...report, idempotencyKey: 'k' }, { portalUrl: 'https://p.test', brandName: 'Brand', ownerName: 'O', ownerTitle: 'T', contactEmail: 'c@x.test' });
    expect(e.subject).toBe('Portal problem: That did not go through.');
    expect(e.text).toContain('Alice (alice@x.test)');
    expect(e.text).toContain('I was uploading my logo.');
    expect(e.text).toContain('unknown_error (500)');
  });
});
