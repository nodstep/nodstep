import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  ALL_PERMISSIONS,
  DEFAULT_ROLES,
  roleLabel,
  upgradePermissions,
  type Permissions,
  type RoleDto,
  type UserConnectorDto,
  type UserDto,
} from '@nodstep/shared';
import { hashToken, newToken } from '../auth/tokens';
import { config } from '../config';
import type { DbOrTx, Tx } from '../db/client';
import { chatAccounts, connectorUserCredentials, connectors, emailChanges, loginTokens, roles, sessions, userRoles, users, workflows, workflowVersions } from '../db/schema';
import { HttpError } from '../errors';
import { audit } from '../audit';
import { ownKind, userSecrets } from './connector-oauth';
import { sendMail } from '../mailer';
import { activeChannel } from '../channels/registry';

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Active and not past its expiry date. */
export function isUsable(user: Pick<UserDto, 'status' | 'expiresAt'>): boolean {
  return user.status === 'active' && (user.expiresAt === null || new Date(user.expiresAt) > new Date());
}

/**
 * Serialise changes to users and roles, so two concurrent requests cannot
 * each remove "the other" last system admin.
 */
export async function lockIdentity(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(727001)`);
}

/**
 * Create the starting groups on a new installation. Safe to run on every
 * start: once any group exists, the admin's groups are left as they are, so a
 * deleted starting group stays deleted.
 */
export async function ensureDefaultRoles(dbOrTx: DbOrTx): Promise<void> {
  const [any] = await dbOrTx.select({ id: roles.id }).from(roles).limit(1);
  if (any) return;
  for (const [name, def] of Object.entries(DEFAULT_ROLES)) {
    await dbOrTx
      .insert(roles)
      .values({ name, builtIn: true, isDefault: def.isDefault ?? false, permissions: def.permissions })
      .onConflictDoNothing({ target: roles.name });
  }
}

export async function listRoles(dbOrTx: DbOrTx): Promise<RoleDto[]> {
  const rows = await dbOrTx.select().from(roles).orderBy(asc(roles.createdAt), asc(roles.name));
  const members = await dbOrTx.select().from(userRoles);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    builtIn: r.builtIn,
    isDefault: r.isDefault,
    permissions: upgradePermissions(r.permissions) as Permissions,
    memberIds: members.filter((m) => m.roleId === r.id).map((m) => m.userId),
  }));
}

export async function listUsers(dbOrTx: DbOrTx, ids?: string[]): Promise<UserDto[]> {
  const userRows = await dbOrTx
    .select()
    .from(users)
    .where(ids ? inArray(users.id, ids) : undefined)
    .orderBy(asc(users.createdAt));
  if (userRows.length === 0) return [];
  const roleRows = await dbOrTx
    .select({ userId: userRoles.userId, id: roles.id, name: roles.name })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(
      inArray(
        userRoles.userId,
        userRows.map((u) => u.id),
      ),
    )
    .orderBy(asc(roles.name));
  // Accounts in the chat app the company uses now. Links in one it no longer uses are kept, but do nothing.
  const chat = activeChannel();
  const chatRows = chat
    ? await dbOrTx
        .select({ userId: chatAccounts.userId, externalUserId: chatAccounts.externalUserId, displayName: chatAccounts.displayName })
        .from(chatAccounts)
        .where(and(eq(chatAccounts.channel, chat.id), inArray(chatAccounts.userId, userRows.map((u) => u.id))))
    : [];
  const chatOf = new Map(chatRows.map((r) => [r.userId, { channel: chat!.name, name: r.displayName ?? r.externalUserId }]));
  const keyRows = await dbOrTx
    .select({ userId: connectorUserCredentials.userId, connector: connectors.name, configEncrypted: connectorUserCredentials.configEncrypted })
    .from(connectorUserCredentials)
    .innerJoin(connectors, eq(connectors.id, connectorUserCredentials.connectorId))
    .where(inArray(connectorUserCredentials.userId, userRows.map((u) => u.id)))
    .orderBy(asc(connectors.name));
  // Where people may sign in themselves, someone who has not is shown too.
  const openRows = await dbOrTx
    .select({ name: connectors.name })
    .from(connectors)
    .where(and(eq(connectors.type, 'mcp'), eq(connectors.peopleSignIn, true), eq(connectors.status, 'active')))
    .orderBy(asc(connectors.name));
  const connectorsOf = (userId: string): UserConnectorDto[] => {
    const own = keyRows.flatMap((k): UserConnectorDto[] => {
      if (k.userId !== userId) return [];
      const secrets = userSecrets(k);
      const kind = ownKind(secrets);
      // A sign-in started and never finished is nothing yet.
      if (!kind) return [];
      const state = kind === 'sign-in' ? 'signed-in' : kind;
      return [{ name: k.connector, state, renewsItself: state === 'signed-in' && Boolean(secrets.oauth?.tokens?.refresh_token) }];
    });
    const none = openRows.filter((c) => !own.some((o) => o.name === c.name)).map((c): UserConnectorDto => ({ name: c.name, state: 'none', renewsItself: false }));
    return [...own, ...none].sort((a, b) => a.name.localeCompare(b.name));
  };
  return userRows.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    status: u.status,
    expiresAt: u.expiresAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
    isAdmin: u.isAdmin,
    managerId: u.managerId,
    roles: roleRows.filter((r) => r.userId === u.id).map((r) => ({ id: r.id, name: r.name })),
    hasPassword: u.passwordHash !== null,
    invited: u.invitedAt !== null,
    chatAccount: chatOf.get(u.id) ?? null,
    connectors: connectorsOf(u.id),
  }));
}

export async function loadUser(dbOrTx: DbOrTx, id: string): Promise<UserDto | null> {
  return (await listUsers(dbOrTx, [id]))[0] ?? null;
}

/** The permissions of each of the user's groups; a system admin also gets every permission. */
export async function loadUserPermissions(dbOrTx: DbOrTx, userId: string): Promise<Permissions[]> {
  const rows = await dbOrTx
    .select({ permissions: roles.permissions })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(eq(userRoles.userId, userId));
  const [user] = await dbOrTx.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId));
  // A group never grants system authority, whatever its stored document says.
  // A group saved before writing workflows and rules were for system admins only may still name them; they are dropped.
  const fromGroups = rows.map((r) => ({ ...(upgradePermissions(r.permissions) as Permissions), system: { admin: false } }));
  return user?.isAdmin ? [...fromGroups, ALL_PERMISSIONS] : fromGroups;
}

/**
 * "Never zero admins": at least one active system admin with no expiry date
 * must remain. Call inside the transaction, after applying the change; a
 * throw rolls it back.
 */
export async function assertPermanentAdminRemains(tx: Tx): Promise<void> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.status, 'active'), isNull(users.expiresAt), eq(users.isAdmin, true)));
  if (!row || row.n === 0) {
    throw new HttpError(
      409,
      'This would leave no active system admin without an expiry date. Make another user a system admin first.',
    );
  }
}

/** Replace a user's groups. Returns the group names before and after. */
export async function setUserRoles(
  tx: Tx,
  userId: string,
  roleIds: string[],
): Promise<{ before: string[]; after: string[] }> {
  const wanted = [...new Set(roleIds)];
  const found = wanted.length ? await tx.select().from(roles).where(inArray(roles.id, wanted)) : [];
  if (found.length !== wanted.length) throw new HttpError(400, 'One of the groups does not exist.');
  const current = await tx
    .select({ name: roles.name })
    .from(userRoles)
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(eq(userRoles.userId, userId));
  await tx.delete(userRoles).where(eq(userRoles.userId, userId));
  if (wanted.length) await tx.insert(userRoles).values(wanted.map((roleId) => ({ userId, roleId })));
  return { before: current.map((r) => r.name).sort(), after: found.map((r) => r.name).sort() };
}

/**
 * Create a single-use sign-in link. The token travels in the URL fragment,
 * which browsers never send to a server, so it stays out of access logs.
 */
export async function createLoginLink(dbOrTx: DbOrTx, userId: string, ttlMs: number): Promise<string> {
  const token = newToken();
  await dbOrTx.insert(loginTokens).values({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + ttlMs),
  });
  return `${config.APP_URL.replace(/\/$/, '')}/auth/verify#token=${token}`;
}

/** The email addresses of the active system admins. */
export async function systemAdminEmails(dbOrTx: DbOrTx): Promise<string[]> {
  const rows = await dbOrTx
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.isAdmin, true), eq(users.status, 'active')));
  return rows.map((r) => r.email);
}

/**
 * Changes to who may do what are visible: every system admin is told by
 * email when a user is invited, or their groups or system admin status change.
 */
export async function notifyRoleChange(
  dbOrTx: DbOrTx,
  change: { actorEmail: string; userEmail: string; before: string[]; after: string[]; added?: { invited: boolean } },
): Promise<void> {
  const admins = await systemAdminEmails(dbOrTx);
  if (admins.length === 0) return;
  const names = (list: string[]) => (list.length ? list.map(roleLabel).join(', ') : 'none');
  const what = change.added
    ? [
        change.added.invited
          ? `${change.actorEmail} invited ${change.userEmail}.`
          : `${change.actorEmail} added ${change.userEmail}, without sending them an invitation yet.`,
        '',
        `Access: ${names(change.after)}`,
      ]
    : [`${change.actorEmail} changed what ${change.userEmail} may do.`, '', `Before: ${names(change.before)}`, `After: ${names(change.after)}`];
  await sendMail({
    to: admins,
    subject: !change.added ? `Access changed: ${change.userEmail}` : change.added.invited ? `User invited: ${change.userEmail}` : `User added: ${change.userEmail}`,
    text: [
      ...what,
      '',
      'You receive this because you are a system admin. The change is in the audit log.',
    ].join('\n'),
  });
}

/** How long the link that confirms a new email address works. */
export const EMAIL_CHANGE_HOURS = 24;

/** Workflows whose active version or draft names this address, as the person a step asks. */
export async function workflowsNamingUser(dbOrTx: DbOrTx, email: string): Promise<string[]> {
  const rows = await dbOrTx
    .selectDistinct({ name: workflows.name })
    .from(workflowVersions)
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .where(
      and(
        inArray(workflowVersions.status, ['active', 'draft']),
        sql`lower(${workflowVersions.definition}::text) like ${'%"user": ' + JSON.stringify(email.toLowerCase()) + '%'}`,
      ),
    );
  return rows.map((r) => r.name).sort();
}

/**
 * Whether a person may move to a new email address. Refused when another user
 * has it, or when workflow steps name the old address, since those steps
 * would then ask nobody.
 */
export async function assertEmailChangeAllowed(
  dbOrTx: DbOrTx,
  change: { userId: string; from: string; to: string; byAdmin: boolean },
): Promise<void> {
  const [taken] = await dbOrTx.select({ id: users.id }).from(users).where(eq(users.email, change.to));
  if (taken && taken.id !== change.userId) throw new HttpError(409, 'Another user already has this email address.');
  const using = await workflowsNamingUser(dbOrTx, change.from);
  if (using.length > 0) {
    throw new HttpError(
      409,
      'The steps of these workflows name ' +
        (change.byAdmin ? 'this person' : 'you') +
        ' by email address: ' +
        using.join(', ') +
        '. ' +
        (change.byAdmin ? 'Change those steps first, then change the address.' : 'Ask a system admin to change those steps first.'),
    );
  }
}

/**
 * Give a person a new email address: the one they sign in with, and the one
 * the email gateway knows them by. Call inside a transaction.
 */
export async function changeEmail(
  tx: Tx,
  change: { userId: string; from: string; to: string; actor: { id: string; email: string }; byAdmin: boolean },
): Promise<void> {
  await lockIdentity(tx);
  await assertEmailChangeAllowed(tx, change);
  await tx.update(users).set({ email: change.to }).where(eq(users.id, change.userId));
  await tx.delete(emailChanges).where(eq(emailChanges.userId, change.userId));
  // Sign-in and password links already sent to the old address stop working.
  await tx.delete(loginTokens).where(and(eq(loginTokens.userId, change.userId), isNull(loginTokens.usedAt)));
  // An admin may be moving the account to someone who took over the role, so whoever held it
  // keeps no way in: they are signed out, and the password, the chat accounts and the person's
  // own sign-ins to other systems, which were all theirs, go. Whoever reads the new address
  // chooses a password from there. A person who moved their own account keeps everything.
  if (change.byAdmin) {
    await tx.delete(sessions).where(eq(sessions.userId, change.userId));
    await tx.update(users).set({ passwordHash: null }).where(eq(users.id, change.userId));
    await tx.delete(chatAccounts).where(eq(chatAccounts.userId, change.userId));
    await tx.delete(connectorUserCredentials).where(eq(connectorUserCredentials.userId, change.userId));
  }
  await audit(tx, {
    actor: change.actor,
    action: 'user.email_changed',
    object: `user:${change.userId}`,
    detail: { from: change.from, to: change.to },
  });
}

/** Tell the old address, and for a change an admin made the new one too, that the address changed. */
export async function sendEmailChangedNotice(change: { name: string; from: string; to: string; byAdmin: boolean }): Promise<void> {
  const by = change.byAdmin ? 'A system admin changed' : 'You changed';
  await sendMail({
    to: change.byAdmin ? [change.from, change.to] : change.from,
    subject: 'Your Nodstep email address has changed',
    text: [
      `Hello ${change.name},`,
      '',
      `${by} the email address of your Nodstep account from ${change.from} to ${change.to}.`,
      '',
      `From now on, sign in with ${change.to}. Emails to the AI count as yours only when they come from that address.`,
      '',
      ...(change.byAdmin
        ? [
            'The account\'s password, its links to chat apps and its own sign-ins to other systems were removed with the old address. To sign in, choose "Forgot your password?" on the sign-in page and give the new address.',
            '',
          ]
        : []),
      'If you did not expect this, tell your system admin.',
    ].join('\n'),
  });
}
