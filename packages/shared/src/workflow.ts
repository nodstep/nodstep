/**
 * Workflow definitions.
 *
 * One definition of the format, shared by the engine, the validator and the
 * UI. A workflow is a directed acyclic graph of nodes of exactly five types.
 * The set is deliberately closed.
 *
 * Parallel branches need no node type of their own. A node with several
 * edges for the same outcome starts every one of them. A node that several
 * branches lead to waits until each has arrived or can no longer arrive.
 */
import { z } from 'zod';

/* ---------- Building blocks ---------- */

/** A length of time. Fields add up. Working days skip Saturday and Sunday. */
export const DurationSchema = z
  .object({
    minutes: z.number().positive().optional(),
    hours: z.number().positive().optional(),
    days: z.number().positive().optional(),
    workingDays: z.number().int().positive().optional(),
  })
  .strict()
  .refine((d) => Object.values(d).some((v) => v !== undefined), 'Give at least one of minutes, hours, days, workingDays.');
export type Duration = z.infer<typeof DurationSchema>;

/**
 * Who acts on an approval or escalation: a group (stored under "role"), a
 * named user, the job's requester, or the requester's manager.
 *
 * "otherwise" names the group asked instead when nobody else can: the
 * requester has no manager, their manager may not approve this workflow, or
 * the group asked holds nobody but the requester.
 *
 * Up to 0.9.0 "direct_manager" was written "manager". That is still read, so a
 * workflow file saved then still loads, and always becomes "direct_manager".
 */
export const ActorSchema = z.union([
  z.object({ role: z.string().min(1), otherwise: z.string().min(1).optional() }).strict(),
  z.object({ user: z.string().email() }).strict(),
  z.object({ requester: z.literal(true) }).strict(),
  z.object({ direct_manager: z.literal(true), otherwise: z.string().min(1) }).strict(),
  z
    .object({ manager: z.literal(true), otherwise: z.string().min(1) })
    .strict()
    .meta({ deprecated: true, description: 'The old spelling of "direct_manager".' })
    .transform(({ otherwise }) => ({ direct_manager: true as const, otherwise })),
]);
export type Actor = z.infer<typeof ActorSchema>;

/** The groups an actor names: the group asked, and the "otherwise" group. */
export const actorGroups = (actor: Actor): string[] =>
  'role' in actor ? [actor.role, ...(actor.otherwise ? [actor.otherwise] : [])] : 'direct_manager' in actor ? [actor.otherwise] : [];

const JsonObject = z.record(z.string(), z.unknown());

const nodeBase = {
  /** Unique within the workflow. Used in paths such as {{nodes.extract.output.amount}}. */
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, 'Use lower-case letters, digits and underscores.'),
  /** Shown in the step list and the job timeline. */
  name: z.string().min(1),
};

/* ---------- The five node types ---------- */

/** One model call that extracts, classifies, judges or drafts. It calls no actions and has no loop. */
export const AiNodeSchema = z
  .object({
    ...nodeBase,
    type: z.literal('ai'),
    /** What the model should do, in natural language. */
    instruction: z.string().min(1),
    /** Named inputs taken from job context. Passed to the model as data. */
    input: JsonObject,
    /** JSON Schema of the result. Must describe an object. */
    outputSchema: JsonObject,
    /** "tier-1" to "tier-5": the model set for that tier under Settings. Left out: the default model. A model name still works. */
    model: z.string().optional(),
    maxTokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(1).optional(),
    /** Who decides when the model returns needs_human. Default: business managers. */
    escalateTo: ActorSchema.optional(),
    /** Give the model the PDFs and images attached to the email that started the job. */
    includeAttachments: z.boolean().optional(),
    /** Give the model the files earlier steps got from other systems, such as a PDF an action returned or a step downloaded. */
    includeFiles: z.boolean().optional(),
    /**
     * Give the model the files that came with the requester's reply to these wait steps, each named by its id.
     * A reply's files are read only by a step that names the wait step that received it.
     */
    includeReplyFiles: z.array(z.string().min(1)).min(1).max(10).optional(),
  })
  .strict();

/** The most items one action step may repeat for. A longer list fails the step before anything is called. */
export const MAX_FOR_EACH = 50;

/** A "forEach" value: exactly one path to an earlier node's result. */
const FOR_EACH = /^\{\{\s*nodes\.([a-z][a-z0-9_]*)(\.\w+)*\s*\}\}$/;

/** Whose credentials an action step acts with, when not the requester's. */
export const ActAsSchema = z
  .object({
    /** The id of an earlier approval step in approve mode: the person who approved it. */
    approverOf: z.string().min(1),
  })
  .strict();
export type ActAs = z.infer<typeof ActAsSchema>;

/**
 * One call to a named action, made by code through the gate. With "forEach",
 * one call for each item of a list an earlier node produced. This is the only
 * repetition a workflow has: the list is fixed before the step starts and is
 * at most MAX_FOR_EACH long, so the graph stays acyclic and every job ends.
 */
export const ActionNodeSchema = z
  .object({
    ...nodeBase,
    type: z.literal('action'),
    action: z.string().min(1),
    /** Action parameters, taken from job context. With "forEach", also from {{item}}. */
    params: JsonObject,
    /**
     * A path to a list, for example "{{nodes.lots.output.lots}}". The action is called once for each
     * item, in order, with the item at {{item}} (or {{item.<field>}}) in "params". The node's output
     * is { "count": <number of items>, "items": [<each call's result>] }.
     */
    forEach: z.string().regex(FOR_EACH, 'Give exactly one path to an earlier node, for example "{{nodes.find.output.lines}}".').optional(),
    /** Keep only these fields of the result in job context. */
    outputFields: z.array(z.string()).optional(),
    /**
     * Whose own key an action of another system uses. Left out: the requester's (for a scheduled
     * trigger, its owner). { "approverOf": "<approval id>" }: the person who approved that earlier
     * approval step, so the other system shows them as the one who acted. They need a key of their
     * own; without one the step stops, and the shared account is never used in their place.
     */
    actAs: ActAsSchema.optional(),
  })
  .strict();

/** A person approves, edits or rejects a result, or supplies missing input. */
export const ApprovalNodeSchema = z
  .object({
    ...nodeBase,
    type: z.literal('approval'),
    approver: ActorSchema,
    mode: z.enum(['approve', 'provide_input']),
    /** The question put to the approver. May contain {{paths}}. */
    title: z.string().min(1),
    /** What to show the approver. */
    show: z.array(z.object({ label: z.string(), value: z.unknown() }).strict()).default([]),
    /** Approve mode: a path to the object the approver may edit, e.g. "{{nodes.draft.output}}". */
    editable: z.string().optional(),
    /** Provide-input mode: JSON Schema of the fields to collect. */
    inputSchema: JsonObject.optional(),
    remindAfter: DurationSchema.optional(),
    /** After this long, follow the "timeout" edge, or hand over to `escalateTo`. */
    timeoutAfter: DurationSchema.optional(),
    escalateTo: ActorSchema.optional(),
    /** High-risk: must be decided in the web UI, never by email reply. */
    uiOnly: z.boolean().optional(),
    /** The requester may decide this step themselves when they are among the people asked. Off unless set. */
    requesterMayDecide: z.boolean().optional(),
  })
  .strict();

/** Code chooses the next branch from a JSONLogic expression over job context. */
export const ConditionNodeSchema = z
  .object({
    ...nodeBase,
    type: z.literal('condition'),
    /** JSONLogic. A boolean result selects the "true" or "false" edge; a string selects the edge of that name. */
    expression: z.unknown(),
  })
  .strict();

/** Pause until a time has passed or an event arrives. */
export const WaitNodeSchema = z
  .object({
    ...nodeBase,
    type: z.literal('wait'),
    /** Wait this long, then continue. */
    duration: DurationSchema.optional(),
    /** Or wait for this event, for example "reply". */
    event: z.string().min(1).optional(),
    /** With `event`: give up after this long and follow the "timeout" edge. */
    timeoutAfter: DurationSchema.optional(),
  })
  .strict();

export const NodeSchema = z.discriminatedUnion('type', [
  AiNodeSchema,
  ActionNodeSchema,
  ApprovalNodeSchema,
  ConditionNodeSchema,
  WaitNodeSchema,
]);

export const EdgeSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    /**
     * The outcome this edge follows. Omit for the default edge.
     * condition: "true", "false" or a custom value. approval: "approved",
     * "rejected", "timeout". wait: "event", "timeout".
     *
     * Several edges with the same `when` (or several default edges) from one
     * node are parallel branches: the job continues on all of them.
     */
    when: z.string().min(1).optional(),
  })
  .strict();

export const WorkflowDefinitionSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** Id of the first node. */
    start: z.string(),
    nodes: z.array(NodeSchema).min(1),
    edges: z.array(EdgeSchema),
  })
  .strict();

export type AiNode = z.infer<typeof AiNodeSchema>;
export type ActionNode = z.infer<typeof ActionNodeSchema>;
export type ApprovalNode = z.infer<typeof ApprovalNodeSchema>;
export type ConditionNode = z.infer<typeof ConditionNodeSchema>;
export type WaitNode = z.infer<typeof WaitNodeSchema>;
export type WorkflowNode = z.infer<typeof NodeSchema>;
export type NodeType = WorkflowNode['type'];
export type WorkflowEdge = z.infer<typeof EdgeSchema>;
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/** A workflow as written in a JSON file. */
export const WorkflowFileSchema = z
  .object({
    name: z.string().min(1).max(120),
    description: z.string().default(''),
    /** Example requests, shown to the allocator. */
    triggerExamples: z.array(z.string()).default([]),
    definition: WorkflowDefinitionSchema,
  })
  .strict();
export type WorkflowFile = z.infer<typeof WorkflowFileSchema>;

/** The published JSON Schema of a workflow file. */
export function workflowJsonSchema(): unknown {
  return z.toJSONSchema(WorkflowFileSchema, { io: 'input', unrepresentable: 'any' });
}

/* ---------- Path expressions ---------- */

const TEMPLATE = /\{\{([^{}]+)\}\}/g;
const PATH = /^[A-Za-z_][\w]*(\.[\w]+)*$/;
const ROOTS = ['trigger', 'requester', 'job', 'nodes', 'rules'];

/** Every path used in {{...}} expressions anywhere inside a value. "a ?? b" yields both. */
export function templatePaths(value: unknown): string[] {
  if (typeof value === 'string') {
    return [...value.matchAll(TEMPLATE)].flatMap((m) => m[1]!.split('??').map((p) => p.trim()));
  }
  if (Array.isArray(value)) return value.flatMap(templatePaths);
  if (value && typeof value === 'object') return Object.values(value).flatMap(templatePaths);
  return [];
}

function getPath(root: unknown, path: string): unknown {
  let current = root;
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function evaluate(expression: string, context: unknown): unknown {
  for (const path of expression.split('??')) {
    const value = getPath(context, path.trim());
    if (value !== undefined && value !== null) return value;
  }
  return null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isoDate = (year: string, month: string, day: string, whole: string): string =>
  Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= 31 ? Number(day) + ' ' + MONTHS[Number(month) - 1] + ' ' + year : whole;

/**
 * Dates as the AI gives them, "2026-11-19", the way people read them: "19 Nov 2026",
 * also inside text such as "2026-12-07 to 2026-12-11". Anything else is returned as it is.
 */
export function readableDate(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value.replace(/(?<![\d-])(\d{4})-(\d{2})-(\d{2})(?![\d:T-])/g, (whole, y: string, m: string, d: string) => isoDate(y, m, d, whole));
}

/** Text cut to at most `max` characters at a word, with "…" when anything was cut. */
export function clip(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '') + '…';
}

/**
 * Whether a template expression gives an amount of money, which reads with
 * thousands separators: a rule's value, or a field named like an amount
 * ("amount", "total", "price", "cost"). Other numbers, which may be
 * references or years, are left as they are.
 */
export function readsAsAmount(expression: string): boolean {
  return expression.split('??').some((part) => {
    const path = part.trim();
    return path.startsWith('rules.') || /(^|[._])(amount|total|subtotal|price|cost)$/i.test(path);
  });
}

/**
 * Replace {{path}} expressions with values from job context. A string that is
 * exactly one expression keeps the value's type; otherwise values are
 * inserted as text, an amount with thousands separators. A missing
 * path gives null. "{{a ?? b}}" takes the first path that has a value.
 */
export function resolveTemplates(value: unknown, context: unknown): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\{\{([^{}]+)\}\}$/);
    if (whole) return evaluate(whole[1]!, context);
    return value.replace(TEMPLATE, (_, expression: string) => {
      const v = evaluate(expression, context);
      // An amount reads as on the Rules page, "1,000".
      if (typeof v === 'number' && readsAsAmount(expression)) return v.toLocaleString('en');
      return v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplates(v, context));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveTemplates(v, context)]));
  }
  return value;
}

/* ---------- Validation ---------- */

export interface ActionInfo {
  class: 'read' | 'write';
  /** Calls another system with a person's key: an action of a connector, or "download_file". Only these can act as an approver. */
  usesKeys?: boolean;
}

/** Outcomes that an edge may name, per node type. Null: any value. */
const ALLOWED_WHEN: Record<NodeType, string[] | null> = {
  ai: [],
  action: [],
  approval: ['approved', 'rejected', 'timeout'],
  condition: null,
  wait: ['event', 'timeout'],
};

/**
 * Check a definition beyond its shape: the graph, the edges, the paths and
 * the actions. Returns a list of problems; empty means valid. Pass `actions` to
 * also check action names and that every write is preceded by an approval.
 */
/** The nodes of a definition, its edges by source, and walks over it. The definition is assumed to be valid. */
function graphOf(def: WorkflowDefinition) {
  const nodes = new Map(def.nodes.map((n) => [n.id, n] as const));
  const out = new Map<string, WorkflowEdge[]>();
  for (const edge of def.edges) out.set(edge.from, [...(out.get(edge.from) ?? []), edge]);
  const reachableFrom = (from: string, follow: (node: WorkflowNode, edge: WorkflowEdge) => boolean = () => true) => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length) {
      const id = queue.pop()!;
      for (const edge of out.get(id) ?? []) {
        if (!seen.has(edge.to) && follow(nodes.get(id)!, edge)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return seen;
  };
  const ancestors = new Map<string, Set<string>>();
  for (const id of nodes.keys()) {
    for (const descendant of reachableFrom(id)) {
      if (descendant !== id) ancestors.set(descendant, (ancestors.get(descendant) ?? new Set()).add(id));
    }
  }
  return { nodes, out, reachableFrom, ancestors };
}

/** Whether a step on the way passes an approval only when it is approved. */
const notThroughApproval = (node: WorkflowNode, edge: WorkflowEdge) => !(node.type === 'approval' && node.mode === 'approve' && (!edge.when || edge.when === 'approved'));

/** The nodes that always run before this one, on every path that reaches it or on some. */
export function ancestorsOf(def: WorkflowDefinition, nodeId: string): Set<string> {
  return graphOf(def).ancestors.get(nodeId) ?? new Set();
}

/**
 * The write actions an approval leads to: reached from it by its "approved"
 * edge without passing another approval. What the approver agrees to.
 */
export function writesAfterApproval(def: WorkflowDefinition, approvalId: string, actions: Record<string, ActionInfo>): ActionNode[] {
  const { nodes, out, reachableFrom } = graphOf(def);
  const firsts = (out.get(approvalId) ?? []).filter((e) => !e.when || e.when === 'approved').map((e) => e.to);
  const seen = new Set<string>();
  for (const first of firsts) for (const id of reachableFrom(first, notThroughApproval)) seen.add(id);
  return [...seen]
    .map((id) => nodes.get(id)!)
    .filter((n): n is ActionNode => n.type === 'action' && actions[n.action]?.class === 'write');
}

/** The action steps that act as the person who approves this approval step. */
export function actingAsApproverOf(def: WorkflowDefinition, approvalId: string): ActionNode[] {
  return def.nodes.filter((n): n is ActionNode => n.type === 'action' && n.actAs?.approverOf === approvalId);
}

/**
 * Read wide, act narrow: every write action needs an approved approval before
 * it, after every AI step and wait, and after the list it repeats over. Checked
 * when a workflow is published, and again by the action gate when a write runs,
 * because an action's class can change after publishing.
 */
export function writeApprovalIssues(def: WorkflowDefinition, actions: Record<string, ActionInfo>): { node: string; issue: string }[] {
  const { nodes, reachableFrom, ancestors } = graphOf(def);
  const found: { node: string; issue: string }[] = [];
  const flag = (node: string, issue: string) => found.push({ node, issue });

  const isWrite = (node: WorkflowNode) => node.type === 'action' && actions[node.action]?.class === 'write';
  const withoutApproval = reachableFrom(def.start, notThroughApproval);
  const flagged = new Set<string>();
  for (const node of def.nodes) {
    if (node.type === 'action' && isWrite(node) && withoutApproval.has(node.id)) {
      flagged.add(node.id);
      flag(node.id, `Node "${node.id}": the write action "${node.action}" can be reached without an approval. Put an approval node before it on every path.`);
    }
  }
  // An approval covers what the approver saw. An AI step or a wait for a reply after it brings in
  // something new, which could change what is sent, so another approval must come between.
  for (const source of def.nodes) {
    if (source.type !== 'ai' && source.type !== 'wait') continue;
    for (const id of reachableFrom(source.id, notThroughApproval)) {
      const node = nodes.get(id)!;
      if (id === source.id || flagged.has(id) || node.type !== 'action' || !isWrite(node)) continue;
      flagged.add(id);
      const step = source.type === 'ai' ? 'the AI step' : 'the wait';
      flag(id, `Node "${id}": the write action "${node.action}" can run after ${step} "${source.id}" with no approval between them, so nobody approves what it brings in. Put an approval node after "${source.id}".`);
    }
  }
  // A repeated write is approved as a whole list: the list must exist before an approval that comes
  // before the action (or be what that approval's approver edited), so the approver can be shown it.
  for (const node of def.nodes) {
    if (node.type !== 'action' || !node.forEach || !isWrite(node) || flagged.has(node.id)) continue;
    const source = node.forEach.match(FOR_EACH)![1]!;
    const before = ancestors.get(node.id) ?? new Set<string>();
    const approved = [...before].some((id) => {
      const other = nodes.get(id)!;
      return other.type === 'approval' && other.mode === 'approve' && (id === source || ancestors.get(id)?.has(source));
    });
    if (before.has(source) && !approved) {
      flag(node.id, `Node "${node.id}": the write action "${node.action}" is repeated for each item of the list from "${source}", but no approval comes after "${source}" and before it, so nobody approves the list. Put an approval node that shows the list between them.`);
    }
  }
  return found;
}

export function validateWorkflow(def: WorkflowDefinition, actions?: Record<string, ActionInfo>): string[] {
  const issues: string[] = [];
  const nodes = new Map<string, WorkflowNode>();
  for (const node of def.nodes) {
    if (nodes.has(node.id)) issues.push(`Node id "${node.id}" is used more than once.`);
    nodes.set(node.id, node);
  }
  if (!nodes.has(def.start)) issues.push(`Start node "${def.start}" does not exist.`);

  const out = new Map<string, WorkflowEdge[]>();
  for (const edge of def.edges) {
    if (!nodes.has(edge.from)) issues.push(`Edge from unknown node "${edge.from}".`);
    if (!nodes.has(edge.to)) issues.push(`Edge to unknown node "${edge.to}".`);
    out.set(edge.from, [...(out.get(edge.from) ?? []), edge]);
  }
  if (issues.length) return issues;

  // Acyclic: depth-first search with a "visiting" mark.
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 'done') return true;
    if (state.get(id) === 'visiting') return false;
    state.set(id, 'visiting');
    for (const edge of out.get(id) ?? []) if (!visit(edge.to)) return false;
    state.set(id, 'done');
    return true;
  };
  for (const id of nodes.keys()) {
    if (!visit(id)) {
      issues.push(`The graph has a cycle through "${id}". Workflows must be acyclic.`);
      return issues;
    }
  }

  const reachableFrom = (from: string, follow: (node: WorkflowNode, edge: WorkflowEdge) => boolean = () => true) => {
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length) {
      const id = queue.pop()!;
      for (const edge of out.get(id) ?? []) {
        if (!seen.has(edge.to) && follow(nodes.get(id)!, edge)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return seen;
  };

  const reachable = reachableFrom(def.start);
  for (const id of nodes.keys()) {
    if (!reachable.has(id)) issues.push(`Node "${id}" cannot be reached from the start node.`);
  }

  // Ancestors of each node, for checking {{nodes.x...}} paths.
  const ancestors = new Map<string, Set<string>>();
  for (const id of nodes.keys()) {
    for (const descendant of reachableFrom(id)) {
      if (descendant !== id) ancestors.set(descendant, (ancestors.get(descendant) ?? new Set()).add(id));
    }
  }

  for (const node of def.nodes) {
    const edges = out.get(node.id) ?? [];
    const label = `Node "${node.id}"`;

    // Edges.
    // Several edges for one outcome are parallel branches, but each must lead somewhere different.
    const targets = edges.map((e) => (e.when ?? '') + '>' + e.to);
    for (const target of new Set(targets)) {
      if (targets.filter((t) => t === target).length > 1) issues.push(`${label} has the same edge to "${target.split('>')[1]}" more than once.`);
    }
    const allowed = ALLOWED_WHEN[node.type];
    for (const edge of edges) {
      if (edge.when && allowed && !allowed.includes(edge.when)) {
        issues.push(
          allowed.length
            ? `${label}: a ${node.type} node cannot have a "${edge.when}" edge. Allowed: ${allowed.join(', ')}.`
            : `${label}: a ${node.type} node has no outcomes to choose between, so its edges cannot have "when".`,
        );
      }
    }
    const hasTimeoutEdge = edges.some((e) => e.when === 'timeout');

    // Per-type rules.
    if (node.type === 'ai' && node.outputSchema.type !== 'object') {
      issues.push(`${label}: outputSchema must describe an object ("type": "object").`);
    }
    // Files of a reply: only of a wait step for a reply that comes before this step.
    if (node.type === 'ai' && node.includeReplyFiles) {
      for (const ref of node.includeReplyFiles) {
        const wait = nodes.get(ref);
        if (!wait) issues.push(`${label}: "includeReplyFiles" names "${ref}", which is not a step of this workflow.`);
        else if (wait.type !== 'wait' || wait.event !== 'reply') issues.push(`${label}: "includeReplyFiles" names "${ref}", which is not a wait step for a reply ("event": "reply").`);
        else if (!ancestors.get(node.id)?.has(ref)) issues.push(`${label}: "includeReplyFiles" names "${ref}", which does not come before this step.`);
      }
    }
    if (node.type === 'condition' && edges.length === 0) issues.push(`${label}: a condition needs at least one edge.`);
    if (node.type === 'approval') {
      if (node.mode === 'provide_input' && !node.inputSchema) issues.push(`${label}: provide_input mode needs inputSchema.`);
      if (node.mode === 'provide_input' && edges.some((e) => e.when === 'approved' || e.when === 'rejected')) {
        issues.push(`${label}: provide_input mode has no "approved" or "rejected" outcome.`);
      }
      if (node.mode === 'approve' && node.inputSchema) issues.push(`${label}: inputSchema is only for provide_input mode.`);
      if (hasTimeoutEdge && !node.timeoutAfter) issues.push(`${label}: a "timeout" edge needs timeoutAfter.`);
    }
    if (node.type === 'wait') {
      if (Boolean(node.duration) === Boolean(node.event)) issues.push(`${label}: give exactly one of duration or event.`);
      if (node.timeoutAfter && !node.event) issues.push(`${label}: timeoutAfter is only for waiting on an event.`);
      if (hasTimeoutEdge && !node.timeoutAfter) issues.push(`${label}: a "timeout" edge needs timeoutAfter.`);
      if (node.duration && edges.some((e) => e.when)) issues.push(`${label}: a timed wait has no outcomes to choose between, so its edges cannot have "when".`);
    }

    // Paths.
    const { id: _id, name: _name, type: _type, ...config } = node;
    // {{item}} is the current item of a "forEach" list, and only the action's params may read it.
    const repeats = node.type === 'action' && node.forEach !== undefined;
    const itemPaths = new Set(repeats ? templatePaths(node.params).filter((p) => p === 'item' || p.startsWith('item.')) : []);
    if (repeats && itemPaths.size === 0) {
      issues.push(`${label}: "forEach" repeats the action for each item of a list, so "params" must use {{item}} or {{item.<field>}}. Without it every call would be the same.`);
    }
    for (const path of new Set(templatePaths(config))) {
      if (!PATH.test(path)) {
        issues.push(`${label}: "{{${path}}}" is not a valid path.`);
        continue;
      }
      if (itemPaths.has(path)) continue;
      const [root, ref] = path.split('.');
      if (root === 'item') {
        issues.push(`${label}: "{{${path}}}" can only be used in the "params" of an action node that has "forEach".`);
      } else if (!ROOTS.includes(root!)) {
        issues.push(`${label}: "{{${path}}}" must start with ${ROOTS.join(', ')}.`);
      } else if (root === 'nodes') {
        if (!ref || !nodes.has(ref)) issues.push(`${label}: "{{${path}}}" refers to an unknown node.`);
        else if (!ancestors.get(node.id)?.has(ref)) issues.push(`${label}: "{{${path}}}" refers to node "${ref}", which does not run before it.`);
      }
    }

    // Actions.
    if (node.type === 'action' && actions) {
      const action = actions[node.action];
      if (!action) issues.push(`${label}: unknown action "${node.action}".`);
      else if (node.actAs && !action.usesKeys) {
        issues.push(`${label}: "${node.action}" uses nobody's key, so it cannot act as an approver. Only actions of another system and "download_file" can. Remove "actAs".`);
      }
    }

    // Acting as an approver: the person who approved an earlier approval, on every path to this step.
    if (node.type === 'action' && node.actAs) {
      const ref = node.actAs.approverOf;
      const approval = nodes.get(ref);
      if (!approval) {
        issues.push(`${label}: "actAs" names "${ref}", which is not a step of this workflow.`);
      } else if (approval.type !== 'approval' || approval.mode !== 'approve') {
        issues.push(`${label}: "actAs" names "${ref}", which is not an approval step that asks for a decision (mode "approve"). A step can only act as the person who approved one.`);
      } else if (reachableFrom(def.start, (n) => n.id !== ref).has(node.id)) {
        issues.push(`${label}: it acts as the approver of "${ref}", but it can be reached without passing "${ref}". Every path to it must pass that approval.`);
      } else if (reachableFrom(def.start, (n, e) => n.id !== ref || e.when === 'rejected' || e.when === 'timeout').has(node.id)) {
        issues.push(`${label}: it acts as the approver of "${ref}", but it can be reached when "${ref}" is rejected or times out, and then nobody approved it. Reach it only by the "approved" edge.`);
      }
    }
  }

  // Read wide, act narrow: a write action must not be reachable without passing an approved approval node.
  if (actions) issues.push(...writeApprovalIssues(def, actions).map((i) => i.issue));

  return issues;
}

/** Parse and fully validate a workflow file. Throws an Error listing every problem. */
export function parseWorkflowFile(input: unknown, actions?: Record<string, ActionInfo>): WorkflowFile {
  const parsed = WorkflowFileSchema.safeParse(input);
  if (!parsed.success) {
    throw new WorkflowInvalidError(parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`));
  }
  const issues = validateWorkflow(parsed.data.definition, actions);
  if (issues.length) throw new WorkflowInvalidError(issues);
  return parsed.data;
}

export class WorkflowInvalidError extends Error {
  constructor(public readonly issues: string[]) {
    super(`The workflow is not valid:\n- ${issues.join('\n- ')}`);
    this.name = 'WorkflowInvalidError';
  }
}

/**
 * The edges to follow for an outcome. More than one means parallel branches:
 * the job continues on every one of them. None means this path ends here.
 */
export function nextEdges(def: WorkflowDefinition, nodeId: string, outcome: string | null): WorkflowEdge[] {
  const edges = def.edges.filter((e) => e.from === nodeId);
  const named = outcome ? edges.filter((e) => e.when === outcome) : [];
  if (named.length) return named;
  // A rejection or a timeout never falls through to the default edges.
  if (outcome === 'rejected' || outcome === 'timeout') return [];
  return edges.filter((e) => !e.when);
}

/** The first edge to follow for an outcome, or null when the path ends here. */
export function nextEdge(def: WorkflowDefinition, nodeId: string, outcome: string | null): WorkflowEdge | null {
  return nextEdges(def, nodeId, outcome)[0] ?? null;
}

/* ---------- Where a job is ---------- */

export interface Progress {
  /** Nodes the job is at now, in the order they are written. More than one: parallel branches. */
  active: string[];
  /** Nodes the job will never run, because no path that was taken leads to them. */
  skipped: string[];
}

/**
 * Work out where a job is from the nodes it has finished. Nothing else is
 * stored: the same finished nodes always give the same answer.
 *
 * A node runs once every edge into it is settled, and at least one was
 * followed. An edge is settled when its source has finished (followed or
 * not, depending on the outcome) or will never run. So a node after a
 * condition runs as soon as the chosen branch reaches it, and a node that
 * joins parallel branches waits for all of them.
 */
export function progress(def: WorkflowDefinition, done: Record<string, { outcome: string | null }>): Progress {
  type State = 'done' | 'active' | 'blocked' | 'skipped';
  const into = new Map<string, WorkflowEdge[]>();
  for (const edge of def.edges) into.set(edge.to, [...(into.get(edge.to) ?? []), edge]);
  const states = new Map<string, State>();
  const stateOf = (id: string): State => {
    const known = states.get(id);
    if (known) return known;
    // Marked first, so a cycle (an invalid definition) cannot recurse for ever.
    states.set(id, 'blocked');
    let state: State;
    if (done[id]) state = 'done';
    else if (id === def.start) state = 'active';
    else {
      let followed = false;
      let unsettled = false;
      for (const edge of into.get(id) ?? []) {
        const source = stateOf(edge.from);
        if (source === 'done') followed ||= nextEdges(def, edge.from, done[edge.from]!.outcome).includes(edge);
        else if (source !== 'skipped') unsettled = true;
      }
      state = unsettled ? 'blocked' : followed ? 'active' : 'skipped';
    }
    states.set(id, state);
    return state;
  };
  const ids = def.nodes.map((n) => n.id);
  return { active: ids.filter((id) => stateOf(id) === 'active'), skipped: ids.filter((id) => stateOf(id) === 'skipped') };
}
