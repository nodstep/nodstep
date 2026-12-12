import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, exists, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  idListAllows,
  progress,
  roleLabel,
  WorkflowInvalidError,
  workflowJsonSchema,
  type EvidenceDto,
  BLOCKED_BY_RULE,
  RequestFilesSchema,
  type InboxItemDto,
  type JobDto,
  type JobFileDto,
  type JobSummaryDto,
  type StepDto,
  type WorkflowDefinition,
  type WorkflowDto,
  type WorkflowSummaryDto,
  type AskResultDto,
} from '@nodstep/shared';
import { audit } from '../audit';
import { requireUser, type AuthContext } from '../auth/session';
import { db } from '../db/client';
import { approvals, connectors, escalations, jobFiles as jobFilesTable, jobs, messageAttachments, messages, requestFiles, roles, stepRuns, users, workflowVersions, workflows } from '../db/schema';
import type { ApprovalStepInput } from '../engine/runners/approval';
import type { JobContext, JobRow } from '../engine/types';
import { HttpError } from '../errors';
import { itemLinkValid } from '../gateway/outbound';
import { requireAiModel, sharedModel } from '../model';
import { askFromWeb, ownWords } from '../services/requests';
import { decodeFiles, WITH_FILES } from '../services/request-files';
import { requireWorkflowAdmin } from '../services/workflow-access';
import {
  answerEscalation,
  cancelJob,
  decideApproval,
  isActor,
  JOB_IN_PROGRESS,
  mayDecide,
  openItems,
  retryJob,
  startJob,
} from '../services/jobs';
import { saveWorkflow, workflowAccess, realJobCount } from '../services/workflows';
import { messageOfJob } from '../actions/attachments';
import { BUILTIN_ACTION_GUIDE } from '../actions/builtin';
import { channelName } from '../channels/registry';

/** Where an approval was decided, in words. */
const decidedVia = (channel: string): string => (channel === 'ui' ? 'web UI' : channel === 'email' ? 'email' : channelName(channel));

const IdParam = z.object({ id: z.string().uuid() });
/** GET /api/jobs: test runs only when asked for, and optionally only the jobs in one status. */
const JobsQuery = z.object({
  tests: z.string().optional(),
  status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled']).optional(),
});

const StartBody = z.object({
  workflowId: z.string().uuid(),
  subject: z.string().max(300).optional(),
  text: z.string().trim().min(1).max(50_000),
  data: z.unknown().optional(),
  files: RequestFilesSchema,
});
const DecideBody = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('approved'), edits: z.record(z.string(), z.unknown()).optional(), comment: z.string().max(2000).optional() }),
  z.object({ decision: z.literal('rejected'), comment: z.string().max(2000).optional() }),
  z.object({ decision: z.literal('input_provided'), value: z.record(z.string(), z.unknown()) }),
]);
const AnswerBody = z.object({ answer: z.string().trim().min(1).max(5000) });

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** Jobs joined with what is needed to describe them. */
function jobQuery() {
  return db
    .select({ job: jobs, version: workflowVersions, workflow: workflows, requester: users })
    .from(jobs)
    .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .innerJoin(users, eq(users.id, jobs.requesterUserId));
}
type JobRecord = Awaited<ReturnType<typeof jobQuery>>[number];

/**
 * A step's input or output with its fields in the order given (the database
 * keeps its own order), so "item, supplier, amount" reads as written. Fields
 * not in the order come last.
 */
function inDefinedOrder(value: unknown, order: string[] | undefined): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(order) || order.length === 0) return value;
  const fields = value as Record<string, unknown>;
  return Object.fromEntries([
    ...order.filter((k) => k in fields).map((k) => [k, fields[k]] as const),
    ...Object.entries(fields).filter(([k]) => !order.includes(k)),
  ]);
}

/**
 * A job's files, without their contents: those that came with the request,
 * in the web UI or by email, and those the job attached to emails it sent.
 */
async function jobFiles(jobId: string): Promise<JobFileDto[]> {
  const uploaded = await db
    .select({ id: requestFiles.id, filename: requestFiles.filename, contentType: requestFiles.contentType, size: requestFiles.size, createdAt: requestFiles.createdAt })
    .from(requestFiles)
    .where(eq(requestFiles.jobId, jobId))
    .orderBy(asc(requestFiles.createdAt));
  const mailed = await db
    .select({
      id: messageAttachments.id,
      filename: messageAttachments.filename,
      contentType: messageAttachments.contentType,
      size: messageAttachments.size,
      createdAt: messageAttachments.createdAt,
      direction: messages.direction,
      subject: messages.subject,
    })
    .from(messageAttachments)
    .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
    .where(messageOfJob(jobId))
    .orderBy(asc(messageAttachments.createdAt));
  const fromSystems = await db
    .select({
      id: jobFilesTable.id,
      filename: jobFilesTable.filename,
      contentType: jobFilesTable.contentType,
      size: jobFilesTable.size,
      createdAt: jobFilesTable.createdAt,
      origin: jobFilesTable.origin,
      source: jobFilesTable.source,
      mayLeave: connectors.filesMayLeave,
      removedAt: jobFilesTable.contentRemovedAt,
    })
    .from(jobFilesTable)
    .leftJoin(connectors, eq(connectors.id, jobFilesTable.connectorId))
    .where(eq(jobFilesTable.jobId, jobId))
    .orderBy(asc(jobFilesTable.createdAt));
  return [
    ...uploaded.map((f) => ({ ...f, from: 'request' as const, createdAt: f.createdAt.toISOString() })),
    ...fromSystems.map(({ removedAt, source, origin, ...f }) => ({
      ...f,
      // A file the job made holds its own data: it has no system, and goes where the job's messages go.
      ...(source === 'made' ? { from: 'made' as const, mayLeave: true } : { from: 'system' as const, origin, mayLeave: f.mayLeave === true }),
      ...(removedAt ? { removed: true } : {}),
      createdAt: f.createdAt.toISOString(),
    })),
    ...mailed.map(({ direction, subject, ...f }) => ({
      ...f,
      from: direction === 'inbound' ? ('request' as const) : ('sent' as const),
      ...(direction === 'outbound' ? { subject } : {}),
      createdAt: f.createdAt.toISOString(),
    })),
  ];
}

/** The steps a job is at, by name. More than one when parallel branches are in progress. */
function currentSteps(job: JobRow, def: WorkflowDefinition): string | null {
  const name = (id: string | null) => def.nodes.find((n) => n.id === id)?.name;
  if (job.status === 'failed') return name(job.currentNodeId) ?? null;
  const names = progress(def, (job.context as JobContext).nodes ?? {}).active.map(name);
  return names.length ? names.join(', ') : null;
}

const blocked = (error: string | null): boolean => Boolean(error?.startsWith(BLOCKED_BY_RULE));
/** A step a rule stopped fails again until the rule changes, so only those who may change rules, system admins, try it again. */
const mayRetry = (auth: AuthContext, error: string | null): boolean => !blocked(error) || auth.permissions.system.admin;

const DECIDED: Record<string, string> = { approved: 'Approved', edited: 'Approved with changes', rejected: 'Rejected' };

const names = (list: string[]): string => (list.length > 1 ? list.slice(0, -1).join(', ') + ' and ' + list.at(-1) : (list[0] ?? ''));

/**
 * How a job ended, from its decisions: who rejected it, or who approved it,
 * all of them when several approved side by side. What the requester most wants to know.
 */
function outcomeOf(job: JobRow, def: WorkflowDefinition): string | null {
  if (job.status !== 'completed' && job.status !== 'cancelled') return null;
  const nodes = (job.context as JobContext).nodes ?? {};
  const decisions = def.nodes.flatMap((node) => {
    if (node.type !== 'approval') return [];
    const output = nodes[node.id]?.output as { decision?: string; decidedBy?: { name?: string } } | undefined;
    return output?.decision && DECIDED[output.decision] ? [{ decision: output.decision, by: output.decidedBy?.name ?? '' }] : [];
  });
  const rejected = decisions.filter((d) => d.decision === 'rejected');
  if (rejected.length) return 'Rejected' + (job.dryRun ? ' (test run)' : ' by ' + names([...new Set(rejected.map((d) => d.by))]));
  if (job.status === 'cancelled') return null;
  if (decisions.length) {
    // In a test run approvals pass by themselves: nobody decided.
    if (job.dryRun) return 'Approved (test run)';
    const last = decisions.at(-1)!;
    const by = [...new Set(decisions.map((d) => d.by).filter(Boolean))];
    return DECIDED[last.decision] + (by.length ? ' by ' + names(by) : '');
  }
  // No one decided: where it ended, such as "Tell the requester: approved within the limit".
  const last = [...def.nodes].reverse().find((n) => n.type === 'action' && nodes[n.id]);
  return last ? 'Ended at: ' + last.name : null;
}

function summarise({ job, version, workflow, requester }: JobRecord): JobSummaryDto {
  const def = version.definition as WorkflowDefinition;
  const trigger = (job.context as JobContext).trigger as { subject?: string; text?: string } | null;
  const finished = ['completed', 'cancelled'].includes(job.status);
  return {
    id: job.id,
    number: job.number,
    workflowName: workflow.name,
    status: job.status,
    requester: { name: requester.name, email: requester.email },
    request: (trigger?.subject || trigger?.text || '').slice(0, 160),
    currentStep: finished ? null : currentSteps(job, def),
    outcome: outcomeOf(job, def),
    createdAt: job.createdAt.toISOString(),
    finishedAt: iso(job.finishedAt),
    dryRun: job.dryRun,
  };
}

/**
 * The jobs a person without "view all jobs" sees: their own, and those where
 * they are, or were, asked to approve or answer, or decided.
 */
function visibleJobs(auth: AuthContext) {
  const me = auth.user.id;
  const groups = auth.user.roles.map((r) => r.id);
  const inMyGroups = (column: typeof approvals.approverRoleId | typeof escalations.assignedRoleId) =>
    groups.length ? inArray(column, groups) : sql`false`;
  return or(
    eq(jobs.requesterUserId, me),
    exists(
      db
        .select({ one: sql`1` })
        .from(approvals)
        .where(and(eq(approvals.jobId, jobs.id), or(eq(approvals.approverUserId, me), eq(approvals.decidedBy, me), inMyGroups(approvals.approverRoleId)))),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(escalations)
        .where(and(eq(escalations.jobId, jobs.id), or(eq(escalations.assignedTo, me), eq(escalations.decidedBy, me), inMyGroups(escalations.assignedRoleId)))),
    ),
  );
}

/** A job is visible to its requester, to people who may view all jobs, and to anyone asked to act on it. */
export async function mayView(auth: AuthContext, job: JobRow): Promise<boolean> {
  if (job.requesterUserId === auth.user.id || auth.permissions.jobs.view === 'all') return true;
  const roleIds = auth.user.roles.map((r) => r.id);
  const asked = await db.select().from(approvals).where(eq(approvals.jobId, job.id));
  const questions = await db.select().from(escalations).where(eq(escalations.jobId, job.id));
  return (
    asked.some((a) => a.approverUserId === auth.user.id || a.decidedBy === auth.user.id || (a.approverRoleId && roleIds.includes(a.approverRoleId))) ||
    questions.some((e) => e.assignedTo === auth.user.id || e.decidedBy === auth.user.id || (e.assignedRoleId && roleIds.includes(e.assignedRoleId)))
  );
}

async function loadVisibleJob(auth: AuthContext, id: string): Promise<JobRecord> {
  const [record] = await jobQuery().where(eq(jobs.id, id));
  if (!record) throw new HttpError(404, 'Job not found.');
  if (!(await mayView(auth, record.job))) {
    await audit(db, { actor: auth.user, action: 'permission.denied', object: `job:${id}`, detail: { required: 'jobs.view' } });
    throw new HttpError(404, 'Job not found.');
  }
  return record;
}

/** Workflows, jobs, the job timeline and the inbox. */
export async function workRoutes(app: FastifyInstance): Promise<void> {
  /* ---------- Workflows ---------- */

  const listWorkflows = async (auth: AuthContext, id?: string) => {
    const rows = await db
      .select({ workflow: workflows, version: workflowVersions })
      .from(workflows)
      .leftJoin(workflowVersions, eq(workflowVersions.id, workflows.currentVersionId))
      .where(and(eq(workflows.kind, 'template'), id ? eq(workflows.id, id) : undefined))
      .orderBy(asc(workflows.name));
    const drafts = await db.select().from(workflowVersions).where(eq(workflowVersions.status, 'draft'));
    return rows
      .map(({ workflow, version }) => ({
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        version: version?.version ?? null,
        canStart: version?.status === 'active' && idListAllows(auth.permissions.workflows.start, workflow.id),
        draftVersionId: drafts.filter((d) => d.workflowId === workflow.id).sort((a, b) => b.version - a.version)[0]?.id ?? null,
        // Never put into use yet: no version, or only a draft.
        proposed: !version || version.status === 'draft',
        retired: version?.status === 'retired',
        active: version?.status === 'active',
        triggerExamples: workflow.triggerExamples,
        definition: (version?.definition as WorkflowDefinition | undefined) ?? null,
      }))
      // A system admin works on every workflow; everyone else sees the ones they may start.
      .filter((w) => w.canStart || auth.permissions.system.admin);
  };

  app.get('/api/workflows', async (req): Promise<WorkflowSummaryDto[]> => {
    const all = await listWorkflows(requireUser(req));
    return all.map(({ triggerExamples: _t, definition: _d, ...summary }) => summary);
  });

  app.get('/api/workflows/:id', async (req): Promise<WorkflowDto> => {
    const auth = requireUser(req);
    const [workflow] = await listWorkflows(auth, IdParam.parse(req.params).id);
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
    return {
      ...workflow,
      ...(await workflowAccess(workflow.id, workflow.definition)),
      jobs: await realJobCount(workflow.id),
      // Said on the page before the button is pressed, rather than refused after.
      mayApproveDraft: auth.permissions.system.admin,
    };
  });

  /** The published JSON Schema of a workflow file. */
  app.get('/api/workflow-schema', async () => workflowJsonSchema());

  /** Load a workflow from a JSON file. Creates the workflow, or a new version of it. */
  app.post('/api/workflows', async (req, reply) => {
    const auth = requireUser(req);
    // A file is put into use at once, which only a system admin may do.
    await requireWorkflowAdmin(auth, null, req.url);
    try {
      const saved = await saveWorkflow(req.body, auth.user, undefined, { activate: true });
      reply.code(201);
      return saved;
    } catch (err) {
      if (err instanceof WorkflowInvalidError) return reply.code(400).send({ error: err.message, issues: err.issues });
      throw err;
    }
  });

  /* ---------- Jobs ---------- */

  /**
   * "Ask the AI" in the web UI: a request in plain words, handled as an email
   * to the AI would be. The AI starts the workflow that fits, asks a question,
   * or says that no workflow fits.
   */
  app.post('/api/requests', WITH_FILES, async (req): Promise<AskResultDto> => {
    const auth = requireUser(req);
    const body = z
      .object({ subject: z.string().trim().max(300).default(''), text: z.string().trim().min(3, 'Say what you need.').max(50_000), files: RequestFilesSchema })
      .parse(req.body);
    requireAiModel();
    return askFromWeb(sharedModel(), auth, { subject: body.subject, text: body.text, files: decodeFiles(body.files) });
  });

  app.post('/api/jobs', WITH_FILES, async (req, reply): Promise<JobSummaryDto> => {
    const auth = requireUser(req);
    const { workflowId, files, ...trigger } = StartBody.parse(req.body);
    // "data" is what an event from another system fills in, and a workflow may rely on it as
    // that system's word. A person starting a job gives their request in words; only a system
    // admin, who can publish the workflow anyway, may give data, to try a workflow out.
    if (trigger.data !== undefined && trigger.data !== null && !auth.permissions.system.admin) {
      throw new HttpError(403, 'Only a system admin can start a job with data. Describe the request in words instead.');
    }
    const job = await startJob(auth, workflowId, { ...trigger, ...ownWords(trigger.text), files: decodeFiles(files) });
    const [record] = await jobQuery().where(eq(jobs.id, job.id));
    reply.code(201);
    return summarise(record!);
  });

  app.get('/api/jobs', async (req): Promise<JobSummaryDto[]> => {
    const auth = requireUser(req);
    // Test runs are listed only when asked for.
    const query = JobsQuery.parse(req.query);
    const tests = query.tests === '1';
    const records = await jobQuery()
      .where(
        and(
          eq(jobs.dryRun, tests),
          query.status ? eq(jobs.status, query.status) : undefined,
          auth.permissions.jobs.view === 'all' ? undefined : visibleJobs(auth),
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(200);
    return records.map(summarise);
  });

  app.get('/api/jobs/:id', async (req): Promise<JobDto> => {
    const auth = requireUser(req);
    const record = await loadVisibleJob(auth, IdParam.parse(req.params).id);
    const { job, version } = record;
    const def = version.definition as WorkflowDefinition;

    const steps = await db.select().from(stepRuns).where(eq(stepRuns.jobId, job.id)).orderBy(asc(stepRuns.startedAt), asc(stepRuns.attempt));
    const stepApprovals = await db.select().from(approvals).where(eq(approvals.jobId, job.id));
    const stepEscalations = await db.select().from(escalations).where(eq(escalations.jobId, job.id));
    const people = await db.select({ id: users.id, name: users.name }).from(users);
    const roleRows = await db.select({ id: roles.id, name: roles.name }).from(roles);
    const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? null;

    const timeline: StepDto[] = steps.map((s) => {
      const node = def.nodes.find((n) => n.id === s.nodeId);
      const approval = stepApprovals.find((a) => a.stepRunId === s.id);
      const escalation = stepEscalations.find((e) => e.stepRunId === s.id);
      const trace = s.trace as { evidence?: EvidenceDto[] } | null;
      return {
        id: s.id,
        nodeId: s.nodeId,
        nodeName: node?.name ?? s.nodeId,
        nodeType: node?.type ?? 'action',
        attempt: s.attempt,
        status: s.status,
        outcome: s.outcome,
        input: inDefinedOrder(s.input, node?.type === 'action' ? BUILTIN_ACTION_GUIDE[node.action]?.params.map((p) => p.name) : undefined),
        // The definition is stored the same way, so its "required" list (an array keeps its order) gives the order the fields were written in.
        output: inDefinedOrder(
          s.output,
          node?.type === 'ai'
            ? ((node.outputSchema as { required?: unknown } | undefined)?.required as string[] | undefined)
            : // An action's chosen fields first; a note on what really happened after them.
              node?.type === 'action'
              ? (node.outputFields ?? ['sent'])
              : undefined,
        ),
        error: s.error,
        evidence: trace?.evidence ?? [],
        rules: s.rulesApplied ?? [],
        trace: s.trace,
        tokens: s.tokens,
        cost: s.cost,
        startedAt: s.startedAt.toISOString(),
        finishedAt: iso(s.finishedAt),
        approval: approval
          ? {
              approver: (s.input as ApprovalStepInput | null)?.approverLabel ?? '',
              approverWhy: (s.input as ApprovalStepInput | null)?.approverWhy ?? null,
              decision: approval.decision,
              decidedBy: nameOf(approval.decidedBy),
              decidedAt: iso(approval.decidedAt),
              via: approval.channel ? decidedVia(approval.channel) : null,
              comment: approval.comment,
            }
          : null,
        escalation: escalation
          ? {
              question: escalation.question,
              assignedTo: nameOf(escalation.assignedTo) ?? roleLabel(roleRows.find((r) => r.id === escalation.assignedRoleId)?.name ?? ''),
              answer: (escalation.decision as { answer?: string } | null)?.answer ?? null,
              decidedBy: nameOf(escalation.decidedBy),
              decidedAt: iso(escalation.decidedAt),
            }
          : null,
      };
    });

    const mine = job.requesterUserId === auth.user.id || auth.permissions.jobs.view === 'all';
    return {
      ...summarise(record),
      error: job.error,
      trigger: (job.context as JobContext).trigger,
      steps: timeline,
      stepNames: Object.fromEntries(def.nodes.map((n) => [n.id, n.name])),
      files: await jobFiles(job.id),
      canCancel: mine && !['completed', 'cancelled'].includes(job.status),
      canRetry: mine && job.status === 'failed' && job.currentNodeId !== null && mayRetry(auth, job.error),
    };
  });

  /**
   * Download one of a job's files, for anyone who may see the job. Always as
   * a download, never shown in the page, so a file cannot run as part of
   * Nodstep.
   */
  app.get('/api/jobs/:id/files/:fileId', async (req, reply) => {
    const auth = requireUser(req);
    const { id, fileId } = z.object({ id: z.string().uuid(), fileId: z.string().uuid() }).parse(req.params);
    await loadVisibleJob(auth, id);
    const [uploaded] = await db.select().from(requestFiles).where(and(eq(requestFiles.id, fileId), eq(requestFiles.jobId, id)));
    const [fromSystem] = uploaded ? [] : await db.select().from(jobFilesTable).where(and(eq(jobFilesTable.id, fileId), eq(jobFilesTable.jobId, id)));
    const [mailed] = uploaded || fromSystem
      ? []
      : await db
          .select({ file: messageAttachments })
          .from(messageAttachments)
          .innerJoin(messages, eq(messages.id, messageAttachments.messageId))
          .where(and(eq(messageAttachments.id, fileId), messageOfJob(id)));
    const file = uploaded ?? fromSystem ?? mailed?.file;
    if (!file) throw new HttpError(404, 'This job has no such file.');
    if (fromSystem?.contentRemovedAt) throw new HttpError(410, 'The contents of this file were removed after the number of days set under Settings.');
    return reply
      .header('Content-Type', file.contentType || 'application/octet-stream')
      .header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', 'sandbox')
      .send(Buffer.from(file.content));
  });

  app.post('/api/jobs/:id/cancel', async (req) => {
    await cancelJob(requireUser(req), IdParam.parse(req.params).id);
    return { ok: true };
  });

  app.post('/api/jobs/:id/retry', async (req) => {
    await retryJob(requireUser(req), IdParam.parse(req.params).id);
    return { ok: true };
  });

  /* ---------- Inbox ---------- */

  /** Everything waiting for the signed-in user: approvals, requests for input, AI questions and jobs that stopped. */
  app.get('/api/inbox', async (req): Promise<InboxItemDto[]> => {
    const auth = requireUser(req);
    // Jobs that stopped on a failed step, which this person may retry or cancel (as on the job page). Test runs are left out.
    const failedRecords = await jobQuery().where(
      and(
        eq(jobs.status, 'failed'),
        eq(jobs.dryRun, false),
        sql`${jobs.currentNodeId} is not null`,
        auth.permissions.jobs.view === 'all' ? undefined : eq(jobs.requesterUserId, auth.user.id),
      ),
    );
    const failed: InboxItemDto[] = failedRecords.map((record) => {
      const stepName = (record.version.definition as WorkflowDefinition).nodes.find((n) => n.id === record.job.currentNodeId)?.name ?? '';
      return {
        kind: 'failed',
        id: 'failed:' + record.job.id,
        jobId: record.job.id,
        jobNumber: record.job.number,
        workflowName: record.workflow.name,
        requester: { name: record.requester.name, email: record.requester.email },
        stepName,
        createdAt: (record.job.finishedAt ?? record.job.createdAt).toISOString(),
        title: blocked(record.job.error) ? 'Stopped by a rule' : 'Stopped at "' + stepName + '"',
        error: record.job.error,
        blockedByRule: blocked(record.job.error),
        mayRetry: mayRetry(auth, record.job.error),
      };
    });
    const { pendingApprovals, openEscalations } = await openItems();
    const jobIds = [...new Set([...pendingApprovals.map((p) => p.approval.jobId), ...openEscalations.map((e) => e.escalation.jobId)])];
    if (jobIds.length === 0) return failed.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // A job with a branch still at work is "running" while another of its steps waits for a person.
    const records = await jobQuery().where(and(inArray(jobs.id, jobIds), inArray(jobs.status, JOB_IN_PROGRESS)));
    const byJob = new Map(records.map((r) => [r.job.id, r]));
    // The files sent with each request and those other systems returned, so a person can check what an email would carry while deciding.
    const filesByJob = new Map(await Promise.all(records.map(async (r) => [r.job.id, (await jobFiles(r.job.id)).filter((f) => f.from !== 'sent')] as const)));

    const items: InboxItemDto[] = [...failed];
    const common = (record: JobRecord, nodeId: string, createdAt: Date) => ({
      jobId: record.job.id,
      jobNumber: record.job.number,
      workflowName: record.workflow.name,
      requester: { name: record.requester.name, email: record.requester.email },
      stepName: (record.version.definition as WorkflowDefinition).nodes.find((n) => n.id === nodeId)?.name ?? nodeId,
      createdAt: createdAt.toISOString(),
      files: filesByJob.get(record.job.id) ?? [],
    });
    for (const { approval, step } of pendingApprovals) {
      const record = byJob.get(approval.jobId);
      const input = step.input as ApprovalStepInput | null;
      if (!record || !input || !mayDecide(auth, approval, input, record.workflow.id, record.job.requesterUserId)) continue;
      items.push({
        kind: 'approval',
        id: approval.id,
        ...common(record, step.nodeId, approval.createdAt),
        title: input.title,
        mode: input.mode,
        show: input.show,
        ...(input.next?.length ? { next: input.next } : {}),
        ...(input.actsAsYou?.length ? { actsAsYou: input.actsAsYou } : {}),
        editable: input.editable,
        inputSchema: input.inputSchema,
      });
    }
    for (const { escalation, step } of openEscalations) {
      const record = byJob.get(escalation.jobId);
      if (!record || !isActor(auth, { userId: escalation.assignedTo, roleId: escalation.assignedRoleId })) continue;
      items.push({
        kind: 'escalation',
        id: escalation.id,
        ...common(record, step.nodeId, escalation.createdAt),
        title: escalation.question,
        missing: escalation.missing,
      });
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  });

  /** Check a signed link from an approval email. */
  app.get('/api/inbox/link', async (req) => {
    requireUser(req);
    const query = z.object({ item: z.string().uuid(), sig: z.string().min(1).max(100) }).parse(req.query);
    return { valid: await itemLinkValid(query.item, query.sig) };
  });

  app.post('/api/approvals/:id/decide', async (req) => {
    await decideApproval(requireUser(req), IdParam.parse(req.params).id, DecideBody.parse(req.body));
    return { ok: true };
  });

  app.post('/api/escalations/:id/answer', async (req) => {
    await answerEscalation(requireUser(req), IdParam.parse(req.params).id, AnswerBody.parse(req.body).answer);
    return { ok: true };
  });
}
