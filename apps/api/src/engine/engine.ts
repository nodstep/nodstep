/**
 * The workflow engine.
 *
 * Runs a job node by node from its workflow definition. The engine, never the
 * model, decides the next step. State is saved after every step, so a job can
 * be picked up from the database alone at any point: after a restart, days
 * later, or by another worker.
 *
 * A job can be on several parallel branches at once. One worker still runs
 * its steps one at a time; "parallel" means a branch that waits for a person,
 * a timer or a retry does not hold up the others.
 */
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { nextEdges, progress, WorkflowDefinitionSchema, type WorkflowDefinition, type WorkflowNode } from '@nodstep/shared';
import { db, type Tx } from '../db/client';
import { escalations, jobs, stepRuns, workflowVersions } from '../db/schema';
import { proposeRules } from '../services/learning';
import { ruleScope } from '../services/rules';
import { sendCompletionSummary } from './summary';
import { notify, resolveActor } from './actors';
import { aiRunner } from './runners/ai';
import { approvalRunner } from './runners/approval';
import { conditionRunner } from './runners/condition';
import { actionRunner } from './runners/action';
import { waitRunner } from './runners/wait';
import type { EngineDeps, JobContext, JobRow, NodeRunner, StepResult, StepRow } from './types';

const RUNNERS = {
  ai: aiRunner,
  action: actionRunner,
  approval: approvalRunner,
  condition: conditionRunner,
  wait: waitRunner,
} as Record<WorkflowNode['type'], NodeRunner>;

/** A step that fails with a transient error is tried this many times in a row. */
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = [5_000, 30_000];
// Model calls must end sooner: see ANSWER_LIMIT_MS in model/compatible.ts.
const LEASE = sql`now() + interval '15 minutes'`;

/** A job the engine may still work on. */
const inProgress = (job: JobRow) => job.status === 'pending' || job.status === 'running' || job.status === 'waiting';

async function lockJob(tx: Tx, id: string): Promise<JobRow> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
  if (!job) throw new Error(`Job ${id} not found`);
  return job;
}

/** The one thing to do next on a job. */
type Work =
  /** Run the node: for the first time, again after a failure, or again with a person's answer. */
  | { kind: 'attempt'; node: WorkflowNode; previous: StepRow | null; answered: boolean }
  /** The node has finished: add its output to job context. */
  | { kind: 'advance'; node: WorkflowNode; step: StepRow }
  /** The process stopped in the middle of this step. */
  | { kind: 'interrupted'; node: WorkflowNode; step: StepRow }
  /** A waiting step's reminder or timeout is due. */
  | { kind: 'timer'; node: WorkflowNode; step: StepRow };

interface Plan {
  work: Work | null;
  /** How many nodes the job is at. */
  active: number;
  /** A step is waiting for a person or an event. */
  waiting: boolean;
  /** The earliest timer, reminder or retry among the steps. */
  wakeAt: Date | null;
}

export class Engine {
  private readonly definitions = new Map<string, { def: WorkflowDefinition; workflowId: string }>();

  constructor(private readonly deps: EngineDeps) {}

  /** Claim one job that needs attention and run it as far as it will go. False when there is none. */
  async runNext(): Promise<boolean> {
    const claimed = await db.execute<{ id: string }>(sql`
      update jobs set locked_until = ${LEASE}
      where id = (
        select id from jobs
        where (locked_until is null or locked_until < now())
          and ((status in ('pending', 'running') and (wake_at is null or wake_at <= now()))
            or (status = 'waiting' and wake_at <= now()))
        order by created_at
        limit 1
        for update skip locked
      )
      returning id`);
    const id = claimed.rows[0]?.id;
    if (!id) return false;
    try {
      await this.run(id);
    } catch (err) {
      // A bug in the engine must not spin: park the job as failed.
      console.error(`Job ${id} hit an engine error`, err);
      await db
        .update(jobs)
        .set({ status: 'failed', error: `Engine error: ${err instanceof Error ? err.message : String(err)}`, wakeAt: null })
        .where(eq(jobs.id, id));
    } finally {
      await db.update(jobs).set({ lockedUntil: null }).where(eq(jobs.id, id));
    }
    return true;
  }

  /** Run every job that needs attention. Used by tests and one-off scripts. */
  async runUntilIdle(): Promise<void> {
    while (await this.runNext());
  }

  private async definition(versionId: string): Promise<{ def: WorkflowDefinition; workflowId: string }> {
    let entry = this.definitions.get(versionId);
    if (!entry) {
      const [row] = await db.select().from(workflowVersions).where(eq(workflowVersions.id, versionId));
      if (!row) throw new Error('Workflow version ' + versionId + ' not found');
      // Versions are immutable, so a parsed definition can be kept.
      entry = { def: WorkflowDefinitionSchema.parse(row.definition), workflowId: row.workflowId };
      this.definitions.set(versionId, entry);
    }
    return entry;
  }

  /**
   * Decide what to do next from the database alone. A job can be at several
   * nodes at once (parallel branches). They are looked at in the order they
   * are written, and the first with something to do is chosen. A branch that
   * is waiting for a person, a timer or a retry never holds up another.
   */
  private async plan(q: Tx | typeof db, job: JobRow, def: WorkflowDefinition): Promise<Plan> {
    const { active } = progress(def, (job.context as JobContext).nodes ?? {});
    const runs = await q.select().from(stepRuns).where(eq(stepRuns.jobId, job.id)).orderBy(stepRuns.attempt);
    const latest = new Map(runs.map((run) => [run.nodeId, run]));
    const open = await q
      .select({ stepRunId: escalations.stepRunId })
      .from(escalations)
      .where(and(eq(escalations.jobId, job.id), isNull(escalations.decidedAt)));
    const asked = new Set(open.map((e) => e.stepRunId));

    const now = new Date();
    const plan: Plan = { work: null, active: active.length, waiting: false, wakeAt: null };
    const later = (at: Date | null) => {
      if (at && (!plan.wakeAt || at < plan.wakeAt)) plan.wakeAt = at;
    };
    const found = (work: Work): Plan => ({ ...plan, work });

    for (const id of active) {
      const node = def.nodes.find((n) => n.id === id)!;
      const step = latest.get(id);
      if (!step) return found({ kind: 'attempt', node, previous: null, answered: false });
      if (step.status === 'completed') return found({ kind: 'advance', node, step });
      if (step.status === 'running') return found({ kind: 'interrupted', node, step });
      if (step.status === 'failed') {
        // Waiting out a retry delay, unless it is already over.
        if (!step.wakeAt || step.wakeAt <= now) return found({ kind: 'attempt', node, previous: step, answered: false });
        later(step.wakeAt);
      } else if (step.status === 'waiting') {
        const timed = Boolean(RUNNERS[node.type].onTimer) && step.wakeAt !== null;
        if (timed && step.wakeAt! <= now) return found({ kind: 'timer', node, step });
        plan.waiting = true;
        if (timed) later(step.wakeAt);
      } else if (asked.has(step.id)) {
        // Escalated, and the question is still open.
        plan.waiting = true;
      } else {
        // Escalated, and a person has decided.
        return found({ kind: 'attempt', node, previous: step, answered: true });
      }
    }
    return plan;
  }

  private async run(jobId: string): Promise<void> {
    for (;;) {
      const [job] = await db.update(jobs).set({ lockedUntil: LEASE }).where(eq(jobs.id, jobId)).returning();
      if (!job || !inProgress(job)) return;
      const { def, workflowId } = await this.definition(job.workflowVersionId);
      if (job.status === 'pending') {
        await db.update(jobs).set({ status: 'running', startedAt: new Date() }).where(eq(jobs.id, job.id));
      }

      const { work } = await this.plan(db, job, def);
      if (!work) {
        // Nothing to do right now: record what the job is waiting for, or finish it.
        if (await this.settle(job, def)) return;
        continue;
      }
      if (work.kind === 'attempt') {
        // A person has decided: draft a rule from the decision, then run the step again with it.
        if (work.answered) await proposeRules(this.deps.model, job, workflowId, def, work.node, work.previous!);
        await this.attempt(job, workflowId, def, work.node, work.previous);
      } else if (work.kind === 'advance') {
        await this.advance(job, def, work.node, work.step);
      } else if (work.kind === 'interrupted') {
        await this.fail(job, work.step, { kind: 'failed', error: 'Interrupted before it finished.', retryable: true, retryDelayMs: 0 });
      } else {
        const { node, step } = work;
        const scope = await ruleScope(workflowId, node);
        const result = await this.guard(() => RUNNERS[node.type].onTimer!(this.input(job, workflowId, def, node, step, null, scope.values)));
        await this.apply(job, node, step, result);
      }
    }
  }

  /**
   * No step can run right now. Finish the job if it is at no node any more;
   * otherwise record whether it waits for a person and when to look again.
   * False when something changed in the meantime and there is work after all.
   */
  private async settle(job: JobRow, def: WorkflowDefinition): Promise<boolean> {
    const ended = await db.transaction(async (tx) => {
      const current = await lockJob(tx, job.id);
      if (!inProgress(current)) return false;
      // A person may have decided while the engine was looking.
      const plan = await this.plan(tx, current, def);
      if (plan.work) return null;
      if (plan.active === 0) {
        await tx
          .update(jobs)
          .set({ status: 'completed', error: null, currentNodeId: null, wakeAt: null, finishedAt: new Date() })
          .where(eq(jobs.id, job.id));
        return true;
      }
      // Only retries pending: still running. Otherwise waiting, with the earliest timer as the wake time.
      await tx
        .update(jobs)
        .set({ status: plan.waiting ? 'waiting' : 'running', wakeAt: plan.wakeAt })
        .where(eq(jobs.id, job.id));
      return false;
    });
    if (ended === null) return false;
    if (ended) await this.finished(job);
    return true;
  }

  /** After a job ends: the requester receives a summary. */
  private async finished(job: JobRow): Promise<void> {
    await sendCompletionSummary(job.id);
  }

  private input(
    job: JobRow,
    workflowId: string,
    def: WorkflowDefinition,
    node: WorkflowNode,
    step: StepRow,
    previous: StepRow | null,
    rules: JobContext['rules'],
  ) {
    // Hard-rule values are read fresh for every step, never stored with the job.
    const context: JobContext = { ...(job.context as JobContext), rules };
    return { job, workflowId, def, node, context, step, previous, deps: this.deps };
  }

  /** Runner errors become failed steps instead of crashing the engine. */
  private async guard(run: () => Promise<StepResult>): Promise<StepResult> {
    try {
      return await run();
    } catch (err) {
      return { kind: 'failed', error: err instanceof Error ? err.message : String(err), retryable: false };
    }
  }

  private async attempt(
    job: JobRow,
    workflowId: string,
    def: WorkflowDefinition,
    node: WorkflowNode,
    previous: StepRow | null,
  ): Promise<void> {
    const [step] = await db
      .insert(stepRuns)
      .values({ jobId: job.id, nodeId: node.id, attempt: (previous?.attempt ?? 0) + 1, status: 'running' })
      .returning();
    const scope = await ruleScope(workflowId, node);
    // A step that reads a rule which does not exist must not run.
    const result: StepResult = scope.missing.length
      ? { kind: 'failed', retryable: false, error: 'This step needs a rule that is not defined: ' + scope.missing.join(', ') + '.' }
      : await this.guard(() => RUNNERS[node.type].start(this.input(job, workflowId, def, node, step!, previous, scope.values)));
    result.rules = [...scope.applied, ...(result.rules ?? [])];
    await this.apply(job, node, step!, result);
  }

  /** Save the result of a step. This is the persist-after-every-step point. */
  private async apply(job: JobRow, node: WorkflowNode, step: StepRow, result: StepResult): Promise<void> {
    const record = {
      ...(result.input !== undefined ? { input: result.input } : {}),
      ...(result.trace !== undefined ? { trace: result.trace } : {}),
      ...(result.tokens !== undefined ? { tokens: result.tokens } : {}),
      ...(result.cost !== undefined ? { cost: result.cost === null ? null : result.cost.toFixed(6) } : {}),
      ...(result.rules?.length ? { rulesApplied: result.rules } : {}),
    };
    if (result.kind === 'failed') return this.fail(job, step, result, record);

    const escalation = await db.transaction(async (tx) => {
      const current = await lockJob(tx, job.id);
      const [fresh] = await tx.select().from(stepRuns).where(eq(stepRuns.id, step.id));
      // A person may have decided, or the job been cancelled, while the runner worked.
      if (current.status === 'cancelled' || !fresh || (fresh.status !== 'running' && fresh.status !== 'waiting')) return null;

      if (result.kind === 'completed') {
        await tx
          .update(stepRuns)
          .set({ ...record, status: 'completed', output: result.output, outcome: result.outcome ?? null, wakeAt: null, finishedAt: new Date() })
          .where(eq(stepRuns.id, step.id));
        return null;
      }
      if (result.kind === 'waiting') {
        // Only this step waits. The job goes on with its other branches, if it has any.
        await tx.update(stepRuns).set({ ...record, status: 'waiting', wakeAt: result.wakeAt }).where(eq(stepRuns.id, step.id));
        return null;
      }
      if (current.dryRun) {
        // A test run asks nobody. It stops here and says what the AI would have asked.
        await tx
          .update(stepRuns)
          .set({ ...record, status: 'escalated', error: 'The AI would ask a person: ' + result.question, finishedAt: new Date() })
          .where(eq(stepRuns.id, step.id));
        await tx
          .update(jobs)
          .set({ status: 'completed', error: 'The test run stopped at "' + node.name + '": the AI would ask a person. ' + result.question, wakeAt: null, finishedAt: new Date() })
          .where(eq(jobs.id, job.id));
        return null;
      }
      const assignee = await resolveActor(result.assignee, job);
      await tx.update(stepRuns).set({ ...record, status: 'escalated', wakeAt: null }).where(eq(stepRuns.id, step.id));
      const [created] = await tx
        .insert(escalations)
        .values({
          jobId: job.id,
          stepRunId: step.id,
          question: result.question,
          missing: result.missing,
          assignedTo: assignee.userId,
          assignedRoleId: assignee.roleId,
        })
        .returning({ id: escalations.id });
      return { people: assignee.people, question: result.question, id: created!.id };
    });

    if (escalation) {
      await notify(job, escalation.people, { kind: 'question', item: escalation.id, step: node.name, question: escalation.question });
    }
  }

  /** Record a failed step, then retry it later or fail the job. */
  private async fail(
    job: JobRow,
    step: StepRow,
    result: Extract<StepResult, { kind: 'failed' }>,
    record: object = {},
  ): Promise<void> {
    const jobFailed = await db.transaction(async (tx) => {
      const current = await lockJob(tx, job.id);
      await tx
        .update(stepRuns)
        .set({ ...record, status: 'failed', error: result.error, wakeAt: null, finishedAt: new Date() })
        .where(eq(stepRuns.id, step.id));
      if (current.status === 'cancelled') return false;

      // Count the failures in a row on this node, including this one.
      const history = await tx
        .select({ status: stepRuns.status })
        .from(stepRuns)
        .where(and(eq(stepRuns.jobId, job.id), eq(stepRuns.nodeId, step.nodeId)))
        .orderBy(desc(stepRuns.attempt));
      const failures = history.findIndex((s) => s.status !== 'failed');
      const inARow = failures === -1 ? history.length : failures;

      if (result.retryable && inARow < MAX_ATTEMPTS) {
        // Only this step waits for its retry. Other branches carry on.
        const delay = result.retryDelayMs ?? BACKOFF_MS[inARow - 1] ?? 60_000;
        await tx.update(stepRuns).set({ wakeAt: new Date(Date.now() + delay) }).where(eq(stepRuns.id, step.id));
        return false;
      }
      // One branch failing for good fails the job. Its other branches stop where they are.
      await tx
        .update(jobs)
        .set({ status: 'failed', error: result.error, currentNodeId: step.nodeId, wakeAt: null, finishedAt: new Date() })
        .where(eq(jobs.id, job.id));
      return true;
    });
    if (jobFailed) await sendCompletionSummary(job.id);
  }

  /**
   * Add a completed step's output to job context. Which nodes come next
   * follows from the context alone, so nothing else is stored here.
   */
  private async advance(job: JobRow, def: WorkflowDefinition, node: WorkflowNode, step: StepRow): Promise<void> {
    const ended = await db.transaction(async (tx) => {
      const current = await lockJob(tx, job.id);
      const context = current.context as JobContext;
      if (!inProgress(current) || context.nodes?.[node.id]) return false;

      if (nextEdges(def, node.id, step.outcome).length === 0) {
        // No way forward. Two cases end the whole job, parallel branches included.
        const end =
          node.type === 'condition'
            ? { status: 'failed' as const, error: `"${node.name}" has no branch for the outcome "${step.outcome}".`, currentNodeId: node.id }
            : step.outcome === 'rejected'
              ? { status: 'cancelled' as const, error: `Rejected at "${node.name}".`, currentNodeId: null }
              : null;
        if (end) {
          // A rejection is kept with the job, so the job can say who rejected it.
          const kept = step.outcome === 'rejected' ? { context: { ...context, nodes: { ...context.nodes, [node.id]: { output: step.output, outcome: step.outcome } } } } : {};
          await tx.update(jobs).set({ ...end, ...kept, wakeAt: null, finishedAt: new Date() }).where(eq(jobs.id, job.id));
          return true;
        }
        // Otherwise only this branch ends here.
      }
      context.nodes = { ...context.nodes, [node.id]: { output: step.output, outcome: step.outcome } };
      const next = progress(def, context.nodes).active[0] ?? null;
      await tx.update(jobs).set({ context, currentNodeId: next, status: 'running', wakeAt: null }).where(eq(jobs.id, job.id));
      return false;
    });
    if (ended) await this.finished(job);
  }
}
