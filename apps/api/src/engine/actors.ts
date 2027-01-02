import { and, eq, gt, isNull, or } from 'drizzle-orm';
import { idListAllows, mergePermissions, roleLabel, type Actor } from '@nodstep/shared';
import { db } from '../db/client';
import { roles, userRoles, users, workflowVersions } from '../db/schema';
import { deliverNotice } from '../gateway/deliver';
import { isUsable, loadUserPermissions } from '../services/users';
import type { ApprovalStepInput } from './runners/approval';
import { StepError, type JobRow } from './types';

/** Someone to tell about a job. However they are reached, it is by who they are. */
export interface Person {
  id: string;
  email: string;
}

export interface ResolvedActor {
  userId: string | null;
  roleId: string | null;
  /** For display: a person's name or a group's name. */
  label: string;
  /** The people to tell. Empty when the one person named can no longer sign in. */
  people: Person[];
  /** Why someone else than the step names was asked, such as "Sam Taylor's manager, Jamie Lee, is disabled". */
  why?: string;
}

/**
 * Active and not past its expiry date. The worker disables expired accounts
 * within a minute; this covers that minute.
 */
const usable = () => and(eq(users.status, 'active'), or(isNull(users.expiresAt), gt(users.expiresAt, new Date())));

/** The people asked when a group is asked: its usable members, without the requester when they may not decide. */
async function resolveGroup(name: string, job: JobRow, withoutRequester: boolean): Promise<ResolvedActor & { others: number }> {
  const [role] = await db.select().from(roles).where(eq(roles.name, name));
  if (!role) throw new StepError(`The group "${roleLabel(name)}" does not exist.`);
  const members = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(userRoles.roleId, role.id), usable()));
  const asked = withoutRequester ? members.filter((m) => m.id !== job.requesterUserId) : members;
  return { userId: null, roleId: role.id, label: roleLabel(role.name), people: asked, others: asked.length };
}

/** Whether this user may approve steps of the job's workflow. */
async function mayApprove(userId: string, job: JobRow): Promise<boolean> {
  const [version] = await db.select({ workflowId: workflowVersions.workflowId }).from(workflowVersions).where(eq(workflowVersions.id, job.workflowVersionId));
  if (!version) return false;
  return idListAllows(mergePermissions(await loadUserPermissions(db, userId)).workflows.approve, version.workflowId);
}

/**
 * Turn "a group, a named user, the requester, or the requester's manager"
 * into concrete people. For an approval, `withoutRequester` leaves the
 * requester out of a group, and when nobody else is left, or the requester
 * has no manager who may approve this workflow, the step's "otherwise"
 * group is asked instead.
 */
export async function resolveActor(actor: Actor, job: JobRow, withoutRequester = false): Promise<ResolvedActor> {
  if ('direct_manager' in actor) {
    const [requester] = await db.select({ managerId: users.managerId }).from(users).where(eq(users.id, job.requesterUserId));
    const [manager] = requester?.managerId ? await db.select().from(users).where(eq(users.id, requester.managerId)) : [];
    const usable = manager && isUsable({ status: manager.status, expiresAt: manager.expiresAt?.toISOString() ?? null });
    if (manager && usable && (await mayApprove(manager.id, job))) {
      return { userId: manager.id, roleId: null, label: manager.name, people: [{ id: manager.id, email: manager.email }] };
    }
    // Say why the manager was passed over, so the job shows it.
    const [who] = await db.select({ name: users.name }).from(users).where(eq(users.id, job.requesterUserId));
    const theirs = (who?.name ?? 'The requester') + "'s manager";
    const why = !manager
      ? (who?.name ?? 'The requester') + ' has no manager'
      : !usable
        ? manager.status !== 'active'
          ? theirs + ', ' + manager.name + ', is disabled'
          : theirs + ', ' + manager.name + ', no longer has access'
        : theirs + ', ' + manager.name + ', may not approve this workflow';
    return { ...(await otherwise(actor.otherwise, job, withoutRequester)), why };
  }
  if ('role' in actor) {
    const group = await resolveGroup(actor.role, job, withoutRequester);
    if (group.others > 0 || !withoutRequester) return group;
    if (actor.otherwise) return otherwise(actor.otherwise, job, withoutRequester);
    throw new StepError(
      `Only the requester could decide this step, and they may not decide their own request. Add someone else to the group "${group.label}", or give the step an "otherwise" group.`,
    );
  }
  const [user] = await db
    .select()
    .from(users)
    .where('user' in actor ? eq(users.email, actor.user.toLowerCase()) : eq(users.id, job.requesterUserId));
  if (!user) throw new StepError(`The user "${'user' in actor ? actor.user : 'requester'}" does not exist.`);
  return { userId: user.id, roleId: null, label: user.name, people: isUsable({ status: user.status, expiresAt: user.expiresAt?.toISOString() ?? null }) ? [{ id: user.id, email: user.email }] : [] };
}

/** The "otherwise" group, which must hold someone other than the requester. */
async function otherwise(name: string, job: JobRow, withoutRequester: boolean): Promise<ResolvedActor> {
  const group = await resolveGroup(name, job, withoutRequester);
  if (group.others > 0 || !withoutRequester) return group;
  throw new StepError(`Nobody but the requester is in the group "${group.label}", which this step asks instead, and they may not decide their own request.`);
}

/**
 * What people are told when a job waits for them: what is asked, not how it
 * is worded. Each way of reaching them words it in its own form.
 */
export type Notice =
  | {
      kind: 'approval';
      /** The approval's id. A decision must answer this very notice. */
      item: string;
      /** What the approver sees and may change, as the step stored it. */
      input: ApprovalStepInput;
      /** Why it is sent again: a reminder, or handed over from someone who did not respond. */
      why?: 'reminder' | { passedFrom: string };
    }
  | {
      kind: 'question';
      /** The escalation's id. An answer must reply to this very notice. */
      item: string;
      /** The name of the AI step that asks. */
      step: string;
      question: string;
    };

/**
 * Tell people that a job is waiting for them: in Slack for those who have
 * linked it, otherwise by email. A failure to tell someone never fails the
 * step.
 */
export async function notify(job: JobRow, people: Person[], notice: Notice): Promise<void> {
  if (people.length === 0) return;
  await deliverNotice(job, people, notice).catch((err) => console.error('Could not send a notification', err));
}
