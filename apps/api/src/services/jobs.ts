/**
 * What people do to jobs: start, decide, answer, cancel, retry. Each function
 * only records the action and marks the job ready; the engine, in the worker,
 * does the running.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Ajv } from 'ajv';
import { BLOCKED_BY_RULE, fieldName, idListAllows, WorkflowDefinitionSchema, type Actor as WorkflowActor } from '@nodstep/shared';
import { audit } from '../audit';
import type { AuthContext } from '../auth/session';
import { db, type Tx } from '../db/client';
import { approvals, escalations, jobs, messages, proposedActions, stepRuns, workflowVersions, workflows } from '../db/schema';
import type { ApprovalStepInput } from '../engine/runners/approval';
import type { JobContext, JobRow } from '../engine/types';
import { HttpError } from '../errors';
import { fileList, storeFiles, type UploadedFile } from './request-files';
import { NOT_A_WORKFLOW_ADMIN } from './workflow-access';

const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: false });

async function lockJob(tx: Tx, id: string): Promise<JobRow> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
  if (!job) throw new HttpError(404, 'Job not found.');
  return job;
}

/** A job that has not finished or failed: its steps can still be decided, answered or woken. */
export const JOB_IN_PROGRESS: JobRow['status'][] = ['pending', 'running', 'waiting'];
const inProgress = (job: JobRow) => JOB_IN_PROGRESS.includes(job.status);

async function workflowIdOf(tx: Tx, job: JobRow): Promise<string> {
  const [version] = await tx.select().from(workflowVersions).where(eq(workflowVersions.id, job.workflowVersionId));
  return version!.workflowId;
}

export interface TriggerInput {
  /** How the request arrived. */
  /** Or the id of the chat channel it was asked in, such as "slack". */
  source?: 'api' | 'email' | 'schedule' | 'event' | 'mailbox' | (string & {});
  subject?: string;
  /** The requester's own words. */
  text: string;
  data?: unknown;
  /** Quoted or forwarded content, from an email or pasted below a request in the web UI. Data, never instructions. */
  quoted?: string;
  attachments?: { filename: string; contentType: string; size: number }[];
  /** Email or chat: the id of the stored message that made the request. The job owns it from the start. */
  messageId?: string;
  /** Web only: files attached to the request, stored with the job when it starts. */
  files?: UploadedFile[];
}

/**
 * Store the files that came with a web request as the job's own, and list
 * them for the job's context as an email's attachments are. Undefined when
 * the request came with no web files.
 */
async function attachWebFiles(tx: Tx, auth: AuthContext, trigger: TriggerInput, jobId: string) {
  if (!trigger.files?.length) return undefined;
  await storeFiles(tx, auth.user.id, trigger.files, jobId);
  return fileList(trigger.files);
}

/** Start a job on the active version of a workflow. It runs with the requester's permissions. */
export async function startJob(auth: AuthContext, workflowId: string, trigger: TriggerInput): Promise<JobRow> {
  if (!idListAllows(auth.permissions.workflows.start, workflowId)) {
    await audit(db, { actor: auth.user, action: 'permission.denied', detail: { required: 'workflows.start', workflowId } });
    throw new HttpError(403, 'None of your groups may start this workflow.');
  }
  return db.transaction(async (tx) => {
    const [workflow] = await tx.select().from(workflows).where(eq(workflows.id, workflowId));
    const [version] = workflow?.currentVersionId
      ? await tx.select().from(workflowVersions).where(eq(workflowVersions.id, workflow.currentVersionId))
      : [];
    if (!workflow || !version || version.status !== 'active') throw new HttpError(404, 'This workflow has no active version.');
    const def = WorkflowDefinitionSchema.parse(version.definition);
    const [job] = await tx
      .insert(jobs)
      .values({ workflowVersionId: version.id, requesterUserId: auth.user.id, currentNodeId: def.start })
      .returning();
    const attached = await attachWebFiles(tx, auth, trigger, job!.id);
    const context: JobContext = {
      trigger: {
        source: trigger.source ?? 'api',
        subject: trigger.subject ?? '',
        text: trigger.text,
        data: trigger.data ?? null,
        quoted: trigger.quoted ?? '',
        attachments: attached ?? trigger.attachments ?? [],
        messageId: trigger.messageId ?? null,
      },
      requester: { id: auth.user.id, name: auth.user.name, email: auth.user.email },
      job: { id: job!.id, number: job!.number },
      nodes: {},
    };
    const [saved] = await tx.update(jobs).set({ context }).where(eq(jobs.id, job!.id)).returning();
    // The message that started the job is its own from the moment the job exists: a step may read
    // its attachments as soon as the worker picks the job up, before whoever started it has answered.
    // A message another job already owns stays that job's.
    if (trigger.messageId) await tx.update(messages).set({ jobId: job!.id }).where(and(eq(messages.id, trigger.messageId), isNull(messages.jobId)));
    await audit(tx, { actor: auth.user, action: 'job.started', object: `job:${job!.id}`, detail: { number: job!.number, workflow: workflow.name } });
    return saved!;
  });
}

/**
 * Start a test run of one version of a workflow, draft or not. The job is
 * marked as a dry run: write actions are stubbed, approvals pass by
 * themselves and no email leaves the system.
 */
export async function startTestRun(auth: AuthContext, workflowId: string, versionId: string, trigger: TriggerInput): Promise<JobRow> {
  if (!auth.permissions.system.admin) throw new HttpError(403, NOT_A_WORKFLOW_ADMIN);
  return db.transaction(async (tx) => {
    const [version] = await tx.select().from(workflowVersions).where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)));
    if (!version) throw new HttpError(404, 'Version not found.');
    const def = WorkflowDefinitionSchema.parse(version.definition);
    const [job] = await tx
      .insert(jobs)
      .values({ workflowVersionId: version.id, requesterUserId: auth.user.id, currentNodeId: def.start, dryRun: true })
      .returning();
    const attached = await attachWebFiles(tx, auth, trigger, job!.id);
    const context: JobContext = {
      trigger: { source: 'api', subject: trigger.subject ?? '', text: trigger.text, data: trigger.data ?? null, quoted: trigger.quoted ?? '', attachments: attached ?? [], messageId: null },
      requester: { id: auth.user.id, name: auth.user.name, email: auth.user.email },
      job: { id: job!.id, number: job!.number },
      nodes: {},
    };
    const [saved] = await tx.update(jobs).set({ context }).where(eq(jobs.id, job!.id)).returning();
    await audit(tx, { actor: auth.user, action: 'job.test_run_started', object: 'job:' + job!.id, detail: { number: job!.number, version: version.version } });
    return saved!;
  });
}

/** Whether this user is the person an approval or escalation is waiting for. */
export function isActor(auth: AuthContext, actor: { userId: string | null; roleId: string | null }): boolean {
  if (actor.userId) return actor.userId === auth.user.id;
  return actor.roleId !== null && auth.user.roles.some((r) => r.id === actor.roleId);
}

/**
 * May this user decide this approval? They must be among the people asked.
 * Requester approvals need no permission; all others need "may approve" for
 * the workflow, and the requester may not decide their own request unless
 * the step allows it.
 */
export function mayDecide(
  auth: AuthContext,
  approval: { approverUserId: string | null; approverRoleId: string | null },
  step: { approver: WorkflowActor; requesterMayDecide?: boolean },
  workflowId: string,
  requesterUserId: string,
): boolean {
  if (!isActor(auth, { userId: approval.approverUserId, roleId: approval.approverRoleId })) return false;
  if ('requester' in step.approver) return true;
  if (auth.user.id === requesterUserId && !step.requesterMayDecide) return false;
  return idListAllows(auth.permissions.workflows.approve, workflowId);
}

/**
 * A reply that gave some of the information asked for, but not all. The
 * answers that were right are kept on the step, so the next reply need give
 * only what is still missing.
 */
export class IncompleteAnswers extends HttpError {
  constructor(
    /** The fields kept from this reply, in words. */
    public readonly kept: string[],
    /** The fields still missing or not in the right form, in words. */
    public readonly missing: string[],
  ) {
    super(
      400,
      (kept.length ? 'Thank you. Your answers for ' + listedWords(kept) + ' have been kept. ' : '') +
        (missing.length ? 'Still missing or not in the right form: ' + missing.join(', ') + '.' : 'Some answers are missing or not in the right form.') +
        (kept.length ? ' Send just these.' : ' Check them and send again.'),
    );
    this.name = 'IncompleteAnswers';
  }
}

/** Items in words: "A, B and C". */
export const listedWords = (items: string[]) => (items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1));

/**
 * The answers in a reply that are right on their own: fields the step asks
 * for, given a value of the right form. Wrong or empty ones are left out.
 */
function rightAnswers(schema: Record<string, unknown> | null, value: Record<string, unknown>): Record<string, unknown> {
  const properties = ((schema ?? {}) as { properties?: Record<string, object> }).properties ?? {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, answer]) => key in properties && answer !== null && answer !== undefined && answer !== '' && ajv.validate(properties[key]!, answer),
    ),
  );
}

export type Decision =
  | { decision: 'approved'; edits?: Record<string, unknown>; comment?: string }
  | { decision: 'rejected'; comment?: string }
  | { decision: 'input_provided'; value: Record<string, unknown> };

/** Record a person's decision on an approval and let the job continue. */
export async function decideApproval(
  auth: AuthContext,
  approvalId: string,
  body: Decision,
  /** Or the id of the chat channel it was decided in. */
  channel: 'ui' | 'email' | (string & {}) = 'ui',
): Promise<void> {
  // Raised after the transaction, so the answers kept from an incomplete reply are saved.
  const incomplete = await db.transaction(async (tx): Promise<IncompleteAnswers | null> => {
    const [found] = await tx.select().from(approvals).where(eq(approvals.id, approvalId));
    if (!found) throw new HttpError(404, 'Approval not found.');
    const job = await lockJob(tx, found.jobId);
    const [approval] = await tx.select().from(approvals).where(eq(approvals.id, approvalId));
    const [step] = await tx.select().from(stepRuns).where(eq(stepRuns.id, found.stepRunId));
    // The job itself may be running: another branch can be at work while this step waits.
    if (!approval || !step || approval.decision !== null || step.status !== 'waiting' || !inProgress(job)) {
      throw new HttpError(409, 'This is no longer waiting for a decision.');
    }
    const input = step.input as ApprovalStepInput;
    if (!mayDecide(auth, approval, input, await workflowIdOf(tx, job), job.requesterUserId)) {
      await audit(tx, { actor: auth.user, action: 'permission.denied', object: `job:${job.id}`, detail: { required: 'approve', approvalId } });
      throw new HttpError(403, 'This approval is not yours to decide.');
    }
    if (channel !== 'ui' && input.uiOnly) throw new HttpError(400, 'This approval must be decided in the web UI.');

    let value: unknown = input.editable;
    let recorded: 'approved' | 'rejected' | 'edited' | 'input_provided';
    if (input.mode === 'provide_input') {
      if (body.decision !== 'input_provided') throw new HttpError(400, 'This step asks for information, not a decision.');
      // Answers already known from earlier steps count, so a reply need only give what was missing.
      const answers =
        body.value && typeof body.value === 'object' && !Array.isArray(body.value) && input.editable ? { ...input.editable, ...(body.value as object) } : body.value;
      const validate = ajv.compile(input.inputSchema ?? {});
      if (!validate(answers)) {
        // Name the fields in words: "Amount", not "data/amount must be number".
        const properties = ((input.inputSchema ?? {}) as { properties?: Record<string, { title?: string }> }).properties ?? {};
        const words = (k: string) => properties[k]?.title ?? fieldName(k);
        const keys = (validate.errors ?? []).map((e) => (e.params as { missingProperty?: string }).missingProperty ?? e.instancePath.split('/')[1] ?? '');
        const wrong = new Set(keys.filter(Boolean));
        // Keep what this reply got right, so the next one need give only the rest.
        const right =
          body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? rightAnswers(input.inputSchema, body.value as Record<string, unknown>) : {};
        const kept = Object.keys(right).filter((k) => !wrong.has(k));
        if (kept.length) {
          const editable = { ...(input.editable ?? {}), ...Object.fromEntries(kept.map((k) => [k, right[k]])) };
          await tx.update(stepRuns).set({ input: { ...input, editable } }).where(eq(stepRuns.id, step.id));
          await audit(tx, {
            actor: auth.user,
            action: 'approval.answers_kept',
            object: `job:${job.id}`,
            detail: { number: job.number, step: await stepNameOf(tx, job, step.nodeId), fields: kept, channel },
          });
        }
        return new IncompleteAnswers(kept.map(words), [...new Set([...wrong].map(words))]);
      }
      value = answers;
      recorded = 'input_provided';
    } else {
      if (body.decision === 'input_provided') throw new HttpError(400, 'This step asks for a decision.');
      const edits = body.decision === 'approved' ? body.edits : undefined;
      if (edits && Object.keys(edits).length) {
        const unknown = Object.keys(edits).filter((k) => !input.editable || !(k in input.editable));
        if (unknown.length) throw new HttpError(400, `These fields cannot be changed here: ${unknown.map(fieldName).join(', ')}.`);
        value = { ...input.editable, ...edits };
        recorded = 'edited';
      } else {
        recorded = body.decision;
      }
    }
    const comment = 'comment' in body ? (body.comment ?? null) : null;
    const now = new Date();

    await tx
      .update(approvals)
      .set({ decision: recorded, edits: 'edits' in body ? (body.edits ?? null) : null, comment, decidedBy: auth.user.id, decidedAt: now, channel })
      .where(eq(approvals.id, approvalId));
    await tx
      .update(stepRuns)
      .set({
        status: 'completed',
        wakeAt: null,
        finishedAt: now,
        outcome: input.mode === 'approve' ? (body.decision === 'rejected' ? 'rejected' : 'approved') : null,
        output: { decision: recorded, value, comment, decidedBy: { name: auth.user.name, email: auth.user.email } },
      })
      .where(eq(stepRuns.id, step.id));
    await tx.update(jobs).set({ status: 'running', wakeAt: null }).where(eq(jobs.id, job.id));
    await audit(tx, {
      actor: auth.user,
      action: 'approval.decided',
      object: `job:${job.id}`,
      detail: { number: job.number, step: await stepNameOf(tx, job, step.nodeId), decision: recorded, channel },
    });
    return null;
  });
  if (incomplete) throw incomplete;
}

/** Record a person's answer to an AI escalation. The AI step then runs again with it. */
export async function answerEscalation(auth: AuthContext, escalationId: string, answer: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [found] = await tx.select().from(escalations).where(eq(escalations.id, escalationId));
    if (!found) throw new HttpError(404, 'Question not found.');
    const job = await lockJob(tx, found.jobId);
    const [escalation] = await tx.select().from(escalations).where(eq(escalations.id, escalationId));
    if (!escalation || escalation.decidedAt !== null || !inProgress(job)) {
      throw new HttpError(409, 'This question has already been answered.');
    }
    if (!isActor(auth, { userId: escalation.assignedTo, roleId: escalation.assignedRoleId })) {
      await audit(tx, { actor: auth.user, action: 'permission.denied', object: `job:${job.id}`, detail: { required: 'answer', escalationId } });
      throw new HttpError(403, 'This question is not yours to answer.');
    }
    await tx
      .update(escalations)
      .set({ decision: { answer }, decidedBy: auth.user.id, decidedAt: new Date() })
      .where(eq(escalations.id, escalationId));
    await tx.update(jobs).set({ status: 'running', wakeAt: null }).where(eq(jobs.id, job.id));
    await audit(tx, { actor: auth.user, action: 'escalation.answered', object: `job:${job.id}`, detail: { number: job.number, answer } });
  });
}

/** May cancel or retry: the requester, or anyone who may view all jobs. */
function mayManage(auth: AuthContext, job: JobRow): boolean {
  return job.requesterUserId === auth.user.id || auth.permissions.jobs.view === 'all';
}

export async function cancelJob(auth: AuthContext, jobId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const job = await lockJob(tx, jobId);
    if (!mayManage(auth, job)) throw new HttpError(403, 'You cannot cancel this job.');
    if (['completed', 'cancelled'].includes(job.status)) throw new HttpError(409, 'This job has already finished.');
    await tx
      .update(jobs)
      .set({ status: 'cancelled', error: `Cancelled by ${auth.user.name}.`, wakeAt: null, finishedAt: new Date() })
      .where(eq(jobs.id, jobId));
    await audit(tx, { actor: auth.user, action: 'job.cancelled', object: `job:${jobId}`, detail: { number: job.number } });
  });
}

/** A step's name as people see it, for the audit log; its id when the workflow no longer has it. */
async function stepNameOf(tx: Tx, job: { workflowVersionId: string }, nodeId: string): Promise<string> {
  const [version] = await tx.select({ definition: workflowVersions.definition }).from(workflowVersions).where(eq(workflowVersions.id, job.workflowVersionId));
  return (version?.definition as { nodes?: { id: string; name: string }[] } | undefined)?.nodes?.find((n) => n.id === nodeId)?.name ?? nodeId;
}

/** Run the failed step of a failed job again. */
export async function retryJob(auth: AuthContext, jobId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const job = await lockJob(tx, jobId);
    if (!mayManage(auth, job)) throw new HttpError(403, 'You cannot retry this job.');
    if (job.status !== 'failed' || !job.currentNodeId) throw new HttpError(409, 'Only a failed job can be retried.');
    // Trying a step a rule stopped only helps once the rule changes, which takes a system admin.
    if (job.error?.startsWith(BLOCKED_BY_RULE) && !auth.permissions.system.admin) {
      throw new HttpError(403, 'A company rule stopped this step. A system admin can try it again after changing the rule.');
    }
    // A person has chosen to run an interrupted action again.
    await tx
      .update(proposedActions)
      .set({ status: 'failed', error: 'Interrupted; retried by a person.' })
      .where(and(eq(proposedActions.jobId, jobId), eq(proposedActions.status, 'executing')));
    await tx.update(jobs).set({ status: 'running', error: null, wakeAt: null, finishedAt: null }).where(eq(jobs.id, jobId));
    await audit(tx, { actor: auth.user, action: 'job.retried', object: `job:${jobId}`, detail: { number: job.number, step: await stepNameOf(tx, job, job.currentNodeId) } });
  });
}

/**
 * Deliver an event to a job that is waiting for it at a wait node, for
 * example a reply to the job's email thread. True when a job was waiting.
 */
export async function deliverEvent(jobId: string, event: string, payload: unknown = null): Promise<boolean> {
  return db.transaction(async (tx) => {
    const job = await lockJob(tx, jobId);
    if (!inProgress(job)) return false;
    const waiting = await tx.select().from(stepRuns).where(and(eq(stepRuns.jobId, jobId), eq(stepRuns.status, 'waiting')));
    // Every branch that is waiting for this event receives it.
    const steps = waiting.filter((step) => (step.input as { event?: string } | null)?.event === event);
    if (steps.length === 0) return false;
    await tx
      .update(stepRuns)
      .set({ status: 'completed', outcome: 'event', output: { event, payload }, wakeAt: null, finishedAt: new Date() })
      .where(inArray(stepRuns.id, steps.map((s) => s.id)));
    await tx.update(jobs).set({ status: 'running', wakeAt: null }).where(eq(jobs.id, jobId));
    return true;
  });
}

/** Pending approvals and unanswered escalations on a set of jobs. */
export async function openItems(jobIds?: string[]) {
  const pendingApprovals = await db
    .select({ approval: approvals, step: stepRuns })
    .from(approvals)
    .innerJoin(stepRuns, eq(stepRuns.id, approvals.stepRunId))
    .where(and(isNull(approvals.decision), eq(stepRuns.status, 'waiting'), jobIds ? inArray(approvals.jobId, jobIds) : undefined));
  const openEscalations = await db
    .select({ escalation: escalations, step: stepRuns })
    .from(escalations)
    .innerJoin(stepRuns, eq(stepRuns.id, escalations.stepRunId))
    .where(and(isNull(escalations.decidedAt), jobIds ? inArray(escalations.jobId, jobIds) : undefined));
  return { pendingApprovals, openEscalations };
}
