import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, InvitationLinkDto, RoleDto, UserDto } from '@nodstep/shared';
import { buildApp, fromOwnPage, proxyTrust } from '../src/app';
import { ACCOUNT_TRIES, PASSWORD_TRIES } from '../src/routes/auth';
import { setSettingOverrides } from '../src/config';
import { db, pool } from '../src/db/client';
import { auditLog, users } from '../src/db/schema';
import { testOutbox } from '../src/mailer';
import { runMaintenance } from '../src/services/maintenance';
import { addWorkflow, Client, lastLinkToken, resetDb } from './helpers';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(resetDb);

const ADMIN = { email: 'admin@acme.test', name: 'Ada Admin', password: 'test-password-123' };

async function setUpAdmin(): Promise<{ admin: Client; roles: Record<string, string> }> {
  const admin = new Client(app);
  expect((await admin.post('/api/setup', ADMIN)).status).toBe(200);
  const roles = (await admin.get('/api/roles')).body as RoleDto[];
  return { admin, roles: Object.fromEntries(roles.map((r) => [r.name, r.id])) };
}

async function invite(admin: Client, email: string, roleIds: string[], extra: object = {}): Promise<UserDto> {
  const res = await admin.post('/api/users', { email, name: email.split('@')[0], roleIds, ...extra });
  expect(res.status).toBe(201);
  return res.body as UserDto;
}

async function signIn(email: string): Promise<Client> {
  const client = new Client(app);
  expect((await client.post('/api/auth/verify', { token: lastLinkToken(email), password: 'test-password-123' })).status).toBe(200);
  return client;
}

const auditActions = async (admin: Client) =>
  ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);

describe('first-run setup', () => {
  it('creates the first system admin and signs them in, and closes when they finish', async () => {
    const anon = new Client(app);
    expect((await anon.get('/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: false, adminCreated: false });

    const { admin } = await setUpAdmin();
    const me = (await admin.get('/api/me')).body;
    expect(me.user.email).toBe(ADMIN.email);
    // A system admin, and in the Business manager group so the example workflows' approvals reach them.
    expect(me.user.isAdmin).toBe(true);
    expect(me.user.roles.map((r: { name: string }) => r.name)).toEqual(['business_manager']);
    // A system admin may do everything, with or without groups.
    expect((await admin.call('PATCH', '/api/users/' + me.user.id, { roleIds: [] })).status).toBe(200);
    const alone = (await admin.get('/api/me')).body;
    expect(alone.permissions.system.admin).toBe(true);
    expect(alone.permissions.workflows).toEqual({ start: '*', approve: '*' });
    expect(alone.permissions.jobs.view).toBe('all');

    // Not finished yet: the installer stays open, for the admin only.
    expect((await anon.get('/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: false, adminCreated: true });
    expect((await anon.post('/api/setup', { password: 'test-password-123', email: 'intruder@evil.test', name: 'Intruder' })).status).toBe(400);
    // Only a system admin can finish it.
    expect((await anon.post('/api/setup/finish')).status).toBe(401);
    expect((await admin.post('/api/setup/finish')).status).toBe(200);

    expect((await anon.get('/api/setup/status')).body).toEqual({ needsSetup: false, codeRequired: false, adminCreated: false });
    const again = await anon.post('/api/setup', { password: 'test-password-123', email: 'admin@acme.test', name: 'Intruder' });
    expect(again.status).toBe(409);
    expect((await admin.post('/api/setup/finish')).status).toBe(409);
    expect(await auditActions(admin)).toEqual(expect.arrayContaining(['setup.first_admin_created', 'setup.finished']));
  });

  it('lets the admin carry on after closing the browser, and keeps what was saved', async () => {
    const first = new Client(app);
    expect((await first.post('/api/setup', ADMIN)).status).toBe(200);
    expect((await first.call('PUT', '/api/settings/general', { appUrl: 'http://localhost:3000', timezone: 'Asia/Hong_Kong' })).status).toBe(200);

    // The browser is closed. A new one carries on, with the same address and the password chosen.
    const later = new Client(app);
    expect((await later.get('/api/me')).status).toBe(401);
    // No setup code is asked for here, so nothing but the password shows who is asking: a new one is not taken.
    const stranger = await new Client(app).post('/api/setup', { email: 'admin@acme.test', password: 'a-new-password-456' });
    expect(stranger.status).toBe(401);
    const back = await later.post('/api/setup', { email: 'ADMIN@acme.test', password: 'test-password-123' });
    expect(back.status).toBe(200);
    // The browser that started is still signed in: carrying on with the password changes nothing.
    expect((await first.get('/api/me')).status).toBe(200);
    const me = (await later.get('/api/me')).body as { user: { email: string; name: string } };
    expect(me.user).toMatchObject({ email: 'admin@acme.test', name: 'Ada Admin' });
    expect(((await later.get('/api/settings')).body as { general: { timezone: string } }).general.timezone).toBe('Asia/Hong_Kong');
    // Still one admin, and the password is the one they chose.
    expect((await db.select().from(users)).length).toBe(1);
    expect((await new Client(app).post('/api/auth/password', { email: 'admin@acme.test', password: 'a-new-password-456' })).status).toBe(401);
    expect((await new Client(app).post('/api/auth/password', { email: 'admin@acme.test', password: 'test-password-123' })).status).toBe(200);
    expect(await auditActions(later)).toEqual(expect.arrayContaining(['setup.resumed', 'setup.resume_refused']));
  });
});

describe('first-run setup with existing users', () => {
  it('stays open until a system admin exists, whatever other users there are', async () => {
    // For example the demo users of the seed script, added before anyone opened the setup page.
    await db.insert(users).values({ email: 'mei@acme.test', name: 'Mei' });
    const anon = new Client(app);
    expect((await anon.get('/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: false, adminCreated: false });
    expect((await anon.post('/api/setup', { password: 'test-password-123', email: 'mei@acme.test', name: 'Mei' })).status).toBe(409);
    expect((await anon.post('/api/setup', ADMIN)).status).toBe(200);
    expect((await anon.post('/api/setup/finish')).status).toBe(200);
    expect((await anon.get('/api/setup/status')).body).toEqual({ needsSetup: false, codeRequired: false, adminCreated: false });
    expect((await new Client(app).post('/api/setup', { password: 'test-password-123', email: 'x@acme.test', name: 'X' })).status).toBe(409);
  });
});

describe('invitations', () => {
  afterEach(() => setSettingOverrides({}));

  it('tells a new user to email the AI only when the mailbox is read and their address may write to it', async () => {
    const { admin, roles } = await setUpAdmin();
    setSettingOverrides({ IMAP_HOST: 'imap.acme.test', IMAP_USER: 'ai@acme.test', IMAP_PASSWORD: 'pw' });
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    await invite(admin, 'sam@gmail.test', [roles.staff!]);
    const text = (to: string) => testOutbox.find((m) => m.to === to && /invited/.test(m.subject))!.text;
    expect(text('mei@acme.test')).toContain('To ask for something, email the AI at ai@acme.test, or sign in and use Ask the AI.');
    expect(text('sam@gmail.test')).toContain('To ask for something, sign in and use Ask the AI.');
  });

  it('adds a user without telling them, until a system admin sends the invitation', async () => {
    const { admin, roles } = await setUpAdmin();
    testOutbox.length = 0;
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!], { sendInvitation: false });
    expect(mei).toMatchObject({ invited: false, hasPassword: false, status: 'active' });

    // Nothing reaches Mei; the system admins are still told someone was added.
    expect(testOutbox.filter((m) => m.to === 'mei@acme.test')).toHaveLength(0);
    const notice = testOutbox.find((m) => m.subject === 'User added: mei@acme.test')!;
    expect(notice.text).toContain('added mei@acme.test, without sending them an invitation yet.');
    expect(await auditActions(admin)).toContain('user.added');

    // The first invitation is sent from the user list, and then counts as sent.
    const sent = await admin.post(`/api/users/${mei.id}/resend-invitation`);
    expect(sent.status).toBe(200);
    expect(testOutbox.find((m) => m.to === 'mei@acme.test')!.subject).toBe('You have been invited to Nodstep');
    expect(await auditActions(admin)).toContain('user.invitation_sent');
    expect(((await admin.get('/api/users')).body as UserDto[]).find((u) => u.id === mei.id)!.invited).toBe(true);

    // Users invited the usual way count as invited at once, and so does a copied link.
    expect((await invite(admin, 'sam@acme.test', [roles.staff!])).invited).toBe(true);
    const lee = await invite(admin, 'lee@acme.test', [roles.staff!], { sendInvitation: false });
    expect((await admin.post(`/api/users/${lee.id}/invitation-link`)).status).toBe(200);
    expect(((await admin.get('/api/users')).body as UserDto[]).find((u) => u.id === lee.id)!.invited).toBe(true);
  });
});

describe('passwords', () => {
  it('lets an invited person choose a password and then sign in with it', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    const invitation = testOutbox.find((m) => m.to === 'mei@acme.test' && /invited/.test(m.subject))!;
    expect(invitation.text).toContain('choose your password');
    // No AI mailbox is read here, so the invitation points to Ask the AI only.
    expect(invitation.text).toContain('To ask for something, sign in and use Ask the AI.');

    // Too short a password is refused, and the link still works afterwards.
    const token = lastLinkToken('mei@acme.test');
    const short = await new Client(app).post('/api/auth/verify', { token, password: 'short' });
    expect(short.status).toBe(400);
    const chosen = new Client(app);
    expect((await chosen.post('/api/auth/verify', { token, password: 'meis-own-password' })).status).toBe(200);
    expect((await chosen.get('/api/me')).body).toMatchObject({ user: { email: 'mei@acme.test' }, hasPassword: true });

    const mei = new Client(app);
    expect((await mei.post('/api/auth/password', { email: ' MEI@acme.test ', password: 'meis-own-password' })).status).toBe(200);
    expect((await mei.get('/api/me')).status).toBe(200);
    expect(await auditActions(admin)).toEqual(expect.arrayContaining(['auth.password_chosen', 'auth.signed_in']));
  });

  it('gives a system admin a fresh invitation link to pass on, until the person has chosen a password', async () => {
    const { admin, roles } = await setUpAdmin();
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    expect(mei.hasPassword).toBe(false);
    const emailed = lastLinkToken('mei@acme.test');

    // Only a system admin may make one.
    const staff = await signIn((await invite(admin, 'sam@acme.test', [roles.staff!])).email);
    expect((await staff.post(`/api/users/${mei.id}/invitation-link`)).status).toBe(403);

    const made = await admin.post(`/api/users/${mei.id}/invitation-link`);
    expect(made.status).toBe(200);
    const { link, expiresAt } = made.body as InvitationLinkDto;
    expect(link).toMatch(/\/auth\/verify#token=[\w-]+$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    // Only the newest link is live: the emailed one stops working.
    expect((await new Client(app).post('/api/auth/verify', { token: emailed, password: 'meis-own-password' })).status).toBe(400);
    const token = link.split('#token=')[1]!;
    // The page can say whose link it is before the password is chosen, without using the link up.
    expect((await new Client(app).post('/api/auth/verify/check', { token })).body).toEqual({ name: 'mei', email: 'mei@acme.test', joining: true });
    expect((await new Client(app).post('/api/auth/verify/check', { token: emailed })).status).toBe(400);
    expect((await new Client(app).post('/api/auth/verify', { token, password: 'meis-own-password' })).status).toBe(200);
    expect((await new Client(app).post('/api/auth/verify/check', { token })).status).toBe(400);
    expect(await auditActions(admin)).toContain('user.invitation_link_created');

    // Once a password is chosen there is nothing left to invite to.
    expect(((await admin.get('/api/users')).body as UserDto[]).find((u) => u.id === mei.id)!.hasPassword).toBe(true);
    const again = await admin.post(`/api/users/${mei.id}/invitation-link`);
    expect(again.status).toBe(400);
    expect((again.body as { error: string }).error).toContain('already chosen a password');
  });

  it('lets a system admin email the invitation again, until the person has chosen a password', async () => {
    const { admin, roles } = await setUpAdmin();
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    const first = lastLinkToken('mei@acme.test');

    // Only a system admin may resend it.
    const staff = await signIn((await invite(admin, 'sam@acme.test', [roles.staff!])).email);
    expect((await staff.post(`/api/users/${mei.id}/resend-invitation`)).status).toBe(403);

    testOutbox.length = 0;
    const resent = await admin.post(`/api/users/${mei.id}/resend-invitation`);
    expect(resent.status).toBe(200);
    expect(resent.body).toEqual({ sentTo: 'mei@acme.test' });
    expect(testOutbox).toHaveLength(1);
    expect(testOutbox[0]!.to).toBe('mei@acme.test');
    expect(testOutbox[0]!.subject).toBe('You have been invited to Nodstep');
    expect(testOutbox[0]!.text).toContain('choose your password');
    expect(await auditActions(admin)).toContain('user.invitation_resent');

    // Only the newest link is live: the first one stops working.
    const second = lastLinkToken('mei@acme.test');
    expect(second).not.toBe(first);
    expect((await new Client(app).post('/api/auth/verify', { token: first, password: 'meis-own-password' })).status).toBe(400);
    expect((await new Client(app).post('/api/auth/verify', { token: second, password: 'meis-own-password' })).status).toBe(200);

    // Once a password is chosen there is nothing left to invite to.
    const again = await admin.post(`/api/users/${mei.id}/resend-invitation`);
    expect(again.status).toBe(400);
    expect((again.body as { error: string }).error).toContain('already chosen a password');
  });

  it('does not resend an invitation to a disabled user', async () => {
    const { admin, roles } = await setUpAdmin();
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    expect((await admin.patch(`/api/users/${mei.id}`, { status: 'disabled' })).status).toBe(200);
    const res = await admin.post(`/api/users/${mei.id}/resend-invitation`);
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toContain('disabled');
  });

  it('says the same whether the address or the password is wrong', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'sam@acme.test', [roles.staff!]);
    const anon = new Client(app);
    const wrongPassword = await anon.post('/api/auth/password', { email: 'admin@acme.test', password: 'not-the-password' });
    const noSuchUser = await anon.post('/api/auth/password', { email: 'nobody@acme.test', password: 'not-the-password' });
    // Invited but no password chosen yet.
    const noPassword = await anon.post('/api/auth/password', { email: 'sam@acme.test', password: 'not-the-password' });
    for (const res of [wrongPassword, noSuchUser, noPassword]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(wrongPassword.body);
    }
    expect((await anon.get('/api/me')).status).toBe(401);
    expect((await auditActions(admin)).filter((a) => a === 'auth.password_refused')).toHaveLength(3);

    // A disabled account cannot sign in, even with the right password. With the right password it is told why,
    // rather than sent to a password reset that would not help; a wrong password still learns nothing.
    const [ada] = await db.select().from(users).where(eq(users.email, 'admin@acme.test'));
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, ada!.id));
    const disabled = await anon.post('/api/auth/password', { email: 'admin@acme.test', password: ADMIN.password });
    expect(disabled.status).toBe(403);
    expect((disabled.body as { error: string }).error).toBe('Your account is disabled. Ask a system admin if you need it again.');
    expect((await anon.post('/api/auth/password', { email: 'admin@acme.test', password: 'not-the-password' })).body).toEqual(wrongPassword.body);
    // Access that has ended says so.
    await db.update(users).set({ status: 'active', expiresAt: new Date(Date.now() - 60_000) }).where(eq(users.id, ada!.id));
    expect(((await anon.post('/api/auth/password', { email: 'admin@acme.test', password: ADMIN.password })).body as { error: string }).error).toBe(
      'Your access to Nodstep has ended. Ask a system admin if you need it again.',
    );
  });

  it('changes a password only with the current one, and signs out other places', async () => {
    const { admin } = await setUpAdmin();
    const elsewhere = new Client(app);
    expect((await elsewhere.post('/api/auth/password', { email: ADMIN.email, password: ADMIN.password })).status).toBe(200);

    expect((await admin.call('PUT', '/api/me/password', { current: 'not-the-password', password: 'a-better-password' })).status).toBe(400);
    expect((await admin.call('PUT', '/api/me/password', { password: 'a-better-password' })).status).toBe(400);
    expect((await admin.call('PUT', '/api/me/password', { current: ADMIN.password, password: 'a-better-password' })).status).toBe(200);

    // This browser stays signed in; the other one is signed out.
    expect((await admin.get('/api/me')).status).toBe(200);
    expect((await elsewhere.get('/api/me')).status).toBe(401);
    expect((await new Client(app).post('/api/auth/password', { email: ADMIN.email, password: ADMIN.password })).status).toBe(401);
    expect((await new Client(app).post('/api/auth/password', { email: ADMIN.email, password: 'a-better-password' })).status).toBe(200);
    expect(await auditActions(admin)).toContain('auth.password_changed');

    // Never stored as given.
    const [row] = await db.select().from(users).where(eq(users.email, ADMIN.email));
    expect(row!.passwordHash).toMatch(/^scrypt\$/);
    expect(row!.passwordHash).not.toContain('a-better-password');
  });

  it('emails a single-use link to choose a new password, to known users only', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    testOutbox.length = 0;

    const anon = new Client(app);
    expect((await anon.post('/api/auth/forgot-password', { email: 'nobody@acme.test' })).body).toEqual({ ok: true });
    expect(testOutbox).toHaveLength(0);

    expect((await anon.post('/api/auth/forgot-password', { email: 'MEI@acme.test' })).body).toEqual({ ok: true });
    expect(testOutbox).toHaveLength(1);

    expect(testOutbox[0]!.subject).toBe('Choose a new Nodstep password');
    const token = lastLinkToken('mei@acme.test');
    const mei = await signIn('mei@acme.test');
    expect((await mei.get('/api/me')).body.user.email).toBe('mei@acme.test');

    const reuse = await new Client(app).post('/api/auth/verify', { token, password: 'test-password-123' });
    expect(reuse.status).toBe(400);
  });

  it('ends other sessions when a new password is chosen through an emailed link', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    const elsewhere = await signIn('mei@acme.test');
    expect((await elsewhere.get('/api/me')).status).toBe(200);

    await new Client(app).post('/api/auth/forgot-password', { email: 'mei@acme.test' });
    const fresh = new Client(app);
    expect((await fresh.post('/api/auth/verify', { token: lastLinkToken('mei@acme.test'), password: 'another-password-456' })).status).toBe(200);
    expect((await fresh.get('/api/me')).status).toBe(200);
    expect((await elsewhere.get('/api/me')).status).toBe(401);
  });

  it('stops password guessing on one account, without letting a stranger lock the person out', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    await signIn('mei@acme.test');
    const attempt = (from: string, password: string) =>
      app.inject({ method: 'POST', url: '/api/auth/password', remoteAddress: from, payload: { email: 'mei@acme.test', password } });

    // Guessing from one address stops there.
    for (let i = 0; i < PASSWORD_TRIES; i++) expect((await attempt('198.51.100.7', 'wrong-password-' + i)).statusCode).toBe(401);
    expect((await attempt('198.51.100.7', 'test-password-123')).statusCode).toBe(429);
    // Mei, signing in from her own address, is not locked out by it.
    expect((await attempt('192.0.2.10', 'test-password-123')).statusCode).toBe(200);

    // Guessing spread over many addresses stops for the account as a whole.
    for (let i = PASSWORD_TRIES; i < ACCOUNT_TRIES; i++) expect((await attempt('203.0.113.' + (i % 250), 'wrong-password-' + i)).statusCode).toBe(401);
    expect((await attempt('192.0.2.10', 'test-password-123')).statusCode).toBe(429);
    // Other accounts are not affected.
    expect((await new Client(app).post('/api/auth/password', { email: ADMIN.email, password: ADMIN.password })).status).toBe(200);
  });

  it('believes no proxy about the client address unless told to', () => {
    expect(proxyTrust(undefined)).toBe(false);
    const oneHop = proxyTrust('1') as (address: string, hop: number) => boolean;
    expect([oneHop('10.0.0.1', 0), oneHop('203.0.113.9', 1)]).toEqual([true, false]);
    expect(proxyTrust('127.0.0.1, 10.0.0.0/8')).toEqual(['127.0.0.1', '10.0.0.0/8']);
    // "true" trusts one proxy, not every address a client claims to have passed through.
    const loose = proxyTrust('true') as (address: string, hop: number) => boolean;
    expect([loose('10.0.0.1', 0), loose('203.0.113.9', 1)]).toEqual([true, false]);
  });

  it('requires a session and ends it on sign-out', async () => {
    const { admin } = await setUpAdmin();
    expect((await new Client(app).get('/api/me')).status).toBe(401);
    await admin.post('/api/auth/logout');
    expect((await admin.get('/api/me')).status).toBe(401);
  });
});

describe('roles and permissions', () => {
  it('keeps staff out of system administration and audits the attempt', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'mei@acme.test', [roles.staff!]);
    const mei = await signIn('mei@acme.test');

    expect((await mei.get('/api/users')).status).toBe(403);
    expect((await mei.post('/api/users', { email: 'x@acme.test', name: 'X', roleIds: [], isAdmin: true })).status).toBe(403);
    expect((await mei.get('/api/audit-log')).status).toBe(403);
    expect(await auditActions(admin)).toContain('permission.denied');
  });

  it('audits group changes and emails every system admin', async () => {
    const { admin, roles } = await setUpAdmin();
    await invite(admin, 'second@acme.test', [], { isAdmin: true });
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    expect(testOutbox.find((m) => m.subject === 'User invited: mei@acme.test')?.text).toContain('Access: Staff');
    testOutbox.length = 0;

    const res = await admin.patch(`/api/users/${mei.id}`, { roleIds: [roles.staff, roles.business_manager] });
    expect(res.status).toBe(200);
    expect((res.body as UserDto).roles.map((r) => r.name)).toEqual(['business_manager', 'staff']);

    const notice = testOutbox.find((m) => m.subject === 'Access changed: mei@acme.test');
    expect(notice?.to).toEqual(expect.arrayContaining(['admin@acme.test', 'second@acme.test']));
    expect(notice?.text).toContain('After: Business manager, Staff');
    expect(await auditActions(admin)).toContain('user.roles_changed');

    // Making someone a system admin is told the same way.
    testOutbox.length = 0;
    await admin.patch(`/api/users/${mei.id}`, { isAdmin: true });
    expect(testOutbox.find((m) => m.subject === 'Access changed: mei@acme.test')?.text).toContain('After: System admin, Business manager, Staff');
    expect(await auditActions(admin)).toContain('user.made_admin');
  });

  it('lets a system admin add, change and delete groups', async () => {
    const { admin, roles } = await setUpAdmin();
    const permissions = {
      // A group can never grant system authority, whatever it is sent.
      system: { admin: true },
      workflows: { start: '*', approve: ['wf-1'], edit: false },
      actions: { read: '*', write: [] },
      rules: { approve: ['node'] },
      jobs: { view: 'own' },
    };
    const created = await admin.post('/api/roles', { name: 'Sales Manager', permissions });
    expect(created.status).toBe(201);
    const group = created.body as RoleDto;
    expect(group.permissions.system.admin).toBe(false);
    expect(group.isDefault).toBe(false);
    expect((await admin.post('/api/roles', { name: 'sales manager', permissions })).status).toBe(409);
    // A starting group's shown name is taken too.
    expect((await admin.post('/api/roles', { name: 'Staff', permissions })).status).toBe(409);
    expect((await admin.post('/api/roles', { name: 'bad', permissions: { system: {} } })).status).toBe(400);

    const lee = await invite(admin, 'lee@acme.test', [group.id]);
    const session = await signIn('lee@acme.test');
    expect((await session.get('/api/me')).body.permissions.system.admin).toBe(false);
    expect((await session.get('/api/users')).status).toBe(403);

    const renamed = await admin.patch('/api/roles/' + group.id, { name: 'Sales Managers', isDefault: true });
    expect(renamed.body).toMatchObject({ name: 'Sales Managers', isDefault: true, memberIds: [lee.id] });
    // The form sends the permissions on every save; unchanged, they are not recorded as changed.
    const before = (await auditActions(admin)).length;
    await admin.patch('/api/roles/' + group.id, { name: 'Sales Managers', isDefault: false, permissions });
    const entries = await auditActions(admin);
    expect(entries.length - before).toBe(1);
    expect(entries[0]).toBe('role.updated');
    await admin.patch('/api/roles/' + group.id, { isDefault: false, permissions });
    expect((await auditActions(admin)).length).toBe(entries.length);

    // A group that workflows ask cannot be renamed or deleted under them.
    await addWorkflow('purchase-request');
    const blocked = await admin.call('DELETE', '/api/roles/' + roles.business_manager);
    expect(blocked.status).toBe(409);
    expect((blocked.body as { error: string }).error).toContain('Purchase request');
    expect((await admin.patch('/api/roles/' + roles.business_manager, { name: 'Managers' })).status).toBe(409);

    // Deleting a group keeps its members.
    expect((await admin.call('DELETE', '/api/roles/' + group.id)).status).toBe(200);
    const after = ((await admin.get('/api/users')).body as UserDto[]).find((u) => u.id === lee.id)!;
    expect(after.roles).toEqual([]);
    expect(await auditActions(admin)).toEqual(expect.arrayContaining(['role.created', 'role.updated', 'role.deleted']));
  });

  it('needs a group or system admin for each user', async () => {
    const { admin } = await setUpAdmin();
    const res = await admin.post('/api/users', { email: 'nobody@acme.test', name: 'Nobody', roleIds: [] });
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe('Choose at least one group, or make the user a system admin.');
  });
});

describe('never zero admins', () => {
  it('refuses to disable, demote or expire the last system admin', async () => {
    const { admin, roles } = await setUpAdmin();
    const me = (await admin.get('/api/me')).body.user as UserDto;
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    expect((await admin.patch(`/api/users/${me.id}`, { status: 'disabled' })).status).toBe(409);
    expect((await admin.patch(`/api/users/${me.id}`, { isAdmin: false, roleIds: [roles.staff] })).status).toBe(409);
    expect((await admin.patch(`/api/users/${me.id}`, { expiresAt: tomorrow })).status).toBe(409);

    // Nothing above was applied.
    const still = (await admin.get('/api/me')).body;
    expect(still.user.status).toBe('active');
    expect(still.permissions.system.admin).toBe(true);

    // With a second permanent admin, the first can step down.
    await invite(admin, 'second@acme.test', [], { isAdmin: true });
    expect((await admin.patch(`/api/users/${me.id}`, { isAdmin: false, roleIds: [roles.staff] })).status).toBe(200);
    expect((await admin.get('/api/users')).status).toBe(403);
  });
});

describe('expiring access', () => {
  it('blocks an expired account at once and the worker disables it', async () => {
    const { admin, roles } = await setUpAdmin();
    const soon = new Date(Date.now() + 60_000).toISOString();
    const consultant = await invite(admin, 'consultant@ext.test', [], { isAdmin: true, expiresAt: soon });
    const session = await signIn('consultant@ext.test');
    expect((await session.get('/api/users')).status).toBe(200);

    // Move the expiry into the past.
    await db.update(users).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(users.id, consultant.id));
    expect((await session.get('/api/me')).status).toBe(401);

    expect(await runMaintenance()).toEqual(['consultant@ext.test']);
    const list = (await admin.get('/api/users')).body as UserDto[];
    expect(list.find((u) => u.id === consultant.id)?.status).toBe('disabled');
    expect(await auditActions(admin)).toContain('user.expired');
  });

  it('ends the sessions of a disabled user', async () => {
    const { admin, roles } = await setUpAdmin();
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    const session = await signIn('mei@acme.test');
    expect((await admin.patch(`/api/users/${mei.id}`, { status: 'disabled' })).status).toBe(200);
    expect((await session.get('/api/me')).status).toBe(401);
    await new Client(app).post('/api/auth/forgot-password', { email: 'mei@acme.test' });
    expect(testOutbox.filter((m) => m.subject.includes('sign-in link'))).toHaveLength(0);
  });
});

describe('audit log', () => {
  it('is append-only at the database level', async () => {
    await setUpAdmin();
    await expect(db.update(auditLog).set({ action: 'tampered' })).rejects.toThrow();
    await expect(db.delete(auditLog)).rejects.toThrow();
    await expect(db.execute(sql`truncate audit_log`)).rejects.toThrow();
    const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(auditLog);
    expect(row?.n).toBeGreaterThan(0);
  });
});

describe('links and pages of its own', () => {
  it('ends every other link once a password is set', async () => {
    const { admin, roles } = await setUpAdmin();
    const mei = await invite(admin, 'mei@acme.test', [roles.staff!]);
    const first = lastLinkToken('mei@acme.test');
    expect((await admin.post(`/api/users/${mei.id}/invitation-link`)).status).toBe(200);
    const second = ((await admin.post(`/api/users/${mei.id}/invitation-link`)).body as InvitationLinkDto).link.split('token=')[1]!;
    const anon = new Client(app);
    expect((await anon.post('/api/auth/verify', { token: second, password: 'test-password-123' })).status).toBe(200);
    // The older link, still in a mailbox somewhere, cannot set the password again.
    expect((await new Client(app).post('/api/auth/verify/check', { token: first })).status).toBe(400);
    expect((await new Client(app).post('/api/auth/verify', { token: first, password: 'another-password-456' })).status).toBe(400);
  });

  it('does not take a page loaded over plain http as its own where it is served over https', () => {
    const request = (origin: string, protocol = 'http', host = 'nodstep.acme.test') => ({ headers: { origin }, host, protocol }) as never;
    setSettingOverrides({ APP_URL: 'https://nodstep.acme.test' });
    try {
      expect(fromOwnPage(request('https://nodstep.acme.test'))).toBe(true);
      expect(fromOwnPage(request('http://nodstep.acme.test'))).toBe(false);
      expect(fromOwnPage(request('https://evil.test'))).toBe(false);
      // Reached at another name, over https as the proxy reports it.
      expect(fromOwnPage(request('http://other.acme.test', 'https', 'other.acme.test'))).toBe(false);
      expect(fromOwnPage(request('https://other.acme.test', 'https', 'other.acme.test'))).toBe(true);
    } finally {
      setSettingOverrides({});
    }
    // Served over plain http, as on a test machine: its own http page is its own.
    expect(fromOwnPage(request('http://localhost:3000', 'http', 'localhost:3000'))).toBe(true);
  });
});
