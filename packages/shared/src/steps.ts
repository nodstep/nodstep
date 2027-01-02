/**
 * Workflows as people review them:
 * a numbered step list and a diff between two versions. People review
 * results, not graphs.
 */
import { describeLogic, describeTemplate, fieldName } from './explain';
import { roleLabel } from './index';
import type { Actor, NodeType, WorkflowDefinition, WorkflowNode } from './workflow';

export interface StepLine {
  number: number;
  id: string;
  type: NodeType;
  name: string;
  /** What the step does, in a sentence. */
  detail: string;
  /** Where the job goes next, for example "step 3" or "Approved: step 5 · Rejected: the job ends". */
  next: string;
  /** For a step that joins parallel branches: the steps it waits for, for example "3 and 4". */
  after?: string;
  /** The step exactly as the engine runs it. */
  node: WorkflowNode;
}

/** A group as people know it: "the Manager group", not its internal name. */
const groupName = (name: string) => 'the ' + roleLabel(name) + ' group';
const actorLabel = (actor: Actor): string =>
  'requester' in actor
    ? 'the requester'
    : 'direct_manager' in actor
      ? "the requester's manager (otherwise " + groupName(actor.otherwise) + ')'
      : 'role' in actor
        ? groupName(actor.role) + (actor.otherwise ? ' (otherwise ' + groupName(actor.otherwise) + ')' : '')
        : actor.user;

const clip = (text: string, max = 160) => (text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text);

/** Names a step list may use in place of code names. */
export interface StepListNames {
  /** The plain name of an action, such as "Email people inside the company" for notify_internal. */
  action?: (name: string) => string | undefined;
}

function detail(node: WorkflowNode, stepName: (id: string) => string | undefined, names: StepListNames): string {
  switch (node.type) {
    case 'ai':
      return 'AI: ' + clip(node.instruction);
    case 'action': {
      // Who an email goes to and its subject, where the definition says them plainly; worked-out values are left to Details.
      const params = (node.params ?? {}) as Record<string, unknown>;
      const plain = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && !v.includes('{{');
      const to = params.to === '{{requester.email}}' ? 'the requester' : plain(params.to) ? params.to : '';
      return (
        'Action: ' +
        (names.action?.(node.action) ?? node.action) +
        (node.forEach ? ', once for each item of a list' : '') +
        (to ? ', to ' + to : '') +
        (plain(params.subject) ? ': “' + clip(params.subject, 80) + '”' : '') +
        (node.actAs ? ', as the person who approved ' + (stepName(node.actAs.approverOf) ?? '“' + node.actAs.approverOf + '”') : '')
      );
    }
    case 'approval':
      return (
        (node.mode === 'approve' ? 'Approval by ' : 'Information from ') + actorLabel(node.approver) + ': ' + clip(describeTemplate(node.title, { step: stepName }), 140)
      );
    case 'condition':
      return 'Code decides, not the AI: ' + clip(describeLogic(node.expression, { step: stepName }), 140);
    case 'wait':
      return node.duration ? 'Waits for a set time' : 'Waits for: ' + node.event;
  }
}

/** Nodes in the order a job meets them: depth-first from the start, following edges as written. */
function order(def: WorkflowDefinition): WorkflowNode[] {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: WorkflowNode[] = [];
  // A node is listed only after every node that leads to it, so merges read naturally.
  const incoming = new Map<string, number>();
  for (const edge of def.edges) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  const queue = [def.start];
  while (queue.length) {
    const id = queue.shift()!;
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    out.push(node);
    for (const edge of def.edges.filter((e) => e.from === id)) {
      incoming.set(edge.to, (incoming.get(edge.to) ?? 1) - 1);
      if ((incoming.get(edge.to) ?? 0) <= 0) queue.push(edge.to);
    }
  }
  // Anything not reached (an invalid definition) still appears, at the end.
  for (const node of def.nodes) if (!seen.has(node.id)) out.push(node);
  return out;
}

const listed = (items: string[]) => (items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1));

/**
 * The steps that join parallel branches, each with the steps it waits for.
 * A step joins when two branches of one fork both lead to it and it is the
 * first place they meet.
 */
function joins(def: WorkflowDefinition): Map<string, string[]> {
  const reach = (from: string) => {
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length) {
      const id = queue.pop()!;
      for (const edge of def.edges) {
        if (edge.from === id && !seen.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    return seen;
  };
  const result = new Map<string, string[]>();
  for (const node of def.nodes) {
    const out = def.edges.filter((e) => e.from === node.id);
    for (const a of out) {
      for (const b of out) {
        if (a === b || a.to === b.to || (a.when ?? '') !== (b.when ?? '')) continue;
        const left = reach(a.to);
        const right = reach(b.to);
        for (const id of left) {
          if (!right.has(id)) continue;
          const sources = def.edges.filter((e) => e.to === id).map((e) => e.from);
          // The first meeting point: some branch arrives from outside the shared part.
          if (sources.length > 1 && sources.some((s) => !(left.has(s) && right.has(s)))) result.set(id, sources);
        }
      }
    }
  }
  return result;
}

const OUTCOMES: Record<string, string> = { '': 'Otherwise', true: 'Yes', false: 'No', approved: 'Approved', rejected: 'Rejected', timeout: 'No answer in time', event: 'Received' };
/** A step's outcome in words, such as "Yes" for a condition that came out true. */
export const outcomeLabel = (when: string): string => OUTCOMES[when] ?? (when.charAt(0).toUpperCase() + when.slice(1)).replace(/_/g, ' ');
const outcome = outcomeLabel;
const ENDS = 'the job ends';

/** A workflow as a numbered step list. */
export function stepList(def: WorkflowDefinition, names: StepListNames = {}): StepLine[] {
  const nodes = order(def);
  const numberOf = new Map(nodes.map((n, i) => [n.id, i + 1]));
  const joined = joins(def);
  return nodes.map((node, i) => {
    const edges = def.edges.filter((e) => e.from === node.id);
    const target = (id: string) => String(numberOf.get(id) ?? '?');
    // Edges for the same outcome go together: more than one is a set of parallel branches.
    const groups = new Map<string, string[]>();
    for (const edge of edges) groups.set(edge.when ?? '', [...(groups.get(edge.when ?? '') ?? []), target(edge.to)]);
    const targets = (to: string[]) => (to.length > 1 ? 'steps ' + listed(to) + ' at the same time' : 'step ' + to[0]!);
    let next: string;
    if (edges.length === 0) next = ENDS;
    else if (groups.size === 1 && groups.has('')) next = targets(groups.get('')!);
    else next = [...groups].map(([when, to]) => outcome(when) + ': ' + targets(to)).join(' · ');
    // A rejection with no branch of its own stops the job (said only when something else happens otherwise).
    if (edges.length > 0 && node.type === 'approval' && node.mode === 'approve' && !edges.some((e) => e.when === 'rejected')) next += ' · Rejected: ' + ENDS;
    const stepName = (id: string) => (numberOf.has(id) ? 'step ' + numberOf.get(id) : undefined);
    const line: StepLine = { number: i + 1, id: node.id, type: node.type, name: node.name, detail: detail(node, stepName, names), next, node };
    const sources = joined.get(node.id);
    if (sources) line.after = listed(sources.map(target).sort((a, b) => Number(a) - Number(b)));
    return line;
  });
}

/** The step list as plain text, for emails. */
export function stepListText(def: WorkflowDefinition, names: StepListNames = {}): string {
  return stepList(def, names)
    .map((s) => s.number + '. ' + s.name + '\n   ' + s.detail + (s.after ? '\n   Starts when steps ' + s.after + ' are done' : '') + '\n   Next: ' + s.next)
    .join('\n');
}

/* ---------- Diff ---------- */

export interface StepDiff {
  id: string;
  name: string;
  type: NodeType;
  change: 'added' | 'removed' | 'changed' | 'unchanged';
  /** For a changed step: which settings differ, for example "instruction" or "next steps". */
  changes: string[];
}

/** JSON with object keys in a fixed order: a stored definition does not keep the order it was written in. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
/** Whether two JSON values are equal, whatever order their keys are in. */
export const sameJson = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);
const same = sameJson;

/** Compare two versions node by node: added, removed, changed. */
export function diffWorkflows(before: WorkflowDefinition, after: WorkflowDefinition): StepDiff[] {
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const edgesOf = (def: WorkflowDefinition, id: string) =>
    def.edges.filter((e) => e.from === id).map((e) => (e.when ?? '') + '>' + e.to).sort();

  const result: StepDiff[] = order(after).map((node) => {
    const previous = old.get(node.id) as Record<string, unknown> | undefined;
    if (!previous) return { id: node.id, name: node.name, type: node.type, change: 'added', changes: [] };
    const current = node as Record<string, unknown>;
    const changes = [...new Set([...Object.keys(previous), ...Object.keys(current)])]
      .filter((key) => key !== 'id' && !same(previous[key], current[key]))
      .sort();
    if (!same(edgesOf(before, node.id), edgesOf(after, node.id))) changes.push('next steps');
    return { id: node.id, name: node.name, type: node.type, change: changes.length ? 'changed' : 'unchanged', changes };
  });
  const kept = new Set(after.nodes.map((n) => n.id));
  for (const node of before.nodes) {
    if (!kept.has(node.id)) result.push({ id: node.id, name: node.name, type: node.type, change: 'removed', changes: [] });
  }
  return result;
}

/** What changed in a step, in words: "approver" is "who decides". */
const CHANGE_WORDS: Record<string, string> = {
  instruction: 'what the AI is told',
  outputSchema: 'what the AI gives back',
  includeAttachments: 'whether the AI reads attachments',
  includeFiles: 'whether the AI reads files from other systems',
  includeReplyFiles: 'which replies\' files the AI reads',
  params: 'what the action is given',
  action: 'the action',
  actAs: 'who it acts as',
  approver: 'who decides',
  requesterMayDecide: 'whether the requester may decide',
  title: 'the question asked',
  show: 'what the approver sees',
  editable: 'what the approver can change',
  inputSchema: 'what the person is asked for',
  remindAfter: 'the reminder',
  timeoutAfter: 'the time limit',
  escalateTo: 'who it is handed to',
  expression: 'the condition',
  mode: 'the kind of step',
  type: 'the kind of step',
  name: 'the name',
};

/** The changes to one step, in words, for example "who decides, next steps". */
export const changeWords = (changes: string[]): string => [...new Set(changes.map((c) => CHANGE_WORDS[c] ?? fieldName(c).toLowerCase()))].join(', ');

/** A diff as plain text, for emails. Unchanged steps are left out. */
export function diffText(diff: StepDiff[]): string {
  const lines = diff
    .filter((d) => d.change !== 'unchanged')
    .map((d) => (d.change === 'added' ? '+ Added: ' : d.change === 'removed' ? '- Removed: ' : '~ Changed: ') + d.name + (d.changes.length ? ' (' + changeWords(d.changes) + ')' : ''));
  return lines.length ? lines.join('\n') : 'No changes.';
}
