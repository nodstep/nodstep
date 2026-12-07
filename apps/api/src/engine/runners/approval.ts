import { and, eq, isNull } from 'drizzle-orm';
import { actingAsApproverOf, fieldName, nextEdge, readableDate, readsAsAmount, resolveTemplates, templatePaths, writesAfterApproval, type ActsAsYouDto, type Actor, type ApprovalNode, type NextActionDto, type WorkflowDefinition } from '@nodstep/shared';
import { actionNames } from '../../actions/builtin';
import { actionCatalogue } from '../../actions/gate';
import { findAction } from '../../actions/registry';
import { db } from '../../db/client';
import { approvals } from '../../db/schema';
import { namesRequestFiles } from '../../services/job-files';
import { notify, resolveActor } from '../actors';
import { sampleFor } from '../../model/mock';
import { addDuration } from '../duration';
import type { NodeRunner, StepInput, StepResult } from '../types';

/** What an approval step stores as its input: what the approver sees, and its timers. */
export interface ApprovalStepInput {
  mode: 'approve' | 'provide_input';
  title: string;
  show: { label: string; value: unknown }[];
  /** Approve mode: what the steps that change or send something will do once approved. */
  next?: NextActionDto[];
  /** Approve mode: the steps that will act in another system as the person who approves, with their own key. */
  actsAsYou?: ActsAsYouDto[];
  editable: Record<string, unknown> | null;
  inputSchema: Record<string, unknown> | null;
  uiOnly: boolean;
  /** Who may decide right now. Changes if the approval is handed over on timeout. */
  approver: Actor;
  approverLabel: string;
  /** Why the people asked are not the ones the step names first, such as a manager who is disabled. */
  approverWhy?: string;
  /** The requester may decide this step themselves when they are among the people asked. */
  requesterMayDecide?: boolean;
  reminderSent: boolean;
  timeoutAt: string | null;
}

/** Unless the step allows it, the requester does not decide their own request: they are left out of the people asked. */
const withoutRequester = (approver: Actor, requesterMayDecide: boolean | undefined) => !('requester' in approver) && !requesterMayDecide;

/** A value shown to the approver. An amount reads as on the Rules page, "1,000"; other values keep their type. */
function shown(template: unknown, context: unknown): unknown {
  const value = resolveTemplates(template, context);
  const whole = typeof template === 'string' ? /^\{\{([^{}]+)\}\}$/.exec(template) : null;
  if (typeof value === 'number' && whole && readsAsAmount(whole[1]!)) return value.toLocaleString('en');
  return readableDate(value);
}

/**
 * What an approval leads to: each step after it that changes or sends
 * something, with the values it will be given as far as they are known now.
 * The approver sees what will be sent, not only what the workflow chose to
 * show, so a value an AI step chose cannot reach a write unseen.
 */
async function nextActions(def: WorkflowDefinition, approvalId: string, context: unknown, editable: boolean): Promise<NextActionDto[]> {
  const done = ((context as { nodes?: Record<string, unknown> }).nodes ?? {}) as Record<string, unknown>;
  const stepName = (id: string) => def.nodes.find((n) => n.id === id)?.name ?? id;
  const writes = writesAfterApproval(def, approvalId, await actionCatalogue());
  return Promise.all(writes.map(async (node) => {
    const list = node.forEach ? resolveTemplates(node.forEach, context) : undefined;
    // In the order and with the names the action gives its parameters.
    const found = await findAction(node.action);
    const properties = ((found?.definition.paramSchema as { properties?: Record<string, { title?: string }> } | undefined)?.properties ?? {});
    const order = Object.keys(properties);
    const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
    const given = Object.entries((node.params ?? {}) as Record<string, unknown>).sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
    const params = given.map(([key, template]) => {
      const paths = templatePaths(template);
      const waiting = [...new Set(paths.filter((p) => p.startsWith('nodes.') && !(p.split('.')[1]! in done)).map((p) => p.split('.')[1]!))];
      const label = properties[key]?.title ?? fieldName(key);
      // This approval's own answer: what the approver approves, with any changes they make.
      if (waiting.length === 1 && waiting[0] === approvalId) return { label, value: null, later: 'What you approve' + (editable ? ', with any changes you make' : '') };
      const pending = waiting.map(stepName);
      if (pending.length) return { label, value: null, later: 'Filled in by ' + pending.map((n) => '"' + n + '"').join(', ') + ' after approval' };
      if (paths.some((p) => p === 'item' || p.startsWith('item.'))) return { label, value: null, later: 'Set for each item of the list' };
      // Files that came with the request, in words: the approver sees which files go to the other system.
      if (found?.fileParams.includes(key) && namesRequestFiles(template)) {
        const { filename, index, reply } = resolveTemplates(template, context) as { filename?: unknown; index?: unknown; reply?: unknown };
        const from = reply ? 'the reply to "' + stepName(String(reply)) + '"' : 'the request';
        if (filename) return { label, value: 'The file "' + String(filename) + '" that came with ' + from };
        if (index !== undefined && index !== null && index !== '') return { label, value: 'File ' + (Number(index) + 1) + ' of those that came with ' + from };
        return { label, value: 'The files that came with ' + from };
      }
      return { label, value: shown(template, context) };
    });
    return {
      step: node.name,
      action: actionNames.action(node.action) ?? node.action,
      ...(Array.isArray(list) ? { items: list.length } : {}),
      params,
    };
  }));
}

/**
 * The steps that will act as the person who approves this one, and in which
 * system, so they know before deciding that it will be done as them.
 */
async function actingAsYou(def: WorkflowDefinition, approvalId: string): Promise<ActsAsYouDto[]> {
  return Promise.all(
    actingAsApproverOf(def, approvalId).map(async (node) => {
      const named = (node.params as { connector?: unknown }).connector;
      const system = (await findAction(node.action))?.connectorName ?? (typeof named === 'string' ? named : node.action);
      return { step: node.name, system };
    }),
  );
}

/**
 * For a step that asks for information: the answers already known, taken
 * from earlier steps' results with the same field names, newest first. The
 * person then fills in only what is missing, instead of typing it all again.
 */
export function knownAnswers(schema: Record<string, unknown> | undefined, context: unknown): Record<string, unknown> | null {
  const fields = Object.keys((schema?.properties ?? {}) as Record<string, unknown>);
  const results = Object.values(((context as { nodes?: Record<string, { output: unknown }> }).nodes ?? {}) as Record<string, { output: unknown }>)
    .map((n) => n.output)
    .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o))
    .reverse();
  const known = Object.fromEntries(
    fields.flatMap((field) => {
      const found = results.find((o) => o[field] !== null && o[field] !== undefined && o[field] !== '');
      return found ? [[field, found[field]]] : [];
    }),
  );
  return Object.keys(known).length ? known : null;
}

export const approvalRunner: NodeRunner<ApprovalNode> = {
  async start({ job, def, node, context, step }: StepInput<ApprovalNode>): Promise<StepResult> {
    // A test run asks nobody, so who would decide does not matter there.
    const approver = await resolveActor(node.approver, job, !job.dryRun && withoutRequester(node.approver, node.requesterMayDecide));
    const editable = node.editable ? resolveTemplates(node.editable, context) : node.mode === 'provide_input' ? knownAnswers(node.inputSchema, context) : null;
    const now = new Date();
    const timeoutAt = node.timeoutAfter ? addDuration(now, node.timeoutAfter) : null;
    const input: ApprovalStepInput = {
      mode: node.mode,
      // An empty value, such as a missing currency, leaves no double space behind.
      title: String(resolveTemplates(node.title, context)).replace(/ {2,}/g, ' ').trim(),
      show: node.show.map((item) => ({ label: item.label, value: shown(item.value, context) })),
      ...(node.mode === 'approve' ? { next: await nextActions(def, node.id, context, !!node.editable) } : {}),
      ...(node.mode === 'approve' && actingAsApproverOf(def, node.id).length ? { actsAsYou: await actingAsYou(def, node.id) } : {}),
      editable: editable && typeof editable === 'object' && !Array.isArray(editable) ? (editable as Record<string, unknown>) : null,
      inputSchema: node.inputSchema ?? null,
      uiOnly: node.uiOnly ?? false,
      approver: node.approver,
      approverLabel: approver.label,
      ...(approver.why ? { approverWhy: approver.why } : {}),
      requesterMayDecide: node.requesterMayDecide ?? false,
      reminderSent: false,
      timeoutAt: timeoutAt?.toISOString() ?? null,
    };
    if (job.dryRun) {
      // A test run asks nobody: an approval passes as it stands, and missing input is filled with placeholders.
      const approves = node.mode === 'approve';
      await db.insert(approvals).values({
        jobId: job.id,
        stepRunId: step.id,
        approverUserId: approver.userId,
        approverRoleId: approver.roleId,
        decision: approves ? 'approved' : 'input_provided',
        decidedAt: now,
      });
      return {
        kind: 'completed',
        input,
        outcome: approves ? 'approved' : null,
        output: {
          decision: approves ? 'approved' : 'input_provided',
          // Placeholders only for what is not known yet.
          value: approves ? input.editable : { ...(sampleFor(node.inputSchema) as object), ...(input.editable ?? {}) },
          comment: 'Passed automatically in a test run.',
          decidedBy: { name: 'Test run', email: '' },
        },
      };
    }
    const [approval] = await db
      .insert(approvals)
      .values({ jobId: job.id, stepRunId: step.id, approverUserId: approver.userId, approverRoleId: approver.roleId })
      .returning();
    await notify(job, approver.people, { kind: 'approval', item: approval!.id, input });
    return { kind: 'waiting', input, wakeAt: node.remindAfter ? addDuration(now, node.remindAfter) : timeoutAt };
  },

  async onTimer({ job, def, node, step }: StepInput<ApprovalNode>): Promise<StepResult> {
    const input = step.input as ApprovalStepInput;
    const current = await resolveActor(input.approver, job, withoutRequester(input.approver, input.requesterMayDecide));
    const [approval] = await db.select().from(approvals).where(eq(approvals.stepRunId, step.id));

    // First wake-up: send the reminder, then wait for the timeout if there is one.
    if (node.remindAfter && !input.reminderSent) {
      await notify(job, current.people, { kind: 'approval', item: approval!.id, input, why: 'reminder' });
      return {
        kind: 'waiting',
        input: { ...input, reminderSent: true },
        wakeAt: input.timeoutAt ? new Date(input.timeoutAt) : null,
      };
    }

    // Timed out: follow the timeout branch, or hand over to someone else.
    if (nextEdge(def, node.id, 'timeout')) {
      // Only while nobody has decided: a decision made a moment ago stands, and is not written over.
      const timedOut = await db
        .update(approvals)
        .set({ decision: 'timed_out', decidedAt: new Date() })
        .where(and(eq(approvals.stepRunId, step.id), isNull(approvals.decision)))
        .returning({ id: approvals.id });
      if (!timedOut.length) return { kind: 'waiting', input, wakeAt: null };
      return { kind: 'completed', output: { decision: 'timed_out', value: null }, outcome: 'timeout' };
    }
    if (node.escalateTo) {
      const next = await resolveActor(node.escalateTo, job, withoutRequester(node.escalateTo, input.requesterMayDecide));
      await db
        .update(approvals)
        .set({ approverUserId: next.userId, approverRoleId: next.roleId })
        .where(and(eq(approvals.stepRunId, step.id), isNull(approvals.decision)));
      await notify(job, next.people, { kind: 'approval', item: approval!.id, input, why: { passedFrom: current.label } });
      return { kind: 'waiting', input: { ...input, approver: node.escalateTo, approverLabel: next.label, timeoutAt: null }, wakeAt: null };
    }
    return { kind: 'waiting', input: { ...input, timeoutAt: null }, wakeAt: null };
  },
};
