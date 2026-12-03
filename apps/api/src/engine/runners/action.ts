import { MAX_FOR_EACH, resolveTemplates, type ActionNode, type RuleRefDto } from '@nodstep/shared';
import { callAction } from '../../actions/gate';
import { StepError, type NodeRunner, type StepResult } from '../types';

/** Handles of files kept by the gate, not a "files" field of the system's own. */
const areHandles = (files: unknown[]): boolean => files.every((f) => f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string' && 'contentType' in f);

export const actionRunner: NodeRunner<ActionNode> = {
  async start({ job, def, workflowId, node, context, step }): Promise<StepResult> {
    const started = Date.now();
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
        identity: { ...context.requester, userId: context.requester.id, jobId: job.id, jobNumber: job.number },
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
        return { kind: 'completed', input: params, output, rules, trace: { action: node.action, params, result, ...(actedAs ? { actedAs } : {}), durationMs: Date.now() - started } };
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
      trace: { action: node.action, items: calls, durationMs: Date.now() - started },
    };
  },
};
