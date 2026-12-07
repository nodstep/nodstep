/**
 * The action gate: the only path from a workflow
 * to the outside world, and the platform's main control point. Every call
 * passes the same checks, in order. Anything that must never fail is
 * enforced here, by code.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Ajv } from 'ajv';
import jsonLogic from 'json-logic-js';
import { ancestorsOf, BLOCKED_BY_RULE, idListAllows, mergePermissions, writeApprovalIssues, type RuleRefDto, type ActionInfo, type WorkflowDefinition } from '@nodstep/shared';
import { audit } from '../audit';
import { db } from '../db/client';
import { approvals, proposedActions, stepRuns } from '../db/schema';
import { StepError, type JobContext } from '../engine/types';
import { REQUEST_FILES_LABEL, fileParamValue, keepReturnedFiles, namesRequestFiles, requestFilesFor, requestFilesValue, withoutReturnedFiles, type SentRequestFile } from '../services/job-files';
import { hardRulesFor, ruleRef } from '../services/rules';
import { loadUserPermissions } from '../services/users';
import type { ActedAs } from '../services/connector-oauth';
import type { ActionDefinition, ActionIdentity } from './connector';
import { actionNames } from './builtin';
import { allActions, findAction, type RegisteredAction } from './registry';

/** An action's plain name, such as "Email people outside the company"; a connector's action keeps its own name. */
const titleOf = (name: string): string => actionNames.action(name) ?? name;

const ajv = new Ajv({ allErrors: true, strict: false });

type Schema = Record<string, unknown>;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const takesNull = (schema: Schema): boolean => schema.type === undefined || [schema.type].flat().includes('null');
/** A field that takes only certain values, none of them empty text. */
const refusesEmptyText = (schema: Schema): boolean => Array.isArray(schema.enum) && !schema.enum.includes('');

/**
 * The value without its empty optional fields. An AI step or a person's form
 * gives null for "nothing here"; an action's schema usually says an optional
 * field is text or absent, so a null there would be refused. Empty text is
 * left out too where the field takes only certain values and empty text is not
 * one of them, as an AI step often gives '' for "not given". A required field
 * left empty stays, and is refused as before.
 */
export function withoutEmptyOptionals(value: unknown, schema: unknown): unknown {
  if (!isObject(schema)) return value;
  if (Array.isArray(value)) return value.map((item) => withoutEmptyOptionals(item, schema.items));
  if (!isObject(value)) return value;
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const kept: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const fieldSchema = properties[key];
    if (isObject(fieldSchema) && !required.includes(key)) {
      if (field == null && !takesNull(fieldSchema)) continue;
      if (field === '' && refusesEmptyText(fieldSchema)) continue;
    }
    kept[key] = withoutEmptyOptionals(field, fieldSchema);
  }
  return kept;
}

/** Whether an action calls another system with a person's key, so a step can act as an approver with it. */
const usesKeys = (t: RegisteredAction): boolean => t.remote || t.definition.name === 'download_file';

/** Every known action in full, for the workflow creator. */
export async function actionDescriptions(): Promise<(ActionDefinition & { fileParams: string[]; takesRequestFiles: boolean; usesKeys: boolean })[]> {
  return (await allActions()).map((t) => ({ ...t.definition, fileParams: t.fileParams, takesRequestFiles: t.takesRequestFiles === true, usesKeys: usesKeys(t) }));
}

/** Every known action and its class, for the workflow validator. */
export async function actionCatalogue(): Promise<Record<string, ActionInfo>> {
  return Object.fromEntries((await allActions()).map((t) => [t.definition.name, { class: t.definition.class, usesKeys: usesKeys(t) }]));
}

export interface GateCall {
  action: string;
  params: Record<string, unknown>;
  identity: ActionIdentity;
  workflowId: string;
  def: WorkflowDefinition;
  nodeId: string;
  stepRunId: string;
  /** In a step that repeats for each item of a list: which item this call is for, counting from 0. */
  item?: number;
  /** Job context, for hard-rule checks. */
  context: JobContext;
  /** A test run: every check is made, but nothing with an effect is carried out. */
  dryRun?: boolean;
}

export interface GateResult {
  result: unknown;
  /** The hard rules that were evaluated for this call. */
  rules: RuleRefDto[];
  /** For an action of another system that was called: whether it used the requester's own key or the shared credentials. */
  actedAs?: ActedAs;
}

async function deny(call: GateCall, reason: string, detail: object): Promise<never> {
  await audit(db, {
    actor: { id: call.identity.userId, email: call.identity.email },
    action: 'action.denied',
    object: 'job:' + call.identity.jobId,
    detail: { action: call.action, node: call.nodeId, reason, ...detail },
  });
  throw new StepError(reason);
}

export async function callAction(given: GateCall): Promise<GateResult> {
  let call = given;
  // 1. The action is listed in this workflow version.
  const node = call.def.nodes.find((n) => n.id === call.nodeId);
  if (!node || node.type !== 'action' || node.action !== call.action) {
    throw new StepError('The action "' + call.action + '" is not listed at this step of the workflow.');
  }
  const found = await findAction(call.action);
  if (!found) throw new StepError('Unknown action "' + call.action + '".');
  const action = found.definition;
  // An action imported from a connector must be classified as read or write by an administrator first.
  if (!found.classified) {
    await deny(call, 'The action "' + action.name + '" has not been classified as read or write by an administrator yet.', {});
  }

  call = { ...call, params: withoutEmptyOptionals(call.params, action.paramSchema) as Record<string, unknown> };
  // A file parameter names files of the job by id; the action gets their contents. Only what is sent
  // carries them: the job's records, approvals and the audit log keep the ids.
  const properties = ((action.paramSchema as { properties?: Record<string, unknown> }).properties ?? {}) as Record<string, unknown>;
  const sent = { ...call.params };
  const written = (node.params ?? {}) as Record<string, unknown>;
  const fromRequest: (Omit<SentRequestFile, 'content'> & { param: string })[] = [];
  for (const param of found.fileParams) {
    if (!(param in sent && param in properties)) continue;
    if (!namesRequestFiles(sent[param])) {
      sent[param] = await fileParamValue(call.identity.jobId, sent[param], properties[param], param, found.connectorId ?? null);
      continue;
    }
    // Files that came with the request. That a step sends them is fixed when the workflow is approved,
    // never filled in while it runs: only which of them may come from an earlier step.
    // Nor is which reply: the wait step is named in the workflow as written.
    const writtenSpec = written[param];
    if (namesRequestFiles(writtenSpec) && (writtenSpec.reply ?? null) !== ((sent[param] as { reply?: unknown }).reply ?? null)) {
      await deny(call, '"' + param + '" of ' + action.name + ' names the reply whose files it sends through an earlier step. Write the id of the wait step itself, such as {"type": "received", "reply": "wait_for_receipt"}, so the person approving the workflow sees it.', { param });
    }
    if (!namesRequestFiles(writtenSpec)) {
      await deny(call, '"' + param + '" of ' + action.name + ' would get the files that came with the request, but the workflow does not say so as written. Write {"type": "received"} in the step itself, so the person approving the workflow sees it.', { param });
    }
    // And they reach another system only where a system admin said they may.
    if (!found.takesRequestFiles) {
      await deny(call, 'Files that came with a request may not be sent to ' + (found.connectorName ?? 'this system') + '. A system admin can allow it on the Connectors page ("' + REQUEST_FILES_LABEL + '").', { param });
    }
    const files = await requestFilesFor(call.identity.jobId, sent[param]);
    sent[param] = requestFilesValue(files, properties[param], param);
    fromRequest.push(...files.map(({ content: _, ...file }) => ({ param, ...file })));
  }
  const validate = ajv.compile(action.paramSchema);
  if (!validate(sent)) {
    throw new StepError('Invalid parameters for ' + action.name + ': ' + ajv.errorsText(validate.errors));
  }

  // 2. The requester's role permits this action and its class. A job runs with
  //    the permissions of the employee who started it, as they are now.
  const permissions = mergePermissions(await loadUserPermissions(db, call.identity.userId));
  if (!idListAllows(permissions.actions[action.class], action.name)) {
    await deny(call, 'None of the groups ' + call.identity.name + ' is in may use "' + titleOf(action.name) + '". A system admin can allow it under Groups.', {
      required: 'actions.' + action.class,
    });
  }

  // 3. All applicable hard rules pass against the parameters.
  const hardRules = await hardRulesFor(call.workflowId, call.nodeId, action.name);
  const applied: RuleRefDto[] = [];
  const data = { ...call.context, params: call.params, action: action.name };
  for (const rule of hardRules) {
    if (rule.constraint.type !== 'check') continue;
    applied.push(ruleRef(rule));
    if (!jsonLogic.apply(rule.constraint.expression as jsonLogic.RulesLogic, data)) {
      await deny(call, BLOCKED_BY_RULE + rule.constraint.message, { rule: rule.id, version: rule.version });
    }
  }

  // 4. A write needs a recorded approval in this job, unless a hard rule
  //    grants auto-execution for this action in this workflow.
  if (action.class === 'write') {
    const grant = hardRules.find(
      (r) => r.constraint.type === 'auto_execute' && r.constraint.action === action.name && r.scopeType === 'workflow',
    );
    if (grant) {
      applied.push(ruleRef(grant));
    } else {
      // The workflow was checked for this when it was published, but an action's class can change
      // since: a read made a write must still have an approval before it, after any AI step.
      const unapproved = writeApprovalIssues(call.def, await actionCatalogue()).find((i) => i.node === call.nodeId);
      if (unapproved) {
        await deny(call, '"' + titleOf(action.name) + '" changes or sends something, but this workflow does not ask for an approval before it. ' + unapproved.issue, {});
      }
      // The approval must be one of the approvals that lead to this step, not any approval in the job.
      const before = [...ancestorsOf(call.def, call.nodeId)].filter((id) => call.def.nodes.find((n) => n.id === id)?.type === 'approval');
      const [approved] = before.length
        ? await db
            .select({ id: approvals.id })
            .from(approvals)
            .innerJoin(stepRuns, eq(stepRuns.id, approvals.stepRunId))
            .where(and(eq(approvals.jobId, call.identity.jobId), inArray(approvals.decision, ['approved', 'edited']), inArray(stepRuns.nodeId, before)))
            .limit(1)
        : [];
      if (!approved) await deny(call, '"' + titleOf(action.name) + '" changes or sends something, so it needs an approval earlier in this job, and there was none.', {});
    }
  }

  // The action's own check, if it has one: for example, an email action never
  // reaches people outside the company unless a system admin allows it. Made
  // here, so a test run stops where a real one would.
  const refusal = await found.check?.({ params: call.params, written, identity: call.identity });
  if (refusal) await deny(call, refusal.reason, refusal.detail ?? {});

  // In a test run an action with an effect is stubbed. Reads still run, so later steps have real data.
  if (call.dryRun && !action.repeatable) {
    return { result: { testRun: true, sent: false, note: 'Not carried out: this is a test run.', wouldCall: action.name, params: call.params }, rules: applied };
  }

  // Files another system returned are checked and kept with the job, after the call.
  const keep = (answer: unknown) =>
    found.connectorId
      ? keepReturnedFiles(answer, { jobId: call.identity.jobId, nodeId: call.nodeId, origin: action.name, connectorId: found.connectorId, requester: { id: call.identity.userId, email: call.identity.email } })
      : Promise.resolve(answer);

  // 5. Execute. Built-in actions act as the platform on the requester's behalf; an action of
  //    another system with the requester's own key, where they have one.
  let actedAs: ActedAs | undefined;
  const onCredentials = (used: ActedAs) => {
    actedAs = used;
  };
  const acted = () => (actedAs ? { actedAs } : {});
  // In the audit log, an approver the step acted as is named: the requester stays the one who asked.
  const by = call.identity.actingFor;
  const audited = () => ({ ...acted(), ...(actedAs === 'approver' && by ? { approver: { id: by.userId, name: by.name, email: by.email }, approverOf: by.approverOf } : {}) });
  // A request's file handed to another system is recorded, whether the action reads or writes: which
  // files, by name and fingerprint, and where they went. Never their contents.
  const recordRequestFiles = async () => {
    if (!fromRequest.length) return;
    await audit(db, {
      actor: { id: call.identity.userId, email: call.identity.email },
      action: 'request_file.sent',
      object: 'job:' + call.identity.jobId,
      detail: { action: action.name, node: call.nodeId, system: found.connectorName ?? null, files: fromRequest },
    });
  };
  if (action.repeatable) {
    await recordRequestFiles();
    const answer = await found.call(sent, call.identity, { nodeId: call.nodeId, onCredentials });
    return { result: await keep(answer), rules: applied, ...acted() };
  }

  // An effect that must not happen twice is recorded before and after it runs.
  // In a repeated step each item is recorded by itself, so a step run again skips the items already done.
  const baseKey = call.identity.jobId + ':' + call.nodeId + (call.item === undefined ? '' : ':item-' + call.item);
  const earlier = await db
    .select()
    .from(proposedActions)
    .where(and(eq(proposedActions.jobId, call.identity.jobId), eq(proposedActions.action, action.name)))
    .orderBy(desc(proposedActions.createdAt));
  const mine = earlier.filter((a) => a.idempotencyKey.startsWith(baseKey + ':'));
  const last = mine[0];
  if (last?.status === 'executed') return { result: last.result, rules: applied };
  if (last?.status === 'executing') {
    throw new StepError(
      action.name + ' was interrupted last time and may already have taken effect. Check, then retry the job to run it again.',
    );
  }

  const [proposed] = await db
    .insert(proposedActions)
    .values({
      jobId: call.identity.jobId,
      stepRunId: call.stepRunId,
      action: action.name,
      params: call.params,
      idempotencyKey: baseKey + ':' + (mine.length + 1),
      status: 'executing',
    })
    .returning();
  let answer: unknown;
  try {
    await recordRequestFiles();
    answer = await found.call(sent, call.identity, { idempotencyKey: proposed!.idempotencyKey, nodeId: call.nodeId, onCredentials });
    // Recorded as done before any file it returned is looked at: a file that cannot be kept must never make it look undone.
    await db.update(proposedActions).set({ status: 'executed', result: withoutReturnedFiles(answer) }).where(eq(proposedActions.id, proposed!.id));
    // 7. Writes are also recorded in the audit log.
    if (action.class === 'write') {
      await audit(db, {
        actor: { id: call.identity.userId, email: call.identity.email },
        action: 'action.write_executed',
        object: 'job:' + call.identity.jobId,
        detail: { action: action.name, node: call.nodeId, ...(call.item === undefined ? {} : { item: call.item }), params: call.params, ...audited() },
      });
    }
  } catch (err) {
    await db
      .update(proposedActions)
      .set({ status: 'failed', error: err instanceof Error ? err.message : String(err) })
      .where(eq(proposedActions.id, proposed!.id));
    // Another system that timed out or failed on its side may still have done it. Trying again by
    // itself could post an order or a payment twice, so a person checks first.
    if (found.remote && !(err instanceof StepError)) {
      throw new StepError(
        titleOf(action.name) + ' did not answer properly (' + (err instanceof Error ? err.message : String(err)) + '), so it may already have taken effect. Check in that system, then retry the job to run it again.',
      );
    }
    throw err;
  }

  // The effect is done and recorded. Now its files: should one be refused, say so, and never do the effect again.
  try {
    const result = await keep(answer);
    await db.update(proposedActions).set({ result }).where(eq(proposedActions.id, proposed!.id));
    return { result, rules: applied, ...acted() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db.update(proposedActions).set({ error: 'Done, but its file was not kept: ' + message }).where(eq(proposedActions.id, proposed!.id));
    throw new StepError(
      titleOf(action.name) + ' was carried out, but the file it returned was not kept: ' + message + ' Trying the step again will not do it a second time; the job then carries on without the file.',
    );
  }
}
