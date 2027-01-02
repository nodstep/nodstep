import { isDeepStrictEqual } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { mayEmailTheAi, PermissionsSchema, roleLabel, type AiMailboxStatusDto, type AuditEntryDto, type ReceivedEmailDto, type ReceivedEmailOutcome, type InvitationLinkDto, type RoleDto, type UserDto } from '@nodstep/shared';
import { audit } from '../audit';
import { aiMailboxStatus } from '../services/ai-mailbox';
import { requireSystemAdmin } from '../auth/session';
import { config } from '../config';
import { db } from '../db/client';
import { approvals, auditLog, escalations, jobs, loginTokens, messages, roles, sessions, userRoles, users, workflowVersions, workflows } from '../db/schema';
import type { DbOrTx, Tx } from '../db/client';
import { HttpError } from '../errors';
import { sendMail, sendMailSafely } from '../mailer';
import { getEmailSettings } from '../services/email-settings';
import { ruleScopeLabeller } from '../services/rules';
import {
  assertPermanentAdminRemains,
  createLoginLink,
  listRoles,
  listUsers,
  loadUser,
  lockIdentity,
  changeEmail,
  normalizeEmail,
  notifyRoleChange,
  sendEmailChangedNotice,
  setUserRoles,
} from '../services/users';

const IdParam = z.object({ id: z.string().uuid() });
const Expiry = z.string().datetime({ offset: true }).nullable();

const CreateUserBody = z
  .object({
    email: z.string().email().max(254),
    name: z.string().trim().min(1).max(120),
    roleIds: z.array(z.string().uuid()),
    isAdmin: z.boolean().default(false),
    managerId: z.string().uuid().nullable().optional(),
    expiresAt: Expiry.optional(),
    /** False adds them without telling them, for example while Nodstep is still being set up. */
    sendInvitation: z.boolean().default(true),
  })
  .refine((b) => b.roleIds.length > 0 || b.isAdmin, { message: 'Choose at least one group, or make the user a system admin.' });

const UpdateUserBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(254),
    status: z.enum(['active', 'disabled']),
    roleIds: z.array(z.string().uuid()),
    isAdmin: z.boolean(),
    managerId: z.string().uuid().nullable(),
    expiresAt: Expiry,
  })
  .partial();

/** A manager must be another existing user. */
/** How a new user asks for something: by email to the AI, when their address may, and in Nodstep itself. */
async function howToAsk(email: string): Promise<string> {
  const settings = await getEmailSettings();
  const byEmail = settings.incoming !== null && mayEmailTheAi(email, settings);
  return byEmail
    ? `To ask for something, email the AI at ${settings.address}, or sign in and use Ask the AI.`
    : 'To ask for something, sign in and use Ask the AI.';
}

/** The invitation email: a link to choose a password. */
async function invitationMail(dbOrTx: DbOrTx, invitedBy: string, user: { id: string; name: string; email: string }) {
  const how = [
    `${invitedBy} invited you to Nodstep. Open this link to choose your password:`,
    await createLoginLink(dbOrTx, user.id, config.INVITE_LINK_DAYS * 86_400_000),
    '',
    `It works once and expires in ${config.INVITE_LINK_DAYS} days. After that, choose "Forgot your password?" on the sign-in page.`,
    'From then on, sign in with this email address and your password.',
  ];
  return {
    to: user.email,
    subject: 'You have been invited to Nodstep',
    text: [`Hello ${user.name},`, '', ...how, '', await howToAsk(user.email)].join('\n'),
  };
}

/** The first invitation, emailed or as a link, is when someone stops being held back. */
async function markInvited(dbOrTx: DbOrTx, user: typeof users.$inferSelect): Promise<void> {
  if (!user.invitedAt) await dbOrTx.update(users).set({ invitedAt: new Date() }).where(eq(users.id, user.id));
}

/** Only someone who has not chosen a password, and may still sign in, can be invited again. */
function assertInvitable(user: typeof users.$inferSelect): void {
  if (user.passwordHash) {
    throw new HttpError(400, user.name + ' has already chosen a password. If they have forgotten it, they choose "Forgot your password?" on the sign-in page.');
  }
  if (user.status !== 'active' || (user.expiresAt && user.expiresAt <= new Date())) {
    throw new HttpError(400, user.name + ' is disabled or their access has expired. Make them active again first.');
  }
}

/** A user's changes for the audit log, with the manager as an email address rather than an id. */
async function readableChanges(tx: Tx, set: Partial<typeof users.$inferInsert>): Promise<Record<string, unknown>> {
  const { managerId, ...rest } = set;
  if (managerId === undefined) return rest;
  const [manager] = managerId ? await tx.select({ email: users.email }).from(users).where(eq(users.id, managerId)) : [];
  return { ...rest, directManager: manager?.email ?? null };
}

async function checkManager(tx: Tx, managerId: string | null | undefined, userId: string | null): Promise<void> {
  if (!managerId) return;
  if (managerId === userId) throw new HttpError(400, 'Direct manager: a person cannot be their own manager.');
  const [manager] = await tx.select({ id: users.id }).from(users).where(eq(users.id, managerId));
  if (!manager) throw new HttpError(400, 'Direct manager: that user does not exist.');
}

const GroupName = z.string().trim().min(1, 'Give the group a name.').max(60, 'Use at most 60 characters for the name.');
const CreateRoleBody = z.object({ name: GroupName, permissions: PermissionsSchema, isDefault: z.boolean().default(false) });
const UpdateRoleBody = z.object({ name: GroupName, permissions: PermissionsSchema, isDefault: z.boolean() }).partial();

/** A user's groups as names, with "System admin" added for an admin: what change notices list. */
const accessNames = (user: { isAdmin: boolean; roles: { name: string }[] }) => [
  ...(user.isAdmin ? ['System admin'] : []),
  ...user.roles.map((r) => r.name).sort(),
];

/** A group never grants system authority: that is the flag on the user. */
const groupPermissions = (p: z.infer<typeof PermissionsSchema>) => ({ ...p, system: { admin: false } });

/** Workflows whose active version or draft asks this group, by name, to approve or answer. */
async function workflowsUsingGroup(tx: Tx, name: string): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ name: workflows.name })
    .from(workflowVersions)
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .where(
      and(
        inArray(workflowVersions.status, ['active', 'draft']),
        sql`${workflowVersions.definition}::text like ${'%"role": ' + JSON.stringify(name) + '%'}`,
      ),
    );
  return rows.map((r) => r.name).sort();
}

/** Another group already has this name, written in any case, or shown with it. */
async function nameTaken(tx: Tx, name: string, except?: string): Promise<boolean> {
  const wanted = name.toLowerCase();
  const rows = await tx.select({ id: roles.id, name: roles.name }).from(roles);
  return rows.some((r) => r.id !== except && (r.name.toLowerCase() === wanted || roleLabel(r.name).toLowerCase() === wanted));
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Users, roles and the audit log: system administration. */
export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/users', async (req): Promise<UserDto[]> => {
    await requireSystemAdmin(req);
    return listUsers(db);
  });

  /**
   * Add a user. Unless the admin holds it back, they receive a link by email
   * to choose their password. A user who was not invited can still email the
   * AI; they are invited later with Send invitation.
   */
  app.post('/api/users', async (req, reply): Promise<UserDto> => {
    const auth = await requireSystemAdmin(req);
    const body = CreateUserBody.parse(req.body);
    const email = normalizeEmail(body.email);

    const { userId, after } = await db.transaction(async (tx) => {
      await lockIdentity(tx);
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (existing) throw new HttpError(409, 'A user with this email already exists.');
      await checkManager(tx, body.managerId, null);
      const [user] = await tx
        .insert(users)
        .values({
          email,
          name: body.name,
          isAdmin: body.isAdmin,
          managerId: body.managerId ?? null,
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
          invitedAt: body.sendInvitation ? new Date() : null,
        })
        .returning();
      if (!user) throw new Error('Insert returned no user');
      const change = await setUserRoles(tx, user.id, body.roleIds);
      await audit(tx, {
        actor: auth.user,
        action: body.sendInvitation ? 'user.invited' : 'user.added',
        object: `user:${user.id}`,
        detail: { email, name: body.name, groups: change.after, systemAdmin: body.isAdmin, expiresAt: body.expiresAt ?? null },
      });
      return { userId: user.id, after: accessNames({ isAdmin: body.isAdmin, roles: change.after.map((name) => ({ name })) }) };
    });

    const logError = (what: string) => (err: unknown) => req.log.error({ err }, what);
    if (body.sendInvitation) {
      await sendMailSafely(
        await invitationMail(db, auth.user.name, { id: userId, name: body.name, email }),
        logError('Could not send the invitation email'),
      );
    }
    await notifyRoleChange(db, { actorEmail: auth.user.email, userEmail: email, before: [], after, added: { invited: body.sendInvitation } }).catch(
      logError('Could not send the role-change notice'),
    );

    reply.code(201);
    return (await loadUser(db, userId))!;
  });

  /**
   * A new invitation link for someone who has not chosen a password yet, for
   * the admin to pass on themselves: when email is not set up, or the
   * invitation did not arrive. Earlier links for that person stop working,
   * so only the newest one is live.
   */
  app.post('/api/users/:id/invitation-link', async (req): Promise<InvitationLinkDto> => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    const [user] = await db.select().from(users).where(eq(users.id, id));
    if (!user) throw new HttpError(404, 'User not found.');
    assertInvitable(user);
    const ttl = config.INVITE_LINK_DAYS * 86_400_000;
    const link = await db.transaction(async (tx) => {
      await tx.update(loginTokens).set({ usedAt: new Date() }).where(and(eq(loginTokens.userId, id), isNull(loginTokens.usedAt)));
      const created = await createLoginLink(tx, id, ttl);
      await markInvited(tx, user);
      await audit(tx, { actor: auth.user, action: 'user.invitation_link_created', object: `user:${id}`, detail: { email: user.email } });
      return created;
    });
    return { link, expiresAt: new Date(Date.now() + ttl).toISOString() };
  });

  /**
   * Email the invitation to someone who has not chosen a password yet: the
   * first one for someone added without it, or again when the first one did
   * not arrive. Earlier links for that person
   * stop working, so only the one in this email is live. A mail server that
   * refuses the message is reported, so the admin knows to pass the link on
   * another way.
   */
  app.post('/api/users/:id/resend-invitation', async (req): Promise<{ sentTo: string }> => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    const [user] = await db.select().from(users).where(eq(users.id, id));
    if (!user) throw new HttpError(404, 'User not found.');
    assertInvitable(user);
    const mail = await db.transaction(async (tx) => {
      await tx.update(loginTokens).set({ usedAt: new Date() }).where(and(eq(loginTokens.userId, id), isNull(loginTokens.usedAt)));
      const action = user.invitedAt ? 'user.invitation_resent' : 'user.invitation_sent';
      await audit(tx, { actor: auth.user, action, object: `user:${id}`, detail: { email: user.email } });
      return invitationMail(tx, auth.user.name, user);
    });
    try {
      await sendMail(mail);
    } catch (err) {
      req.log.error({ err }, 'Could not resend the invitation email');
      throw new HttpError(502, 'The invitation could not be sent. ' + (err instanceof Error ? err.message : String(err)) + ' You can use Copy invitation link to pass it on yourself.');
    }
    // Only once it has gone: an invitation the mail server refused leaves them not invited yet.
    await markInvited(db, user);
    return { sentTo: user.email };
  });

  /** Change a user's name, email address, status, expiry date or roles. */
  app.patch('/api/users/:id', async (req): Promise<UserDto> => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    const body = UpdateUserBody.parse(req.body);

    let moved = null as { name: string; from: string; to: string } | null;
    const roleChange = await db.transaction(async (tx) => {
      await lockIdentity(tx);
      const before = await loadUser(tx, id);
      if (!before) throw new HttpError(404, 'User not found.');

      // For when a person's address changed and they cannot confirm it themselves, such as with single sign-on.
      const email = body.email === undefined ? before.email : normalizeEmail(body.email);
      if (email !== before.email) {
        await changeEmail(tx, { userId: id, from: before.email, to: email, actor: auth.user, byAdmin: true });
        moved = { name: body.name ?? before.name, from: before.email, to: email };
      }

      const set: Partial<typeof users.$inferInsert> = {};
      if (body.name !== undefined && body.name !== before.name) set.name = body.name;
      if (body.status !== undefined && body.status !== before.status) set.status = body.status;
      if (body.expiresAt !== undefined && body.expiresAt !== before.expiresAt) {
        set.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
      }
      if (body.managerId !== undefined && body.managerId !== before.managerId) {
        await checkManager(tx, body.managerId, id);
        set.managerId = body.managerId;
      }
      if (Object.keys(set).length > 0) {
        await tx.update(users).set(set).where(eq(users.id, id));
        await audit(tx, {
          actor: auth.user,
          action: 'user.updated',
          object: `user:${id}`,
          // Only what changed: an expiry date is listed when it was changed, as given (a date, or none).
          detail: { email: before.email, changes: { ...(await readableChanges(tx, set)), ...('expiresAt' in set ? { expiresAt: body.expiresAt } : {}) } },
        });
        if (set.status === 'disabled') await tx.delete(sessions).where(eq(sessions.userId, id));
      }

      if (body.roleIds !== undefined) {
        const result = await setUserRoles(tx, id, body.roleIds);
        if (!sameList(result.before, result.after)) {
          await audit(tx, {
            actor: auth.user,
            action: 'user.roles_changed',
            object: `user:${id}`,
            detail: { email: before.email, ...result },
          });
        }
      }
      if (body.isAdmin !== undefined && body.isAdmin !== before.isAdmin) {
        await tx.update(users).set({ isAdmin: body.isAdmin }).where(eq(users.id, id));
        await audit(tx, {
          actor: auth.user,
          action: body.isAdmin ? 'user.made_admin' : 'user.admin_removed',
          object: `user:${id}`,
          detail: { email: before.email },
        });
      }

      const after = (await loadUser(tx, id))!;
      if (after.roles.length === 0 && !after.isAdmin) throw new HttpError(400, 'Choose at least one group, or make the user a system admin.');
      await assertPermanentAdminRemains(tx);
      const change = { before: accessNames(before), after: accessNames(after) };
      return sameList(change.before, change.after) ? null : { ...change, userEmail: before.email };
    });

    if (moved) {
      await sendEmailChangedNotice({ ...moved, byAdmin: true }).catch((err: unknown) => req.log.error({ err }, 'Could not send the address-changed notice'));
    }
    if (roleChange) {
      await notifyRoleChange(db, { actorEmail: auth.user.email, ...roleChange }).catch((err: unknown) =>
        req.log.error({ err }, 'Could not send the role-change notice'),
      );
    }
    return (await loadUser(db, id))!;
  });

  app.get('/api/roles', async (req): Promise<RoleDto[]> => {
    await requireSystemAdmin(req);
    return listRoles(db);
  });

  /** Add a group. Only system admins manage groups. */
  app.post('/api/roles', async (req, reply): Promise<RoleDto> => {
    const auth = await requireSystemAdmin(req);
    const body = CreateRoleBody.parse(req.body);
    const id = await db.transaction(async (tx) => {
      await lockIdentity(tx);
      if (await nameTaken(tx, body.name)) throw new HttpError(409, 'A group with this name already exists.');
      const [created] = await tx
        .insert(roles)
        .values({ name: body.name, isDefault: body.isDefault, permissions: groupPermissions(body.permissions) })
        .returning();
      if (!created) throw new Error('Insert returned no group');
      await audit(tx, { actor: auth.user, action: 'role.created', object: `role:${created.id}`, detail: { name: created.name, permissions: created.permissions } });
      return created.id;
    });
    reply.code(201);
    return (await listRoles(db)).find((r) => r.id === id)!;
  });

  /** Rename a group, change what its members may do, or whether new users get it. */
  app.patch('/api/roles/:id', async (req): Promise<RoleDto> => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    const body = UpdateRoleBody.parse(req.body);
    await db.transaction(async (tx) => {
      await lockIdentity(tx);
      const [before] = await tx.select().from(roles).where(eq(roles.id, id));
      if (!before) throw new HttpError(404, 'Group not found.');
      const set: Partial<typeof roles.$inferInsert> = {};
      if (body.name !== undefined && body.name !== before.name) {
        if (await nameTaken(tx, body.name, id)) throw new HttpError(409, 'A group with this name already exists.');
        // Workflows name the group they ask; renaming it under them would leave their steps asking nobody.
        const using = await workflowsUsingGroup(tx, before.name);
        if (using.length) {
          throw new HttpError(409, 'The steps of these workflows name this group: ' + using.join(', ') + '. Change those steps first, then rename the group.');
        }
        set.name = body.name;
      }
      if (body.permissions !== undefined) {
        // The form sends every field on each save: only an actual change counts as a change of permissions.
        const permissions = groupPermissions(body.permissions);
        if (!isDeepStrictEqual(permissions, groupPermissions(before.permissions))) set.permissions = permissions;
      }
      if (body.isDefault !== undefined && body.isDefault !== before.isDefault) set.isDefault = body.isDefault;
      if (Object.keys(set).length === 0) return;
      await tx.update(roles).set(set).where(eq(roles.id, id));
      await audit(tx, {
        actor: auth.user,
        action: set.permissions ? 'role.permissions_changed' : 'role.updated',
        object: `role:${id}`,
        detail: { name: before.name, ...(set.name ? { newName: set.name } : {}), ...(set.permissions ? { before: before.permissions, after: set.permissions } : {}), ...(set.isDefault !== undefined ? { isDefault: set.isDefault } : {}) },
      });
    });
    const group = (await listRoles(db)).find((r) => r.id === id);
    if (!group) throw new HttpError(404, 'Group not found.');
    return group;
  });

  /** Delete a group. Its members stay; they only leave the group. */
  app.delete('/api/roles/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    await db.transaction(async (tx) => {
      await lockIdentity(tx);
      const [group] = await tx.select().from(roles).where(eq(roles.id, id));
      if (!group) throw new HttpError(404, 'Group not found.');
      const using = await workflowsUsingGroup(tx, group.name);
      if (using.length) {
        throw new HttpError(409, 'The steps of these workflows name this group: ' + using.join(', ') + '. Change those steps first, then delete the group.');
      }
      const [asked] = await tx
        .select({ id: approvals.id })
        .from(approvals)
        .where(eq(approvals.approverRoleId, id))
        .limit(1);
      const [questioned] = await tx
        .select({ id: escalations.id })
        .from(escalations)
        .where(eq(escalations.assignedRoleId, id))
        .limit(1);
      if (asked || questioned) {
        throw new HttpError(409, 'Jobs have asked this group to approve or answer, and their records name it, so it cannot be deleted. Take everyone out of it and untick its permissions instead.');
      }
      const members = await tx.select({ userId: userRoles.userId }).from(userRoles).where(eq(userRoles.roleId, id));
      await tx.delete(userRoles).where(eq(userRoles.roleId, id));
      await tx.delete(roles).where(eq(roles.id, id));
      await audit(tx, { actor: auth.user, action: 'role.deleted', object: `role:${id}`, detail: { name: group.name, members: members.length } });
    });
    return { ok: true };
  });

  /**
   * Mail that reached the AI mailbox, newest first, and what handling it led
   * to. Envelope only: admins do not read contents. `show=quarantined` lists
   * only mail that was not accepted as an instruction.
   */
  app.get('/api/received-email', async (req): Promise<ReceivedEmailDto[]> => {
    await requireSystemAdmin(req);
    const query = z.object({ show: z.enum(['all', 'quarantined']).default('all') }).parse(req.query);
    const rows = await db
      .select({ message: messages, jobNumber: jobs.number })
      .from(messages)
      .leftJoin(jobs, eq(jobs.id, messages.jobId))
      .where(
        and(
          eq(messages.direction, 'inbound'),
          eq(messages.channel, 'email'),
          // Shared mailboxes have their own page.
          isNull(messages.mailboxId),
          query.show === 'quarantined' ? eq(messages.outcome, 'quarantined') : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(200);
    return rows.map(({ message, jobNumber }) => ({
      id: message.id,
      receivedAt: message.createdAt.toISOString(),
      from: message.from,
      subject: message.subject,
      outcome: message.outcome as ReceivedEmailOutcome | null,
      reason: message.outcomeReason ?? '',
      jobId: message.jobId,
      jobNumber: jobNumber ?? null,
    }));
  });

  /** Whether the AI mailbox is being read, and why not if a check failed. */
  app.get('/api/received-email/status', async (req): Promise<AiMailboxStatusDto> => {
    await requireSystemAdmin(req);
    return aiMailboxStatus();
  });

  app.get('/api/audit-log', async (req): Promise<AuditEntryDto[]> => {
    await requireSystemAdmin(req);
    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(100), before: z.string().regex(/^\d+$/).optional() })
      .parse(req.query);
    const rows = await db
      .select()
      .from(auditLog)
      .where(query.before ? lt(auditLog.id, BigInt(query.before)) : undefined)
      .orderBy(desc(auditLog.id))
      .limit(query.limit);
    // A rule's scope is stored as ids; show the workflow and step it names instead.
    const scopeOf = await ruleScopeLabeller();
    const readable = (detail: unknown): unknown => {
      if (!detail || typeof detail !== 'object' || !('scope' in detail)) return detail;
      const { scope, scopeRef, ...rest } = detail as { scope: string; scopeRef?: string | null };
      if (!['global', 'workflow', 'node', 'action'].includes(scope)) return detail;
      return { appliesTo: scopeOf(scope as 'global', scopeRef ?? null), ...rest };
    };
    return rows.map((r) => ({
      id: r.id.toString(),
      at: r.at.toISOString(),
      actor: r.actor,
      action: r.action,
      object: r.object,
      detail: readable(r.detail),
    }));
  });
}
