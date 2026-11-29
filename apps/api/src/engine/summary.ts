import { asc, eq } from 'drizzle-orm';
import { outcomeLabel, type WorkflowDefinition } from '@nodstep/shared';
import { db } from '../db/client';
import { jobs, stepRuns, users, workflowVersions, workflows } from '../db/schema';
import { deliverSummary } from '../gateway/deliver';
import type { Person } from './actors';
import type { JobContext, JobRow } from './types';

/**
 * How a job ended, for its requester: what is said, not how it is worded.
 * Each way of reaching the requester words it in its own form.
 */
export interface JobSummary {
  job: JobRow;
  status: 'completed' | 'cancelled' | 'failed';
  requester: Person;
  workflowName: string;
  /** The start of what was asked, to tell this job from the requester's others. Empty when nothing was written. */
  request: string;
  /** One entry per step that ran, in order: its last attempt. */
  steps: { name: string; result: string }[];
}

const ENDED = ['completed', 'cancelled', 'failed'];

/**
 * The summary of a job that has ended. Null when there is nothing to say:
 * the job has not ended, the requester can no longer be told, or the
 * workflow itself already told them the outcome.
 */
export async function summarise(jobId: string): Promise<JobSummary | null> {
  const [row] = await db
    .select({ job: jobs, version: workflowVersions, workflow: workflows, requester: users })
    .from(jobs)
    .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .innerJoin(users, eq(users.id, jobs.requesterUserId))
    .where(eq(jobs.id, jobId));
  if (!row || !ENDED.includes(row.job.status) || row.requester.status !== 'active') return null;
  const { job, version, workflow, requester } = row;
  const def = version.definition as WorkflowDefinition;
  const steps = await db.select().from(stepRuns).where(eq(stepRuns.jobId, jobId)).orderBy(asc(stepRuns.startedAt), asc(stepRuns.attempt));

  // One line per node: its last attempt.
  const last = [...new Map(steps.map((s) => [s.nodeId, s])).values()];
  // A workflow that already emailed the requester the outcome needs no second message saying the same.
  const told = last.some((step) => {
    const node = def.nodes.find((n) => n.id === step.nodeId);
    const to = (step.input as { to?: unknown } | null)?.to;
    const addresses = (Array.isArray(to) ? to : [to]).map((a) => String(a ?? '').trim().toLowerCase());
    return node?.type === 'action' && step.status === 'completed' && addresses.includes(requester.email.toLowerCase());
  });
  if (job.status === 'completed' && told) return null;

  const trigger = (job.context as JobContext).trigger as { subject?: string; text?: string } | null;
  return {
    job,
    status: job.status as JobSummary['status'],
    requester: { id: requester.id, email: requester.email },
    workflowName: workflow.name,
    request: (trigger?.subject || trigger?.text || '').slice(0, 120),
    steps: last.map((step) => {
      const node = def.nodes.find((n) => n.id === step.nodeId);
      const decidedBy = (step.output as { decidedBy?: { name?: string } } | null)?.decidedBy?.name;
      const result =
        step.status === 'failed'
          ? 'Failed: ' + (step.error ?? '')
          : node?.type === 'approval' && decidedBy
            ? (step.outcome ? outcomeLabel(step.outcome) : 'Answered') + ' by ' + decidedBy
            : step.outcome
              ? outcomeLabel(step.outcome)
              : 'Done';
      return { name: node?.name ?? step.nodeId, result };
    }),
  };
}

/**
 * Tell the requester how their job ended: what was done at each step and the
 * outcome, in Slack or by email. A failure to tell them is logged, not thrown.
 */
export async function sendCompletionSummary(jobId: string): Promise<void> {
  try {
    const summary = await summarise(jobId);
    if (summary) await deliverSummary(summary);
  } catch (err) {
    console.error('Could not send the completion summary for job ' + jobId, err);
  }
}
