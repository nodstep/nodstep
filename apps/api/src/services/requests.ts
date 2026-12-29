/**
 * A new request to the AI, however it arrived. Every way in (an email to the
 * AI mailbox, "Ask the AI" in the web UI) is handled by `handleRequest`: the
 * allocator picks the workflow that fits, asks a question, or says no
 * workflow fits. Each way in only says who asked
 * and with what, and gives the answer in its own form: an email, or the page.
 */
import { and, eq } from 'drizzle-orm';
import { idListAllows, type AskResultDto } from '@nodstep/shared';
import { audit } from '../audit';
import type { JobRow } from '../engine/types';
import type { AuthContext } from '../auth/session';
import { config } from '../config';
import { db } from '../db/client';
import { triggers, workflowVersions, workflows } from '../db/schema';
import { allocate, type Allocation } from '../gateway/allocator';
import { splitAuthorText } from '../gateway/parse';
import { ModelError, type ModelAdapter } from '../model';
import { startJob, type TriggerInput } from './jobs';
import { HttpError } from '../errors';
import { fileList, type UploadedFile } from './request-files';

type TriggerRow = typeof triggers.$inferSelect;
type WorkflowRow = typeof workflows.$inferSelect;

/** Active workflows this person may start, for the allocator to choose from. */
export async function startableWorkflows(auth: AuthContext) {
  const rows = await db
    .select({ workflow: workflows })
    .from(workflows)
    .innerJoin(workflowVersions, eq(workflowVersions.id, workflows.currentVersionId))
    .where(and(eq(workflows.kind, 'template'), eq(workflowVersions.status, 'active')));
  return rows.map((r) => r.workflow).filter((workflow) => idListAllows(auth.permissions.workflows.start, workflow.id));
}

/**
 * A request typed in the web UI, split as an email to the AI is: the person's
 * own words, and anything forwarded or quoted below them. When nothing comes
 * before the forward, all of it stays the request.
 */
export function ownWords(body: string): { text: string; quoted: string } {
  const { authorText, quotedData } = splitAuthorText(body);
  return authorText && quotedData ? { text: authorText, quoted: quotedData } : { text: body, quoted: '' };
}

/** What became of a request. The way it arrived turns this into its own answer. */
export type RequestOutcome =
  | { outcome: 'job_started'; job: JobRow; workflow: WorkflowRow; allocation: Allocation }
  /** The AI asked instead of guessing. The trigger waits as "clarifying". */
  | { outcome: 'question'; question: string }
  | { outcome: 'no_workflow'; allocation: Allocation }
  | { outcome: 'not_a_job' }
  /** The AI could not read the request. `error` is what went wrong, as thrown. */
  | { outcome: 'failed'; reason: string; error: unknown };

/**
 * Handle one new request from a person already known to be who they say.
 * The trigger records what was decided. Nothing here answers the requester:
 * whoever calls does, from the outcome.
 */
export async function handleRequest(
  model: ModelAdapter,
  auth: AuthContext,
  trigger: TriggerRow,
  request: TriggerInput,
): Promise<RequestOutcome> {
  const finish = (status: TriggerRow['status'], extra: Partial<TriggerRow> = {}) => db.update(triggers).set({ status, ...extra }).where(eq(triggers.id, trigger.id));
  const available = await startableWorkflows(auth);

  let allocation: Allocation;
  try {
    allocation = await allocate(model, {
      subject: request.subject ?? '',
      text: request.text,
      quoted: request.quoted ?? '',
      attachments: request.attachments ?? fileList(request.files ?? []),
      workflows: available.map((w) => ({ id: w.id, name: w.name, description: w.description, triggerExamples: w.triggerExamples })),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await finish('failed', { reason });
    return { outcome: 'failed', reason, error };
  }
  const chosen = available.find((w) => w.id === allocation.workflowId);

  if (allocation.decision === 'start_workflow' && chosen && allocation.confidence >= config.ALLOCATOR_CONFIDENCE) {
    const job = await startJob(auth, chosen.id, request);
    await finish('allocated', { allocatorDecision: allocation, jobId: job.id });
    return { outcome: 'job_started', job, workflow: chosen, allocation };
  }

  // Below the confidence threshold the AI asks instead of guessing.
  if (allocation.decision === 'start_workflow' || allocation.decision === 'ask_clarification') {
    const question =
      allocation.decision === 'ask_clarification' && allocation.question
        ? allocation.question
        : chosen
        ? 'Did you want to start the ' + chosen.name + ' workflow? Please say a little more about what you need.'
        : 'Please say a little more about what you need, so the AI can choose the right workflow.';
    await finish('clarifying', { allocatorDecision: { ...allocation, question } });
    return { outcome: 'question', question };
  }

  if (allocation.decision === 'no_workflow') {
    // No workflow fits: nothing starts. A business manager can add one.
    await finish('no_workflow', { allocatorDecision: allocation });
    return { outcome: 'no_workflow', allocation };
  }

  // Not a job: nothing to do.
  await finish('not_a_job', { allocatorDecision: allocation });
  return { outcome: 'not_a_job' };
}

/** "Ask the AI" in the web UI. The answer is given on the page instead of by email. */
export async function askFromWeb(model: ModelAdapter, auth: AuthContext, request: { subject: string; text: string; files?: UploadedFile[] }): Promise<AskResultDto> {
  const files = request.files ?? [];
  // A forwarded or quoted email pasted below the request is data, as it is in an email to the AI.
  const { text, quoted } = ownWords(request.text);
  const [trigger] = (await db.insert(triggers).values({ senderUserId: auth.user.id }).returning()) as [TriggerRow];
  await audit(db, { actor: auth.user, action: 'request.asked', object: 'trigger:' + trigger.id, detail: { ...(request.subject ? { subject: request.subject } : {}), request: request.text.length > 120 ? request.text.slice(0, 119) + '…' : request.text, ...(files.length ? { files: files.map((f) => f.filename) } : {}) } });

  const result = await handleRequest(model, auth, trigger, { source: 'api', subject: request.subject, text, quoted, files });

  switch (result.outcome) {
    case 'job_started':
      return { outcome: 'job_started', jobId: result.job.id, jobNumber: result.job.number, workflowName: result.workflow.name, interpretation: result.allocation.interpretation };
    case 'question':
      return { outcome: 'question', question: result.question };
    case 'no_workflow':
      return { outcome: 'no_workflow', interpretation: result.allocation.interpretation, limited: auth.permissions.workflows.start !== '*' };
    case 'not_a_job':
      return { outcome: 'not_a_job' };
    case 'failed':
      if (!(result.error instanceof ModelError)) throw result.error;
      console.error('The AI could not read a request from the web UI', result.error);
      // The reason may name the AI server's address, and only a system admin can do something about it.
      throw new HttpError(
        422,
        'The AI could not read your request, so nothing was started. Please try again, in other words if it keeps happening.' +
          (auth.permissions.system.admin ? ' The reason: ' + result.reason : ''),
      );
  }
}
