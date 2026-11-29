/**
 * Scheduled, system-event and shared-mailbox triggers. Each one starts a
 * fixed workflow, as the person who set it up. The engine and the gate treat the resulting job
 * like any other: every write still passes an approval.
 */
import { and, asc, eq, isNotNull, lte } from 'drizzle-orm';
import { CronExpressionParser } from 'cron-parser';
import jsonLogic from 'json-logic-js';
import { CreateTriggerSchema, UpdateTriggerSchema, type TriggerDto } from '@nodstep/shared';
import { audit } from '../audit';
import { authForUser, type AuthContext } from '../auth/session';
import { hashToken, newToken } from '../auth/tokens';
import { config } from '../config';
import { db } from '../db/client';
import { jobs, sharedMailboxes, triggerDeliveries, triggerSources, users, workflows } from '../db/schema';
import type { JobRow } from '../engine/types';
import { HttpError } from '../errors';
import { requireWorkflowWork } from './workflow-access';
import { appUrl } from '../gateway/outbound';
import { startJob, type TriggerInput } from './jobs';

type SourceRow = typeof triggerSources.$inferSelect;

/** Lets a trigger's condition compare text whatever the capitals: the trigger form relies on it. */
jsonLogic.add_operation('lower', (value: unknown) => String(value ?? '').toLowerCase());

/** The next time a cron expression fires after `from`. Throws a clear error for a bad expression or zone. */
export function nextRun(cron: string, timezone: string, from = new Date()): Date {
  if (cron.trim().split(/\s+/).length !== 5) {
    throw new HttpError(400, 'A schedule has five fields: minute, hour, day of month, month, day of week. For example "0 9 * * 1-5".');
  }
  try {
    return CronExpressionParser.parse(cron, { tz: timezone, currentDate: from }).next().toDate();
  } catch (err) {
    throw new HttpError(400, 'This schedule cannot be read: ' + (err instanceof Error ? err.message : String(err)));
  }
}

/** The next few run times, for showing a schedule before saving it. */
export function previewRuns(cron: string, timezone: string, count = 3): string[] {
  const runs: string[] = [];
  let from = new Date();
  for (let i = 0; i < count; i++) {
    from = nextRun(cron, timezone, from);
    runs.push(from.toISOString());
  }
  return runs;
}

/** A trigger starts real jobs on its own, so setting one up is putting the workflow into use. */
const requireTriggerWork = (auth: AuthContext, workflowId: string) => requireWorkflowWork(auth, ['publish'], workflowId);

/**
 * A trigger's jobs run as its owner, with the owner's permissions. Others who
 * may publish the workflow can pause or delete it, but only the owner or a
 * system admin may change it, turn it on or run it.
 */
async function requireTriggerOwner(auth: AuthContext, source: { workflowId: string; ownerUserId: string }): Promise<void> {
  await requireTriggerWork(auth, source.workflowId);
  if (source.ownerUserId !== auth.user.id && !auth.permissions.system.admin) {
    throw new HttpError(403, 'This trigger runs as the person who set it up, so only they or a system admin can change it, turn it on or run it. You can pause or delete it.');
  }
}

export interface MailboxUse {
  triggerId: string;
  workflowId: string;
  workflowName: string;
}

/**
 * For each shared mailbox, the active triggers reading it. Every email starts
 * a job for each of them, so a mailbox used more than once starts several jobs.
 */
export async function mailboxUse(): Promise<Map<string, MailboxUse[]>> {
  const rows = await db
    .select({ mailboxId: triggerSources.mailboxId, triggerId: triggerSources.id, workflowId: workflows.id, workflowName: workflows.name })
    .from(triggerSources)
    .innerJoin(workflows, eq(workflows.id, triggerSources.workflowId))
    .where(and(eq(triggerSources.kind, 'mailbox'), eq(triggerSources.status, 'active'), isNotNull(triggerSources.mailboxId)))
    .orderBy(asc(triggerSources.createdAt));
  const use = new Map<string, MailboxUse[]>();
  for (const { mailboxId, ...row } of rows) use.set(mailboxId!, [...(use.get(mailboxId!) ?? []), row]);
  return use;
}

export async function listTriggers(workflowId?: string): Promise<TriggerDto[]> {
  const use = await mailboxUse();
  const rows = await db
    .select({ source: triggerSources, owner: users, mailbox: sharedMailboxes })
    .from(triggerSources)
    .innerJoin(users, eq(users.id, triggerSources.ownerUserId))
    .leftJoin(sharedMailboxes, eq(sharedMailboxes.id, triggerSources.mailboxId))
    .where(workflowId ? eq(triggerSources.workflowId, workflowId) : undefined)
    .orderBy(asc(triggerSources.createdAt));
  return rows.map(({ source, owner, mailbox }) => ({
    id: source.id,
    kind: source.kind,
    name: source.name,
    workflowId: source.workflowId,
    owner: { name: owner.name, email: owner.email },
    status: source.status,
    subject: source.subject,
    text: source.requestText,
    cron: source.cron,
    timezone: source.timezone,
    nextRunAt: source.status === 'active' ? (source.nextRunAt?.toISOString() ?? null) : null,
    eventUrl: source.kind === 'event' ? appUrl('/api/events/' + source.id) : null,
    filter: source.filter,
    mailbox: mailbox
      ? {
          id: mailbox.id,
          name: mailbox.name,
          address: mailbox.address,
          alsoStarts: (use.get(mailbox.id) ?? [])
            .filter((u) => u.triggerId !== source.id)
            .map(({ workflowId, workflowName }) => ({ workflowId, workflowName })),
        }
      : null,
    lastFiredAt: source.lastFiredAt?.toISOString() ?? null,
    lastError: source.lastError,
  }));
}

/**
 * Set up a trigger. Its jobs run as the person creating it. For an event
 * trigger, returns the token the sending system must present; it is shown
 * once and stored only as a hash.
 */
export async function createTrigger(auth: AuthContext, workflowId: string, input: unknown): Promise<{ id: string; token: string | null }> {
  await requireTriggerWork(auth, workflowId);
  const body = CreateTriggerSchema.parse(input);
  const [workflow] = await db.select().from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.kind, 'template')));
  if (!workflow) throw new HttpError(404, 'Workflow not found.');

  if (body.kind === 'mailbox') {
    const [mailbox] = await db.select().from(sharedMailboxes).where(and(eq(sharedMailboxes.id, body.mailboxId), eq(sharedMailboxes.status, 'active')));
    if (!mailbox) throw new HttpError(404, 'Shared mailbox not found. A system admin connects shared mailboxes.');
  }

  const token = body.kind === 'event' ? newToken() : null;
  const timezone = body.kind === 'schedule' ? (body.timezone ?? config.TIMEZONE) : null;
  const [created] = await db
    .insert(triggerSources)
    .values({
      kind: body.kind,
      name: body.name,
      workflowId,
      ownerUserId: auth.user.id,
      subject: body.subject,
      requestText: body.text,
      cron: body.kind === 'schedule' ? body.cron : null,
      timezone,
      nextRunAt: body.kind === 'schedule' ? nextRun(body.cron, timezone!) : null,
      tokenHash: token ? hashToken(token) : null,
      filter: body.kind !== 'schedule' ? (body.filter ?? null) : null,
      mailboxId: body.kind === 'mailbox' ? body.mailboxId : null,
    })
    .returning();
  await audit(db, {
    actor: auth.user,
    action: 'trigger.created',
    object: 'trigger:' + created!.id,
    detail: { name: body.name, kind: body.kind, workflow: workflow.name, ...(body.kind === 'schedule' ? { cron: body.cron, timezone } : {}) },
  });
  return { id: created!.id, token };
}

export async function updateTrigger(auth: AuthContext, id: string, input: unknown): Promise<void> {
  const body = UpdateTriggerSchema.parse(input);
  const [source] = await db.select().from(triggerSources).where(eq(triggerSources.id, id));
  if (!source) throw new HttpError(404, 'Trigger not found.');
  const pauseOnly = Object.keys(body).length === 1 && body.status === 'paused';
  if (pauseOnly) await requireTriggerWork(auth, source.workflowId);
  else await requireTriggerOwner(auth, source);
  const cron = body.cron ?? source.cron;
  const timezone = body.timezone ?? source.timezone ?? config.TIMEZONE;
  const status = body.status ?? source.status;
  await db
    .update(triggerSources)
    .set({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.subject !== undefined ? { subject: body.subject } : {}),
      ...(body.text !== undefined ? { requestText: body.text } : {}),
      ...(body.filter !== undefined && source.kind !== 'schedule' ? { filter: body.filter } : {}),
      status,
      // Resuming or changing a schedule counts from now: runs missed while paused are not made up.
      ...(source.kind === 'schedule' ? { cron, timezone, nextRunAt: status === 'active' ? nextRun(cron!, timezone) : null } : {}),
      lastError: null,
    })
    .where(eq(triggerSources.id, id));
  await audit(db, { actor: auth.user, action: 'trigger.updated', object: 'trigger:' + id, detail: { name: source.name, changes: body } });
}

export async function deleteTrigger(auth: AuthContext, id: string): Promise<void> {
  const [found] = await db.select().from(triggerSources).where(eq(triggerSources.id, id));
  if (found) await requireTriggerWork(auth, found.workflowId);
  const [removed] = await db.delete(triggerSources).where(eq(triggerSources.id, id)).returning();
  if (!removed) throw new HttpError(404, 'Trigger not found.');
  await audit(db, { actor: auth.user, action: 'trigger.deleted', object: 'trigger:' + id, detail: { name: removed.name, kind: removed.kind } });
}

/**
 * Start the trigger's workflow as its owner. The owner must still be an
 * active user who may start the workflow; if not, nothing runs and the
 * reason is recorded on the trigger.
 */
export async function fireTrigger(source: SourceRow, data: unknown, extra: Partial<TriggerInput> = {}): Promise<JobRow> {
  try {
    const auth = await authForUser(source.ownerUserId);
    if (!auth) throw new HttpError(403, 'The person this trigger runs as is no longer an active user, so nothing was started. Delete this trigger and add it again, so it runs as you.');
    const job = await startJob(auth, source.workflowId, {
      source: source.kind,
      subject: source.subject || source.name,
      text: source.requestText,
      data,
      // Workflows read forwarded content as data: an event's details reach them there too, not only as {{trigger.data}}.
      ...(source.kind === 'event' && data !== null && data !== undefined && !extra.quoted ? { quoted: 'Details the event carried:\n' + JSON.stringify(data, null, 2) } : {}),
      ...extra,
    });
    await db.update(triggerSources).set({ lastFiredAt: new Date(), lastError: null }).where(eq(triggerSources.id, source.id));
    await audit(db, { actor: null, action: 'trigger.fired', object: 'job:' + job.id, detail: { trigger: source.name, kind: source.kind, number: job.number, as: auth.user.email } });
    return job;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db.update(triggerSources).set({ lastError: message }).where(eq(triggerSources.id, source.id));
    await audit(db, { actor: null, action: 'trigger.failed', object: 'trigger:' + source.id, detail: { trigger: source.name, error: message } });
    throw err;
  }
}

/** Run a trigger now, for trying it out. */
export async function fireNow(auth: AuthContext, id: string): Promise<JobRow> {
  const [source] = await db.select().from(triggerSources).where(eq(triggerSources.id, id));
  if (!source) throw new HttpError(404, 'Trigger not found.');
  await requireTriggerOwner(auth, source);
  if (source.kind === 'mailbox') throw new HttpError(400, 'A mailbox trigger runs when mail arrives. To try the workflow, use a test run.');
  return fireTrigger(source, { firedBy: auth.user.email, manual: true });
}

/**
 * Called by the worker: start a job for every schedule that is due. Each
 * schedule is claimed and moved to its next time in one transaction, so two
 * workers never fire it twice. A schedule that was due while the service was
 * down fires once, not once per missed time.
 */
export async function runDueSchedules(now = new Date()): Promise<number> {
  const due = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(triggerSources)
      .where(and(eq(triggerSources.kind, 'schedule'), eq(triggerSources.status, 'active'), isNotNull(triggerSources.nextRunAt), lte(triggerSources.nextRunAt, now)))
      .for('update', { skipLocked: true });
    for (const source of rows) {
      await tx
        .update(triggerSources)
        .set({ nextRunAt: nextRun(source.cron!, source.timezone ?? config.TIMEZONE, now) })
        .where(eq(triggerSources.id, source.id));
    }
    return rows;
  });
  let started = 0;
  for (const source of due) {
    try {
      await fireTrigger(source, { scheduledFor: source.nextRunAt?.toISOString() ?? null });
      started++;
    } catch (err) {
      console.error('Schedule "' + source.name + '" could not start its job: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  return started;
}

export type EventResult = { started: true; job: JobRow; duplicate: boolean } | { started: false; reason: string };

/**
 * An event from one of the company's systems. The token proves where it came
 * from. The payload becomes data for the workflow; nothing in it is treated
 * as an instruction. The same event delivered twice starts one job.
 */
export async function receiveEvent(id: string, token: string | undefined, payload: unknown, idempotencyKey?: string): Promise<EventResult> {
  const [source] = await db.select().from(triggerSources).where(and(eq(triggerSources.id, id), eq(triggerSources.kind, 'event')));
  // One answer for "no such trigger" and "wrong token", so the address reveals nothing.
  if (!source || !token || !source.tokenHash || hashToken(token) !== source.tokenHash) throw new HttpError(401, 'Not authorised.');
  if (source.status !== 'active') return { started: false, reason: 'This trigger is paused.' };
  if (source.filter !== null && source.filter !== undefined && !jsonLogic.apply(source.filter as jsonLogic.RulesLogic, { event: payload })) {
    return { started: false, reason: 'The event did not match the trigger\'s condition.' };
  }

  if (idempotencyKey) {
    const [claimed] = await db
      .insert(triggerDeliveries)
      .values({ sourceId: source.id, key: idempotencyKey })
      .onConflictDoNothing()
      .returning();
    if (!claimed) {
      const [earlier] = await db
        .select()
        .from(triggerDeliveries)
        .where(and(eq(triggerDeliveries.sourceId, source.id), eq(triggerDeliveries.key, idempotencyKey)));
      const [job] = earlier?.jobId ? await db.select().from(jobs).where(eq(jobs.id, earlier.jobId)) : [];
      if (job) return { started: true, job, duplicate: true };
      return { started: false, reason: 'This event was already received.' };
    }
    try {
      const job = await fireTrigger(source, payload);
      await db.update(triggerDeliveries).set({ jobId: job.id }).where(eq(triggerDeliveries.id, claimed.id));
      return { started: true, job, duplicate: false };
    } catch (err) {
      // Let the sender try again.
      await db.delete(triggerDeliveries).where(eq(triggerDeliveries.id, claimed.id));
      throw err;
    }
  }
  return { started: true, job: await fireTrigger(source, payload), duplicate: false };
}
