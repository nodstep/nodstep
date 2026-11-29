import { and, eq } from 'drizzle-orm';
import {
  ApproveRuleSchema,
  CreateHardRuleSchema,
  CreateSoftRuleSchema,
  HardConstraintSchema,
  summariseConstraint,
  templatePaths,
  type HardConstraint,
  type RuleDto,
  type RuleOrigin,
  type RuleRefDto,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@nodstep/shared';
import { actionNames } from '../actions/builtin';
import { audit } from '../audit';
import type { AuthContext } from '../auth/session';
import { db } from '../db/client';
import { ruleVersions, rules, users, workflowVersions, workflows } from '../db/schema';
import { HttpError } from '../errors';

type ScopeType = 'global' | 'workflow' | 'node' | 'action';

export interface ActiveHardRule {
  id: string;
  version: number;
  scopeType: ScopeType;
  scopeRef: string | null;
  constraint: HardConstraint;
}

export interface ActiveSoftRule {
  id: string;
  version: number;
  scopeType: ScopeType;
  text: string;
}

/** More specific scopes win when two rules conflict. */
const SPECIFICITY = { global: 0, workflow: 1, action: 2, node: 3 } as const;

const inScope = (rule: { scopeType: ScopeType; scopeRef: string | null }, workflowId: string, nodeId: string, action?: string) => {
  if (rule.scopeType === 'global') return true;
  if (rule.scopeType === 'workflow') return rule.scopeRef === workflowId;
  if (rule.scopeType === 'node') return rule.scopeRef === workflowId + '/' + nodeId;
  return action !== undefined && rule.scopeRef === action;
};

async function activeRules(type: 'hard' | 'soft') {
  return db
    .select({ rule: rules, version: ruleVersions })
    .from(rules)
    .innerJoin(ruleVersions, eq(ruleVersions.id, rules.currentVersionId))
    .where(and(eq(rules.type, type), eq(rules.status, 'active')));
}

export const ruleRef = (rule: ActiveHardRule): RuleRefDto => ({
  id: rule.id,
  version: rule.version,
  summary: summariseConstraint(rule.constraint, actionNames.action),
  kind: rule.constraint.type,
});

/** Active hard rules that apply to one node of one workflow. */
export async function hardRulesFor(workflowId: string, nodeId: string, action?: string): Promise<ActiveHardRule[]> {
  return (await activeRules('hard'))
    .filter(({ rule }) => inScope(rule, workflowId, nodeId, action))
    .flatMap(({ rule, version }) => {
      const constraint = HardConstraintSchema.safeParse(version.constraint);
      return constraint.success
        ? [{ id: rule.id, version: version.version, scopeType: rule.scopeType, scopeRef: rule.scopeRef, constraint: constraint.data }]
        : [];
    })
    .sort((a, b) => SPECIFICITY[a.scopeType] - SPECIFICITY[b.scopeType]);
}

/**
 * Active soft rules for an AI node: company-wide, then this workflow, then
 * this step. All of them are injected; relevance filtering can come later,
 * when the rule count makes prompts too long.
 */
export async function softRulesFor(workflowId: string, nodeId: string): Promise<ActiveSoftRule[]> {
  return (await activeRules('soft'))
    .filter(({ rule, version }) => inScope(rule, workflowId, nodeId) && version.text)
    .map(({ rule, version }) => ({ id: rule.id, version: version.version, scopeType: rule.scopeType, text: version.text! }))
    .sort((a, b) => SPECIFICITY[a.scopeType] - SPECIFICITY[b.scopeType]);
}

/** Every `rules.<name>` a value refers to, in {{paths}} and in JSONLogic `var`s. */
function ruleNames(value: unknown): string[] {
  const names = templatePaths(value).filter((p) => p.startsWith('rules.')).map((p) => p.split('.')[1]!);
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object') {
      for (const [key, inner] of Object.entries(v)) {
        const path = key === 'var' ? (Array.isArray(inner) ? inner[0] : inner) : null;
        if (typeof path === 'string' && path.startsWith('rules.')) names.push(path.split('.')[1]!);
        walk(inner);
      }
    }
  };
  walk(value);
  return [...new Set(names)];
}

export interface RuleScope {
  rules: ActiveHardRule[];
  /** Named values, exposed to nodes as `rules.<name>`. */
  values: Record<string, string | number | boolean>;
  /** The value rules this node actually reads. */
  applied: RuleRefDto[];
  /** Names the node reads that no active rule defines. */
  missing: string[];
}

/**
 * The hard rules in force for a node. A node that reads a rule which does
 * not exist must not run: a missing limit is never treated as "no limit".
 */
export async function ruleScope(workflowId: string, node: WorkflowNode): Promise<RuleScope> {
  const active = await hardRulesFor(workflowId, node.id, node.type === 'action' ? node.action : undefined);
  const byName = new Map<string, ActiveHardRule>();
  for (const rule of active) if (rule.constraint.type === 'value') byName.set(rule.constraint.name, rule);

  const { id: _id, name: _name, type: _type, ...config } = node;
  const wanted = ruleNames(config);
  return {
    rules: active,
    values: Object.fromEntries([...byName].map(([name, rule]) => [name, (rule.constraint as { value: string | number | boolean }).value])),
    applied: wanted.flatMap((name) => (byName.has(name) ? [ruleRef(byName.get(name)!)] : [])),
    missing: wanted.filter((name) => !byName.has(name)),
  };
}

/* ---------- Listing ---------- */

async function currentWorkflows() {
  return db
    .select({ id: workflows.id, name: workflows.name, definition: workflowVersions.definition })
    .from(workflows)
    .leftJoin(workflowVersions, eq(workflowVersions.id, workflows.currentVersionId));
}

/** What a rule applies to, in words, such as: Purchase request, step “Tell the requester”. */
function scopeLabel(flows: Awaited<ReturnType<typeof currentWorkflows>>) {
  return (scopeType: ScopeType, scopeRef: string | null): string => {
    if (scopeType === 'global') return 'Whole company';
    if (scopeType === 'action') return 'The action “' + (actionNames.action(scopeRef ?? '') ?? scopeRef) + '”, in every workflow';
    const [workflowId, nodeId] = (scopeRef ?? '').split('/');
    const flow = flows.find((f) => f.id === workflowId);
    if (!flow) return 'A workflow that no longer exists';
    if (scopeType === 'workflow') return flow.name;
    const node = (flow.definition as WorkflowDefinition | null)?.nodes.find((n) => n.id === nodeId);
    return flow.name + ', step “' + (node?.name ?? nodeId) + '”';
  };
}

/** Loads the workflows once and returns a function that puts a rule's scope into words. */
export async function ruleScopeLabeller(): Promise<(scopeType: ScopeType, scopeRef: string | null) => string> {
  return scopeLabel(await currentWorkflows());
}

export async function listRules(): Promise<RuleDto[]> {
  const rows = await db
    .select({ rule: rules, version: ruleVersions, approver: users.name })
    .from(rules)
    .leftJoin(ruleVersions, eq(ruleVersions.id, rules.currentVersionId))
    .leftJoin(users, eq(users.id, ruleVersions.approvedBy));
  const flows = await currentWorkflows();
  const label = scopeLabel(flows);

  const stepNames = (scopeType: ScopeType, scopeRef: string | null): Record<string, string> => {
    if (scopeType !== 'workflow' && scopeType !== 'node') return {};
    const flow = flows.find((f) => f.id === (scopeRef ?? '').split('/')[0]);
    const nodes = (flow?.definition as WorkflowDefinition | null)?.nodes ?? [];
    return Object.fromEntries(nodes.map((n) => [n.id, n.name]));
  };

  return rows
    .map(({ rule, version, approver }) => {
      const constraint = HardConstraintSchema.safeParse(version?.constraint);
      return {
        id: rule.id,
        type: rule.type,
        scopeType: rule.scopeType,
        scopeRef: rule.scopeRef,
        scopeLabel: label(rule.scopeType, rule.scopeRef),
        workflowName:
          rule.scopeType === 'workflow' || rule.scopeType === 'node'
            ? (flows.find((f) => f.id === (rule.scopeRef ?? '').split('/')[0])?.name ?? null)
            : null,
        stepNames: stepNames(rule.scopeType, rule.scopeRef),
        status: rule.status,
        version: version?.version ?? 0,
        text: version?.text ?? null,
        constraint: constraint.success ? constraint.data : null,
        summary: constraint.success ? summariseConstraint(constraint.data, actionNames.action) : (version?.text ?? ''),
        origin: (rule.origin as RuleOrigin | null) ?? null,
        approvedBy: approver,
        createdAt: rule.createdAt.toISOString(),
      };
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/* ---------- Managing rules ---------- */

const SCOPE_WORDS: Record<ScopeType, string> = { global: 'company-wide', workflow: 'whole-workflow', node: 'single-step', action: 'single-action' };

function requireRuleApproval(auth: AuthContext, scopeType: ScopeType): void {
  if (!auth.permissions.rules.approve.includes(scopeType)) {
    throw new HttpError(403, 'None of your groups may approve ' + SCOPE_WORDS[scopeType] + ' rules.');
  }
}

/**
 * Create a rule that is active at once. It is written by a person who may
 * approve rules of that scope, so creating it is also approving it.
 */
async function createActiveRule(
  auth: AuthContext | null,
  type: 'hard' | 'soft',
  scope: { scopeType: ScopeType; scopeRef?: string },
  content: { text?: string; constraint?: HardConstraint },
): Promise<string> {
  if (auth) requireRuleApproval(auth, scope.scopeType);
  return db.transaction(async (tx) => {
    const [rule] = await tx
      .insert(rules)
      .values({ type, scopeType: scope.scopeType, scopeRef: scope.scopeRef ?? null, status: 'active' })
      .returning();
    const [version] = await tx
      .insert(ruleVersions)
      .values({ ruleId: rule!.id, version: 1, ...content, createdBy: auth?.user.id, approvedBy: auth?.user.id, approvedAt: new Date() })
      .returning();
    await tx.update(rules).set({ currentVersionId: version!.id }).where(eq(rules.id, rule!.id));
    await audit(tx, {
      actor: auth?.user ?? null,
      action: 'rule.created',
      object: 'rule:' + rule!.id,
      detail: { type, scope: scope.scopeType, scopeRef: scope.scopeRef ?? null, ...content },
    });
    return rule!.id;
  });
}

export async function createHardRule(auth: AuthContext | null, input: unknown): Promise<string> {
  const body = CreateHardRuleSchema.parse(input);
  return createActiveRule(auth, 'hard', body, { constraint: body.constraint });
}

export async function createSoftRule(auth: AuthContext | null, input: unknown): Promise<string> {
  const body = CreateSoftRuleSchema.parse(input);
  return createActiveRule(auth, 'soft', body, { text: body.text });
}

/** Change an active rule. The old version is kept; step runs record which version applied. */
export async function reviseRule(auth: AuthContext, ruleId: string, input: { text?: unknown; constraint?: unknown }): Promise<number> {
  return db.transaction(async (tx) => {
    const [rule] = await tx.select().from(rules).where(eq(rules.id, ruleId)).for('update');
    if (!rule || rule.status !== 'active') throw new HttpError(404, 'Rule not found.');
    requireRuleApproval(auth, rule.scopeType);
    const content =
      rule.type === 'hard'
        ? { constraint: HardConstraintSchema.parse(input.constraint) }
        : { text: CreateSoftRuleSchema.shape.text.parse(input.text) };
    const versions = await tx.select({ version: ruleVersions.version }).from(ruleVersions).where(eq(ruleVersions.ruleId, ruleId));
    const next = Math.max(0, ...versions.map((v) => v.version)) + 1;
    const [version] = await tx
      .insert(ruleVersions)
      .values({ ruleId, version: next, ...content, createdBy: auth.user.id, approvedBy: auth.user.id, approvedAt: new Date() })
      .returning();
    await tx.update(rules).set({ currentVersionId: version!.id }).where(eq(rules.id, ruleId));
    await audit(tx, { actor: auth.user, action: 'rule.revised', object: 'rule:' + ruleId, detail: { version: next, ...content } });
    return next;
  });
}

export async function retireRule(auth: AuthContext, ruleId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [rule] = await tx.select().from(rules).where(eq(rules.id, ruleId)).for('update');
    if (!rule) throw new HttpError(404, 'Rule not found.');
    requireRuleApproval(auth, rule.scopeType);
    await tx.update(rules).set({ status: 'retired' }).where(eq(rules.id, ruleId));
    await audit(tx, { actor: auth.user, action: 'rule.retired', object: 'rule:' + ruleId });
  });
}

/**
 * Accept a proposed rule, as drafted or with edited wording or scope. The
 * approver must be allowed to approve rules of the scope it ends up with.
 */
export async function approveRule(auth: AuthContext, ruleId: string, input: unknown): Promise<void> {
  const body = ApproveRuleSchema.parse(input);
  await db.transaction(async (tx) => {
    const [rule] = await tx.select().from(rules).where(eq(rules.id, ruleId)).for('update');
    if (!rule || rule.status !== 'proposed') throw new HttpError(409, 'This rule is not waiting for approval.');
    const origin = rule.origin as RuleOrigin | null;

    let scopeType = rule.scopeType;
    let scopeRef = rule.scopeRef;
    if (body.scope && body.scope !== rule.scopeType) {
      if (!origin) throw new HttpError(400, 'The scope of this rule cannot be changed.');
      scopeType = body.scope;
      scopeRef = body.scope === 'global' ? null : body.scope === 'workflow' ? origin.workflowId : origin.workflowId + '/' + origin.nodeId;
    }
    requireRuleApproval(auth, scopeType);

    const [current] = await tx.select().from(ruleVersions).where(eq(ruleVersions.id, rule.currentVersionId!));
    let versionId = current!.id;
    const edited = body.text !== undefined && body.text !== current!.text;
    if (edited) {
      // The approver's wording is a new version; the draft stays on record.
      const [next] = await tx
        .insert(ruleVersions)
        .values({ ruleId, version: current!.version + 1, text: body.text, createdBy: auth.user.id, approvedBy: auth.user.id, approvedAt: new Date() })
        .returning();
      versionId = next!.id;
    } else {
      await tx.update(ruleVersions).set({ approvedBy: auth.user.id, approvedAt: new Date() }).where(eq(ruleVersions.id, versionId));
    }
    await tx.update(rules).set({ status: 'active', scopeType, scopeRef, currentVersionId: versionId }).where(eq(rules.id, ruleId));
    await audit(tx, {
      actor: auth.user,
      action: 'rule.approved',
      object: 'rule:' + ruleId,
      detail: { scope: scopeType, scopeRef, edited, text: body.text ?? current!.text, fromJob: origin?.jobNumber ?? null },
    });
  });
}

export async function rejectRule(auth: AuthContext, ruleId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [rule] = await tx.select().from(rules).where(eq(rules.id, ruleId)).for('update');
    if (!rule || rule.status !== 'proposed') throw new HttpError(409, 'This rule is not waiting for approval.');
    requireRuleApproval(auth, rule.scopeType);
    await tx.update(rules).set({ status: 'rejected' }).where(eq(rules.id, ruleId));
    await audit(tx, { actor: auth.user, action: 'rule.rejected', object: 'rule:' + ruleId });
  });
}
