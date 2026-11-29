/**
 * Rules.
 *
 * A hard rule is a declarative constraint that code enforces; the model
 * cannot bypass it. A soft rule is guidance injected into AI prompts.
 */
import { z } from 'zod';

const RuleScopeSchema = z.enum(['global', 'workflow', 'node', 'action']);
type RuleScopeType = z.infer<typeof RuleScopeSchema>;

/**
 * What a hard rule can say:
 *
 * - `value`: a named company constant, such as a spending limit or the
 *   accounts address. Condition nodes and node parameters read it as
 *   `rules.<name>`.
 * - `check`: a JSONLogic expression that must be true whenever an action is
 *   called in the rule's scope. It sees `params` (the action's parameters),
 *   `action`, `trigger`, `requester`, `nodes` and `rules`.
 * - `auto_execute`: lets one write action run without an approval in the
 *   workflow the rule is scoped to.
 */
export const HardConstraintSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('value'),
      name: z.string().regex(/^[a-z][a-z0-9_]*$/, 'Use lower-case letters, digits and underscores.'),
      value: z.union([z.string(), z.number(), z.boolean()]),
    })
    .strict(),
  z
    .object({
      type: z.literal('check'),
      /** One JSONLogic expression, such as {"<=": [{"var": "params.amount"}, 5000]}. */
      expression: z
        .record(z.string(), z.unknown())
        .refine((e) => Object.keys(e).length === 1, 'The test must be one JSONLogic expression, such as {"<=": [{"var": "params.amount"}, 5000]}.'),
      /** Shown when the check blocks an action. */
      message: z.string().min(1),
    })
    .strict(),
  z.object({ type: z.literal('auto_execute'), action: z.string().min(1) }).strict(),
]);
export type HardConstraint = z.infer<typeof HardConstraintSchema>;

const scoped = {
  scopeType: RuleScopeSchema,
  /** A workflow id, "<workflow id>/<node id>" or an action name. Omit for global scope. */
  scopeRef: z.string().min(1).optional(),
};
const scopeRefMatches = (r: { scopeType: RuleScopeType; scopeRef?: string }) => (r.scopeType === 'global') === (r.scopeRef === undefined);

export const CreateHardRuleSchema = z
  .object({ ...scoped, constraint: HardConstraintSchema })
  .strict()
  .refine(scopeRefMatches, 'Give scopeRef for every scope except global.')
  .refine((r) => r.constraint.type !== 'auto_execute' || r.scopeType === 'workflow', 'An auto_execute rule must be scoped to one workflow.');

const RuleText = z.string().trim().min(3).max(2000);

/** A soft rule is guidance for AI steps, so it applies to the company, a workflow or one step. */
export const CreateSoftRuleSchema = z
  .object({ ...scoped, scopeType: z.enum(['global', 'workflow', 'node']), text: RuleText })
  .strict()
  .refine(scopeRefMatches, 'Give scopeRef for every scope except global.');

/** Approving a proposed rule, optionally with edited wording or a wider or narrower scope. */
export const ApproveRuleSchema = z.object({ text: RuleText.optional(), scope: z.enum(['global', 'workflow', 'node']).optional() }).strict();

/** Where a proposed rule came from. */
export interface RuleOrigin {
  jobId: string;
  jobNumber: number;
  workflowId: string;
  workflowName: string;
  nodeId: string;
  nodeName: string;
  /** What the AI asked. */
  question: string;
  /** What the person decided. */
  decision: string;
  decidedBy: string;
  /** Existing rules the proposal may contradict. */
  conflicts: { ruleId: string; summary: string; explanation: string }[];
}

export interface RuleDto {
  id: string;
  type: 'soft' | 'hard';
  scopeType: RuleScopeType;
  scopeRef: string | null;
  /** The scope in words, for example "Reply drafting, step Draft the reply". */
  scopeLabel: string;
  /** The workflow the rule is scoped to, or null for company-wide and action rules. */
  workflowName: string | null;
  /** Step names by id, for the workflow the rule is scoped to (empty for company-wide and action rules). */
  stepNames: Record<string, string>;
  status: 'proposed' | 'active' | 'retired' | 'rejected';
  version: number;
  /** Soft rules. */
  text: string | null;
  /** Hard rules. */
  constraint: HardConstraint | null;
  /** One line describing the rule, for lists and the job timeline. */
  summary: string;
  /** Set when the rule was drafted from a person's decision on an AI question. */
  origin: RuleOrigin | null;
  approvedBy: string | null;
  createdAt: string;
}

/** A rule as recorded on a step run: which rule, which version, and what it said. */
export interface RuleRefDto {
  id: string;
  version: number;
  summary: string;
  /** Which kind of rule; missing on steps recorded before it was kept. A check's summary is its failure message. */
  kind?: HardConstraint['type'];
}

/**
 * A rule's summary as people read it: "purchase_approval_limit = 1000"
 * becomes "Purchase approval limit: 1,000". Other summaries are already words.
 */
export function ruleTitle(summary: string): string {
  const value = /^([a-z][a-z0-9_]*) = (.*)$/.exec(summary);
  if (!value) return summary;
  const name = value[1]!.replace(/_/g, ' ');
  const amount = /^-?\d+(\.\d+)?$/.test(value[2]!) ? Number(value[2]).toLocaleString('en') : value[2]!;
  return name.charAt(0).toUpperCase() + name.slice(1) + ': ' + amount;
}

/** The kind of a rule, in words. */
export const ruleKindLabel = (type: 'soft' | 'hard'): string => (type === 'soft' ? 'Guidance for the AI' : 'Enforced by code');

/** A rule's kind in the words of the Rules page's introduction, which names four. */
export function ruleKind(type: 'soft' | 'hard', constraint: HardConstraint | null): string {
  if (type === 'soft') return 'Guidance for the AI';
  switch (constraint?.type) {
    case 'value':
      return 'Limit or value';
    case 'check':
      return 'Check';
    case 'auto_execute':
      return 'Runs without approval';
    default:
      return 'Enforced by code';
  }
}

/** `actionTitle` gives an action's plain name, such as "Email people outside the company" for send_email. */
export function summariseConstraint(constraint: HardConstraint, actionTitle?: (name: string) => string | undefined): string {
  switch (constraint.type) {
    case 'value':
      return constraint.name + ' = ' + String(constraint.value);
    case 'check':
      return constraint.message;
    case 'auto_execute':
      return '"' + (actionTitle?.(constraint.action) ?? constraint.action) + '" may run without an approval';
  }
}
