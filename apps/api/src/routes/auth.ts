import type { FastifyInstance } from 'fastify';
import { and, count, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { PASSWORD_MIN_LENGTH, ROLE_BUSINESS_MANAGER, type EmailChangeDto, type EmailConfirmationDto, type LinkOwnerDto, type MeDto, type SetupStatusDto, type SignInMethodsDto } from '@nodstep/shared';
import { audit } from '../audit';
import {
  clearSessionCookie,
  createSession,
  requireSystemAdmin,
  requireUser,
  setSessionCookie,
} from '../auth/session';
import { hashPassword, verifyPassword } from '../auth/password';
import { hashToken, newToken } from '../auth/tokens';
import { config, isTest } from '../config';
import { db, type DbOrTx } from '../db/client';
import { auditLog, emailChanges, loginTokens, roles, sessions, userRoles, users } from '../db/schema';
import { HttpError } from '../errors';
import { mailDelivery, sendMail, sendMailSafely } from '../mailer';
import { aiModelConnected } from '../model';
import { checkConfirmation, confirmEmail } from '../services/email-confirmations';
import { refreshSettings, writeSection } from '../services/settings-store';
import { finishSetup, forgetSetupCode, needsSetup, setupCodeMatches, setupCodeRequired, systemAdmins } from '../services/setup-code';
import { isMultiTenant } from '../tenancy';
import {
  assertEmailChangeAllowed,
  changeEmail,
  createLoginLink,
  EMAIL_CHANGE_HOURS,
  ensureDefaultRoles,
  isUsable,
  loadUser,
  lockIdentity,
  normalizeEmail,
  sendEmailChangedNotice,
} from '../services/users';

const Password = z
  .string()
  .min(PASSWORD_MIN_LENGTH, 'Use a password of at least ' + PASSWORD_MIN_LENGTH + ' characters.')
  .max(200, 'Use a password of at most 200 characters.');
const SetupBody = z.object({
  email: z.string().trim().email().max(254),
  /** Needed the first time, when the admin account is created. */
  name: z.string().trim().min(1).max(120).optional(),
  password: Password,
  /** The code written to the server log at first start. */
  code: z.string().max(100).optional(),
  /** The time zone of the admin's browser, as a first value for the company's time zone. */
  timezone: z.string().max(60).optional(),
});
const EmailBody = z.object({ email: z.string().trim().email().max(254) });
const SignInBody = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(200) });
const ChooseBody = z.object({ token: z.string().min(20).max(200), password: Password });
const ChangeBody = z.object({ current: z.string().max(200).optional(), password: Password });
const NewEmailBody = z.object({ email: z.string().trim().email().max(254), current: z.string().max(200).optional() });
const TokenBody = z.object({ token: z.string().min(20).max(200) });
const EMAIL_LINK_GONE = 'This link is invalid or has expired. On your account page in Nodstep, ask for a new one.';

/** A waiting change of address whose link has not expired. */
async function pendingEmailChange(token: string) {
  const [row] = await db
    .select()
    .from(emailChanges)
    .where(and(eq(emailChanges.tokenHash, hashToken(token)), gt(emailChanges.expiresAt, new Date())));
  return row ?? null;
}

/** Said whenever an email and password do not match, whichever of the two is wrong. */
const WRONG = 'That email address and password do not match. Check them, or choose "Forgot your password?".';

const isTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** Per-address request limit for the unauthenticated routes. Relaxed under test. */
const limited = (max: number) => ({ config: { rateLimit: { max: isTest ? 10_000 : max, timeWindow: '1 minute' } } });

/** How long after the first admin is made the setup code can still sign that admin back in. */
export const SETUP_RESUME_HOURS = 24;

/** Wrong passwords allowed for one account from one address in 15 minutes. */
export const PASSWORD_TRIES = 10;
/**
 * Wrong passwords allowed for one account from all addresses together in 15
 * minutes. Far more than one person mistypes, so that a stranger cannot lock
 * someone out by guessing from one address, and still a hard stop for
 * guessing spread over many addresses.
 */
export const ACCOUNT_TRIES = 100;

async function recentRefusals(email: string, ip?: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, 'auth.password_refused'),
        gt(auditLog.at, new Date(Date.now() - 15 * 60_000)),
        sql`${auditLog.detail}->>'email' = ${email}`,
        sql`${auditLog.detail}->>'reason' = 'wrong email or password'`,
        ip === undefined ? undefined : sql`${auditLog.detail}->>'ip' = ${ip}`,
      ),
    );
  return Number(row?.n ?? 0);
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/setup/status', async (): Promise<SetupStatusDto> => {
    const open = await needsSetup();
    return { needsSetup: open, codeRequired: open && setupCodeRequired(), adminCreated: open && (await systemAdmins()).length > 0 };
  });

  /**
   * The installer's first page. With the setup code from the server log, it
   * creates the admin account and signs the admin in. Until the installation
   * is finished, the admin who started it, and nobody else, can use it again
   * to get back in. With the password they chose, at any time. With the
   * setup code and a new password, which becomes theirs, for a day after
   * they started: that is how an admin who forgot the password carries on.
   * Where no setup code is asked for there is nothing to show who is
   * asking, so only the password gets them back in.
   */
  app.post('/api/setup', limited(10), async (req, reply) => {
    const body = SetupBody.parse(req.body);
    const email = normalizeEmail(body.email);
    if (!(await needsSetup())) throw new HttpError(409, 'Setup is already complete.');
    // Whoever sets the installation up must hold the code from the server log.
    if (!setupCodeMatches(body.code)) {
      await audit(db, { actor: null, action: 'setup.code_refused', detail: { email, ip: req.ip } });
      throw new HttpError(403, 'That setup code is not right. Copy it from the terminal where Nodstep was started, or from the server log.');
    }
    const passwordHash = await hashPassword(body.password);
    const token = await db.transaction(async (tx) => {
      await lockIdentity(tx);
      await ensureDefaultRoles(tx);
      if (!(await needsSetup(tx))) throw new HttpError(409, 'Setup is already complete.');
      const admins = await systemAdmins(tx);

      if (admins.length > 0) {
        // Carrying on: only as the admin who started, the first one. A system admin added since signs in once setup is finished.
        const admin = admins[0]!;
        if (admin.email !== email) throw new HttpError(400, 'Use the email address you gave when you started setting up.');
        const [row] = await tx.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, admin.id));
        if (await verifyPassword(body.password, row?.passwordHash ?? null)) {
          await audit(tx, { actor: { id: admin.id, email }, action: 'setup.resumed', object: `user:${admin.id}`, detail: { with: 'password' } });
          return createSession(tx, admin.id, 'setup');
        }
        // Not their password. A new one is taken only with the setup code, which is in the server log for
        // anyone who can read it, so only for a short while.
        const refuse = async (status: number, message: string): Promise<never> => {
          // Outside the transaction, so that the refusal is kept.
          await audit(db, { actor: null, action: 'setup.resume_refused', detail: { email, ip: req.ip } });
          throw new HttpError(status, message);
        };
        if (!setupCodeRequired()) await refuse(401, 'That is not the password you chose when you started setting up. This installation asks for no setup code, so only that password carries on.');
        if (Date.now() - admin.createdAt.getTime() > SETUP_RESUME_HOURS * 3_600_000) {
          await refuse(409, 'Setup was started more than ' + SETUP_RESUME_HOURS + ' hours ago, so the setup code no longer sets a new password. Carry on with the password you chose when you started. If you have lost it, run the reset-password command on the server.');
        }
        await tx.update(users).set({ passwordHash, ...(body.name ? { name: body.name } : {}) }).where(eq(users.id, admin.id));
        await tx.delete(sessions).where(eq(sessions.userId, admin.id));
        await audit(tx, { actor: { id: admin.id, email }, action: 'setup.resumed', object: `user:${admin.id}`, detail: { with: 'setup code' } });
        return createSession(tx, admin.id, 'setup');
      }

      if (!body.name) throw new HttpError(400, 'Name: give your name.');
      const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (taken) throw new HttpError(409, 'A user with this email already exists. Use a different address.');
      const [user] = await tx.insert(users).values({ email, name: body.name, passwordHash, isAdmin: true }).returning();
      if (!user) throw new Error('Setup failed to create the first admin');
      // Also in the Business manager group, so approvals sent to that group reach
      // whoever sets Nodstep up and tries it.
      const [managerRole] = await tx.select().from(roles).where(eq(roles.name, ROLE_BUSINESS_MANAGER));
      if (managerRole) await tx.insert(userRoles).values({ userId: user.id, roleId: managerRole.id });
      await audit(tx, {
        actor: { id: user.id, email },
        action: 'setup.first_admin_created',
        object: `user:${user.id}`,
        detail: { email, name: body.name },
      });
      // The address the admin is at becomes the address used in emailed links,
      // so nobody has to type it. A hosted company's address is fixed by the server.
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const timezone = body.timezone && isTimeZone(body.timezone) ? body.timezone : config.TIMEZONE;
      if (!isMultiTenant() && /^https?:\/\/[^/?#]+$/.test(origin)) {
        await writeSection(tx, 'general', { appUrl: origin, timezone });
      }
      return createSession(tx, user.id, 'setup');
    });
    await refreshSettings();
    setSessionCookie(reply, token);
    return { ok: true };
  });

  /** The last step of the installer. From now on people sign in the normal way, and the setup code is gone. */
  app.post('/api/setup/finish', async (req) => {
    const auth = await requireSystemAdmin(req);
    if (!(await needsSetup())) throw new HttpError(409, 'Setup is already complete.');
    await db.transaction(async (tx) => {
      await finishSetup(tx);
      await audit(tx, { actor: auth.user, action: 'setup.finished' });
    });
    forgetSetupCode();
    return { ok: true };
  });

  /** How people sign in here. Public: the sign-in page needs it. */
  app.get('/api/auth/methods', async (): Promise<SignInMethodsDto> => {
    return { delivery: mailDelivery() };
  });

  /** Sign in with an email address and a password. */
  app.post('/api/auth/password', limited(10), async (req, reply) => {
    const body = SignInBody.parse(req.body);
    const email = normalizeEmail(body.email);
    // Limited for this account from this address, and for this account from everywhere, much higher:
    // guessing from many addresses gets nowhere, and guessing from one cannot lock the person out.
    if ((await recentRefusals(email, req.ip)) >= PASSWORD_TRIES || (await recentRefusals(email)) >= ACCOUNT_TRIES) {
      throw new HttpError(429, 'Too many wrong passwords for this account. Wait 15 minutes, or choose "Forgot your password?".');
    }
    const [row] = await db.select({ id: users.id, passwordHash: users.passwordHash }).from(users).where(eq(users.email, email));
    // Checked even when there is no such user, so the answer takes as long and says the same.
    const matches = await verifyPassword(body.password, row?.passwordHash ?? null);
    const user = row && matches ? await loadUser(db, row.id) : null;
    if (!user) {
      await audit(db, { actor: null, action: 'auth.password_refused', detail: { email, ip: req.ip, reason: 'wrong email or password' } });
      throw new HttpError(401, WRONG);
    }
    // The password was right, so saying why the account may not sign in reveals nothing to a stranger,
    // and spares the person a password reset that would not help.
    if (!isUsable(user)) {
      const expired = user.status === 'active';
      await audit(db, { actor: null, action: 'auth.password_refused', detail: { email, ip: req.ip, reason: expired ? 'access ended' : 'account disabled' } });
      throw new HttpError(403, (expired ? 'Your access to Nodstep has ended.' : 'Your account is disabled.') + ' Ask a system admin if you need it again.');
    }
    const sessionToken = await createSession(db, user.id, 'password');
    await audit(db, { actor: user, action: 'auth.signed_in', object: `user:${user.id}`, detail: { method: 'password' } });
    setSessionCookie(reply, sessionToken);
    return { ok: true };
  });

  /**
   * "Forgot your password?": email a link to choose a new one. The answer
   * never reveals whether the address has an account.
   */
  app.post('/api/auth/forgot-password', limited(5), async (req) => {
    const email = normalizeEmail(EmailBody.parse(req.body).email);
    const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    const user = row ? await loadUser(db, row.id) : null;
    if (user && isUsable(user)) {
      const link = await createLoginLink(db, user.id, config.LOGIN_LINK_MINUTES * 60_000);
      // Not awaited: waiting for the mail server only when the account exists would tell a stranger it does.
      void sendMailSafely(
        {
          to: user.email,
          subject: 'Choose a new Nodstep password',
          text: [
            `Hello ${user.name},`,
            '',
            'Someone asked to choose a new password for your Nodstep account. Open this link to do it:',
            link,
            '',
            `It works once and expires in ${config.LOGIN_LINK_MINUTES} minutes. If you did not ask for it, ignore this email: your password stays as it is.`,
          ].join('\n'),
        },
        (err) => req.log.error({ err }, 'Could not send the password email'),
      );
    }
    return { ok: true };
  });

  /**
   * Whose a link is, so the page can greet the person before they choose a
   * password: their name and address, and whether they are joining or
   * choosing a new password. The link is not used up.
   */
  app.post('/api/auth/verify/check', limited(20), async (req): Promise<LinkOwnerDto> => {
    const { token } = z.object({ token: z.string().min(20).max(200) }).parse(req.body);
    const [found] = await db
      .select({ userId: loginTokens.userId })
      .from(loginTokens)
      .where(and(eq(loginTokens.tokenHash, hashToken(token)), isNull(loginTokens.usedAt), gt(loginTokens.expiresAt, new Date())));
    const user = found ? await loadUser(db, found.userId) : null;
    if (!user || !isUsable(user)) {
      throw new HttpError(400, 'This link is invalid or has expired. On the sign-in page, choose "Forgot your password?" to get a new one.');
    }
    return { name: user.name, email: user.email, joining: !user.hasPassword };
  });

  /**
   * Open an emailed link (an invitation, or "Forgot your password?"): choose
   * a password and sign in. A link works once.
   */
  app.post('/api/auth/verify', limited(20), async (req, reply) => {
    const { token, password } = ChooseBody.parse(req.body);
    const passwordHash = await hashPassword(password);
    const [used] = await db
      .update(loginTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(loginTokens.tokenHash, hashToken(token)),
          isNull(loginTokens.usedAt),
          gt(loginTokens.expiresAt, new Date()),
        ),
      )
      .returning({ userId: loginTokens.userId });
    const user = used ? await loadUser(db, used.userId) : null;
    if (!user || !isUsable(user)) {
      throw new HttpError(400, 'This link is invalid or has expired. On the sign-in page, choose "Forgot your password?" to get a new one.');
    }
    await db.update(users).set({ passwordHash }).where(eq(users.id, user.id));
    // A new password ends every other session, as changing it while signed in does. It also
    // ends every other link sent to this person: an older invitation or reset link, still in
    // a mailbox somewhere, must not set the password again.
    await db.delete(sessions).where(eq(sessions.userId, user.id));
    await db.update(loginTokens).set({ usedAt: new Date() }).where(and(eq(loginTokens.userId, user.id), isNull(loginTokens.usedAt)));
    const sessionToken = await createSession(db, user.id, 'link');
    await audit(db, { actor: user, action: 'auth.password_chosen', object: `user:${user.id}` });
    setSessionCookie(reply, sessionToken);
    return { ok: true };
  });

  /** Change your own password. The current one is needed, if you have one. */
  app.put('/api/me/password', limited(10), async (req) => {
    const auth = requireUser(req);
    const body = ChangeBody.parse(req.body);
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, auth.user.id));
    if (row?.passwordHash && !(await verifyPassword(body.current ?? '', row.passwordHash))) {
      throw new HttpError(400, 'Your current password is not right.');
    }
    await db.update(users).set({ passwordHash: await hashPassword(body.password) }).where(eq(users.id, auth.user.id));
    // Signed in elsewhere with the old password? Those sessions end.
    await db.delete(sessions).where(and(eq(sessions.userId, auth.user.id), sql`${sessions.id} <> ${auth.sessionId}`));
    // So do links sent earlier to set a password.
    await db.update(loginTokens).set({ usedAt: new Date() }).where(and(eq(loginTokens.userId, auth.user.id), isNull(loginTokens.usedAt)));
    await audit(db, { actor: auth.user, action: 'auth.password_changed', object: `user:${auth.user.id}` });
    return { ok: true };
  });

  /**
   * Ask to change your own email address. A link goes to the new address,
   * and the address changes only when it is opened, so nobody moves an
   * account to an address they cannot read. The current password is needed,
   * if you have one.
   */
  app.post('/api/me/email', limited(5), async (req): Promise<{ pendingEmail: string }> => {
    const auth = requireUser(req);
    const body = NewEmailBody.parse(req.body);
    const to = normalizeEmail(body.email);
    if (to === auth.user.email) throw new HttpError(400, 'That is already your email address.');
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, auth.user.id));
    if (row?.passwordHash && !(await verifyPassword(body.current ?? '', row.passwordHash))) {
      throw new HttpError(400, 'Your current password is not right.');
    }
    // Said now, rather than only once the link is opened.
    await assertEmailChangeAllowed(db, { userId: auth.user.id, from: auth.user.email, to, byAdmin: false });

    const token = newToken();
    await db.transaction(async (tx) => {
      // Only the latest request counts.
      await tx.delete(emailChanges).where(eq(emailChanges.userId, auth.user.id));
      await tx.insert(emailChanges).values({
        userId: auth.user.id,
        newEmail: to,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + EMAIL_CHANGE_HOURS * 3_600_000),
      });
    });
    try {
      await sendMail({
        to,
        subject: 'Confirm your new Nodstep email address',
        text: [
          `Hello ${auth.user.name},`,
          '',
          `You asked to change the email address of your Nodstep account from ${auth.user.email} to this address. Open this link to confirm it:`,
          config.APP_URL.replace(/\/$/, '') + '/auth/confirm-email#token=' + token,
          '',
          `It works once and expires in ${EMAIL_CHANGE_HOURS} hours. Until then your address stays ${auth.user.email}. If you did not ask for this, ignore this email.`,
        ].join('\n'),
      });
    } catch (err) {
      await db.delete(emailChanges).where(eq(emailChanges.userId, auth.user.id));
      req.log.error({ err }, 'Could not send the email to confirm a new address');
      throw new HttpError(502, 'Could not send the email to confirm your new address. ' + (err instanceof Error ? err.message : ''));
    }
    await audit(db, { actor: auth.user, action: 'user.email_change_requested', object: `user:${auth.user.id}`, detail: { from: auth.user.email, to } });
    return { pendingEmail: to };
  });

  /** Drop a change of address that is waiting for its link to be opened. */
  app.delete('/api/me/email', async (req) => {
    const auth = requireUser(req);
    await db.delete(emailChanges).where(eq(emailChanges.userId, auth.user.id));
    return { ok: true };
  });

  /** Whose change of address a link confirms, so the page can say it before anything changes. */
  app.post('/api/auth/confirm-email/check', limited(20), async (req): Promise<EmailChangeDto> => {
    const { token } = TokenBody.parse(req.body);
    const pending = await pendingEmailChange(token);
    const user = pending ? await loadUser(db, pending.userId) : null;
    if (!pending || !user || !isUsable(user)) throw new HttpError(400, EMAIL_LINK_GONE);
    return { name: user.name, from: user.email, to: pending.newEmail };
  });

  /** Open the link sent to the new address: the account moves to it. */
  app.post('/api/auth/confirm-email', limited(20), async (req): Promise<EmailChangeDto> => {
    const { token } = TokenBody.parse(req.body);
    const done = await db.transaction(async (tx) => {
      const [pending] = await tx
        .select()
        .from(emailChanges)
        .where(and(eq(emailChanges.tokenHash, hashToken(token)), gt(emailChanges.expiresAt, new Date())))
        .for('update');
      const user = pending ? await loadUser(tx, pending.userId) : null;
      if (!pending || !user || !isUsable(user)) throw new HttpError(400, EMAIL_LINK_GONE);
      await changeEmail(tx, { userId: user.id, from: user.email, to: pending.newEmail, actor: { id: user.id, email: user.email }, byAdmin: false });
      return { name: user.name, from: user.email, to: pending.newEmail };
    });
    void sendEmailChangedNotice({ ...done, byAdmin: false }).catch((err: unknown) => req.log.error({ err }, 'Could not send the address-changed notice'));
    return done;
  });

  /** Which email a link to confirm an email to the AI is about, so the page can show it first. */
  app.post('/api/auth/confirm-request/check', limited(20), async (req): Promise<EmailConfirmationDto> => {
    const { token } = TokenBody.parse(req.body);
    return checkConfirmation(token);
  });

  /** The sender confirms they wrote that email to the AI: it is handled next. */
  app.post('/api/auth/confirm-request', limited(20), async (req): Promise<EmailConfirmationDto> => {
    const { token } = TokenBody.parse(req.body);
    return confirmEmail(token);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.auth) await db.delete(sessions).where(eq(sessions.id, req.auth.sessionId));
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.get('/api/me', async (req): Promise<MeDto> => {
    const auth = requireUser(req);
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, auth.user.id));
    const [manager] = auth.user.managerId ? await db.select({ name: users.name }).from(users).where(eq(users.id, auth.user.managerId)) : [];
    const [pending] = await db
      .select({ newEmail: emailChanges.newEmail })
      .from(emailChanges)
      .where(and(eq(emailChanges.userId, auth.user.id), gt(emailChanges.expiresAt, new Date())));
    return {
      user: auth.user,
      permissions: auth.permissions,
      hasPassword: Boolean(row?.passwordHash),
      managerName: manager?.name ?? null,
      aiConnected: aiModelConnected(),
      pendingEmail: pending?.newEmail ?? null,
    };
  });
}
