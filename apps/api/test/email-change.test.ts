/**
 * Changing an email address: a person asks on their account page and
 * confirms with a link sent to the new address; a system admin changes it
 * directly. Either way the old address is told.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, EmailChangeDto, MeDto, UserDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { eq } from 'drizzle-orm';
import { db, pool } from '../src/db/client';
import { users } from '../src/db/schema';
import { testOutbox } from '../src/mailer';
import { Client, company, lastLinkToken, resetDb } from './helpers';

let app: FastifyInstance;
let admin: Client;
let manager: Client;
let mei: Client;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
});

const PASSWORD = 'test-password-123';
const me = async (client: Client) => (await client.get('/api/me')).body as MeDto;
const userId = async (email: string) => ((await admin.get('/api/users')).body as UserDto[]).find((u) => u.email === email)!.id;

/** The token in the most recent confirmation email to an address. */
function confirmToken(email: string): string {
  const mail = [...testOutbox].reverse().find((m) => [m.to].flat().includes(email) && m.text.includes('/auth/confirm-email#token='));
  const token = mail?.text.match(/#token=([\w-]+)/)?.[1];
  if (!token) throw new Error('No confirmation email for ' + email);
  return token;
}

describe('changing your own email address', () => {
  it('changes it only once the link sent to the new address is opened, and tells the old address', async () => {
    const asked = await mei.post('/api/me/email', { email: ' Mei.Chan@Acme.test ', current: PASSWORD });
    expect(asked).toMatchObject({ status: 200, body: { pendingEmail: 'mei.chan@acme.test' } });
    // Nothing has changed yet.
    expect(await me(mei)).toMatchObject({ user: { email: 'mei@acme.test' }, pendingEmail: 'mei.chan@acme.test' });

    const token = confirmToken('mei.chan@acme.test');
    const anonymous = new Client(app);
    const check = await anonymous.post('/api/auth/confirm-email/check', { token });
    expect(check.body as EmailChangeDto).toEqual({ name: 'Mei', from: 'mei@acme.test', to: 'mei.chan@acme.test' });

    // Opening the link does not need the person to be signed in in that browser.
    expect((await anonymous.post('/api/auth/confirm-email', { token })).status).toBe(200);
    expect(await me(mei)).toMatchObject({ user: { email: 'mei.chan@acme.test' }, pendingEmail: null });
    const notice = testOutbox.find((m) => m.to === 'mei@acme.test' && m.subject === 'Your Nodstep email address has changed');
    expect(notice?.text).toContain('from mei@acme.test to mei.chan@acme.test');

    // The link works once.
    expect((await anonymous.post('/api/auth/confirm-email', { token })).status).toBe(400);

    // From now on the new address signs in, and the old one does not.
    expect((await new Client(app).post('/api/auth/password', { email: 'mei.chan@acme.test', password: PASSWORD })).status).toBe(200);
    expect((await new Client(app).post('/api/auth/password', { email: 'mei@acme.test', password: PASSWORD })).status).toBe(401);

    const actions = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['user.email_change_requested', 'user.email_changed']));
  });

  it('needs the current password, a new address, and one nobody else has', async () => {
    expect((await mei.post('/api/me/email', { email: 'new@acme.test', current: 'wrong-password-1' })).body).toMatchObject({
      error: 'Your current password is not right.',
    });
    expect((await mei.post('/api/me/email', { email: 'MEI@acme.test', current: PASSWORD })).body).toMatchObject({
      error: 'That is already your email address.',
    });
    expect((await mei.post('/api/me/email', { email: 'sam@acme.test', current: PASSWORD })).status).toBe(409);
    expect(testOutbox).toEqual([]);
  });

  it('keeps only the latest request, and can drop it', async () => {
    await mei.post('/api/me/email', { email: 'first@acme.test', current: PASSWORD });
    const first = confirmToken('first@acme.test');
    await mei.post('/api/me/email', { email: 'second@acme.test', current: PASSWORD });
    expect((await mei.post('/api/auth/confirm-email', { token: first })).status).toBe(400);
    expect((await me(mei)).pendingEmail).toBe('second@acme.test');

    expect((await mei.del('/api/me/email')).status).toBe(200);
    expect((await mei.post('/api/auth/confirm-email', { token: confirmToken('second@acme.test') })).status).toBe(400);
    expect(await me(mei)).toMatchObject({ user: { email: 'mei@acme.test' }, pendingEmail: null });
  });

  it('refuses when the address was taken while the link waited', async () => {
    await mei.post('/api/me/email', { email: 'shared@acme.test', current: PASSWORD });
    const token = confirmToken('shared@acme.test');
    await admin.post('/api/users', { email: 'shared@acme.test', name: 'Someone', roleIds: [], isAdmin: true });
    expect((await mei.post('/api/auth/confirm-email', { token })).status).toBe(409);
    expect((await me(mei)).user.email).toBe('mei@acme.test');
  });

  it('refuses while workflow steps name the person by address', async () => {
    const res = await admin.post('/api/workflows', {
      name: 'Expense claim',
      description: 'Approved by Mei.',
      definition: {
        schemaVersion: 1,
        start: 'check',
        nodes: [{ id: 'check', type: 'approval', name: 'Approve', approver: { user: 'Mei@acme.test' }, mode: 'approve', title: 'OK?' }],
        edges: [],
      },
    });
    expect(res.status).toBe(201);
    expect((await mei.post('/api/me/email', { email: 'new@acme.test', current: PASSWORD })).body).toMatchObject({
      error: 'The steps of these workflows name you by email address: Expense claim. Ask a system admin to change those steps first.',
    });
    expect((await admin.patch('/api/users/' + (await userId('mei@acme.test')), { email: 'new@acme.test' })).status).toBe(409);
  });
});

describe('a system admin changing an address', () => {
  it('changes it at once and tells both addresses', async () => {
    const id = await userId('mei@acme.test');
    // A password link already sent to the old address.
    await new Client(app).post('/api/auth/forgot-password', { email: 'mei@acme.test' });
    const oldLink = lastLinkToken('mei@acme.test');
    expect((await mei.get('/api/me')).status).toBe(200);

    await db.update(users).set({ slackUserId: 'U-MEI', slackName: 'Mei', slackLinkedAt: new Date() }).where(eq(users.id, id));

    const res = await admin.patch('/api/users/' + id, { email: 'Mei.Chan@acme.test' });
    expect((res.body as UserDto).email).toBe('mei.chan@acme.test');
    // The account may now be someone else's: the password and the Slack account of whoever held it are gone with the old address.
    const [moved] = await db.select().from(users).where(eq(users.id, id));
    expect(moved).toMatchObject({ passwordHash: null, slackUserId: null, slackName: null, slackLinkedAt: null });
    // Whoever held the account at the old address is signed out, and the old link no longer works.
    expect((await mei.get('/api/me')).status).toBe(401);
    expect((await new Client(app).post('/api/auth/verify', { token: oldLink, password: 'another-password-456' })).status).toBe(400);
    const notice = testOutbox.find((m) => m.subject === 'Your Nodstep email address has changed');
    expect(notice?.to).toEqual(['mei@acme.test', 'mei.chan@acme.test']);
    expect(notice?.text).toContain('A system admin changed');
    expect(notice?.text).toContain('choose "Forgot your password?"');
    expect((await admin.patch('/api/users/' + id, { email: 'sam@acme.test' })).status).toBe(409);
    // Unchanged when the same address is sent again, as the edit form does.
    expect((await admin.patch('/api/users/' + id, { email: 'mei.chan@acme.test', name: 'Mei Chan' })).status).toBe(200);
  });
});

