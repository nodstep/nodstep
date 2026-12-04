import { and, desc, eq, inArray } from 'drizzle-orm';
import { MAX_FOR_EACH, resolveTemplates, type ActionNode, type RuleRefDto, type WorkflowDefinition } from '@nodstep/shared';
import type { ActionIdentity } from '../../actions/connector';
import { callAction } from '../../actions/gate';
import { db } from '../../db/client';
import { approvals, stepRuns, users } from '../../db/schema';
import { isUsable } from '../../services/users';
import { StepError, type JobContext, type JobRow, type NodeRunner, type StepResult } from '../types';

/**
 * For a step that acts as an approver: the person who approved that approval
 * step in this job, by the latest decision. It is the same person on every
 * attempt, since a decision is never changed. A test run asks nobody, so the
 * person testing stands in for the approver.
 */
async function actingFor(job: JobRow, def: WorkflowDefinition, node: ActionNode, context: JobContext): Promise<ActionIdentity['actingFor']> {
  if (!node.actAs) return undefined;
  const ref = node.actAs.approverOf;
  const approverOf = def.nodes.find((n) => n.id === ref)?.name ?? ref;
  if (job.dryRun) return { userId: context.requester.id, name: context.requester.name, email: context.requester.email, approverOf };
  const [found] = await db
    .select({ user: users })
    .from(approvals)
    .innerJoin(stepRuns, eq(stepRuns.id, approvals.stepRunId))
    .innerJoin(users, eq(users.id, approvals.decidedBy))
    .where(and(eq(approvals.jobId, job.id), eq(stepRuns.nodeId, ref), inArray(approvals.decision, ['approved', 'edited'])))
    .orderBy(desc(approvals.decidedAt))
    .limit(1);
  if (!found) throw new StepError('This step acts as the person who approved "' + approverOf + '", but nobody approved it in this job, so nothing was done.');
  const { user } = found;
  if (!isUsable({ status: user.status, expiresAt: user.expiresAt?.toISOString() ?? null })) {
    throw new StepError(
      'This step acts as ' + user.name + ', who approved "' + approverOf + '", but their account is disabled now, so nothing was done. A system admin can enable it again under Users, then try the job again.',
    );
  }
  return { userId: user.id, name: user.name, email: user.email, approverOf };
}

/** Handles of files kept by the gate, not a "files" field of the system's own. */
const areHandles = (files: unknown[]): boolean => files.every((f) => f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string' && 'contentType' in f);

export const actionRunner: NodeRunner<ActionNode> = {
  async start({ job, def, workflowId, node, context, step }): Promise<StepResult> {
    const started = Date.now();
    let by: ActionIdentity['actingFor'];
    try {
      by = await actingFor(job, def, node, context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { kind: 'failed', error: message, retryable: !(err instanceof StepError), trace: { action: node.action, error: message } };
    }
    // Who the step acted for, kept with the trace so the job page can say whose key it was.
    const actedFor = by ? { actingFor: { name: by.name, email: by.email, approverOf: by.approverOf } } : {};
    const call = async (params: Record<string, unknown>, item?: number) => {
      const { result, rules, actedAs } = await callAction({
        action: node.action,
        params,
        workflowId,
        def,
        nodeId: node.id,
        stepRunId: step.id,
        item,
        context,
        dryRun: job.dryRun,
        identity: { ...context.requester, userId: context.requester.id, jobId: job.id, jobNumber: job.number, ...(by ? { actingFor: by } : {}) },
      });
      // Only the selected fields enter job context, any note on what really happened, and the files the step got, so later steps can use them.
      const record = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      const output =
        node.outputFields && record
          ? {
              ...Object.fromEntries(node.outputFields.map((f) => [f, record[f] ?? null])),
              ...(typeof record.note === 'string' ? { note: record.note } : {}),
              ...(Array.isArray(record.files) && areHandles(record.files) ? { files: record.files } : {}),
            }
          : result;
      return { result, output, rules, actedAs };
    };
    const failed = (input: unknown, err: unknown, trace: object): StepResult => {
      const message = err instanceof Error ? err.message : String(err);
      // Transient errors are retried by the engine; rule and permission failures are not.
      return { kind: 'failed', input, error: message, retryable: !(err instanceof StepError), trace: { action: node.action, ...trace, error: message } };
    };

    if (node.forEach === undefined) {
      const params = resolveTemplates(node.params, context) as Record<string, unknown>;
      try {
        const { result, output, rules, actedAs } = await call(params);
        return { kind: 'completed', input: params, output, rules, trace: { action: node.action, params, result, ...(actedAs ? { actedAs } : {}), ...actedFor, durationMs: Date.now() - started } };
      } catch (err) {
        return failed(params, err, { params });
      }
    }

    // One call for each item of a list. The list is settled before the first call and has a fixed
    // upper size, so the step always ends. Nothing is called when the list is not usable.
    const list = resolveTemplates(node.forEach, context);
    if (!Array.isArray(list)) {
      return failed({ forEach: list }, new StepError('This step repeats for each item of a list, but ' + node.forEach + ' is not a list.'), {});
    }
    if (list.length > MAX_FOR_EACH) {
      return failed(
        { items: list.length },
        new StepError('This step would repeat ' + list.length + ' times. A step repeats at most ' + MAX_FOR_EACH + ' times, so nothing was done.'),
        {},
      );
    }
    const all = list.map((item) => resolveTemplates(node.params, { ...context, item }) as Record<string, unknown>);
    const outputs: unknown[] = [];
    const calls: { params: unknown; result: unknown; actedAs?: string }[] = [];
    const rules = new Map<string, RuleRefDto>();
    for (const [index, params] of all.entries()) {
      try {
        // An item already done in an earlier attempt gives its recorded result; it is not done again.
        const done = await call(params, index);
        outputs.push(done.output);
        calls.push({ params, result: done.result, ...(done.actedAs ? { actedAs: done.actedAs } : {}) });
        for (const rule of done.rules) rules.set(JSON.stringify(rule), rule);
      } catch (err) {
        const message = 'Item ' + (index + 1) + ' of ' + all.length + ': ' + (err instanceof Error ? err.message : String(err));
        return failed({ items: all }, err instanceof StepError ? new StepError(message) : new Error(message), { items: calls, failedAt: index });
      }
    }
    return {
      kind: 'completed',
      input: { items: all },
      output: { count: outputs.length, items: outputs },
      rules: [...rules.values()],
      trace: { action: node.action, items: calls, ...actedFor, durationMs: Date.now() - started },
    };
  },
};
