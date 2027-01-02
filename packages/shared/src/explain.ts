/**
 * A workflow step in plain words, for the people who review it: what a
 * condition tests, what an AI step is given, what an action is called with.
 * The exact definition is shown next to it; this is a reading aid, built
 * from the same definition the engine runs.
 */
import { tierOf } from './settings';
import { roleLabel, type ActsAsYouDto, type NextActionDto } from './index';
import { MAX_FOR_EACH, type Actor, type WorkflowNode } from './workflow';

export interface ExplainNames {
  /** A step by its id, for example 'step 3 "Ask the requester for the amount"'. */
  step: (nodeId: string) => string | undefined;
  /** The current value of a value rule, when known. */
  rule?: (name: string) => unknown;
  /** An action's plain name, such as "Email people outside the company" for send_email. */
  action?: (name: string) => string;
}

export interface StepDetail {
  label: string;
  value: string;
}

const words = (s: string) => s.replace(/_/g, ' ');

/** A value as a person reads it. */
export function plainValue(v: unknown): string {
  if (v === null || v === undefined) return 'empty';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return '"' + v + '"';
  return JSON.stringify(v);
}

/** A field's code name in words, for example "due_date" as "Due date" and "scopeRef" as "Scope ref". */
export const fieldName = (key: string): string => {
  const text = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** A value as plain text for an email: Yes/No, lists one item per line, objects as "Field: value". */
export function plainText(value: unknown, indent = ''): string {
  if (value === null || value === undefined || value === '') return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (Array.isArray(value)) return value.length ? value.map((v) => '\n' + indent + '- ' + plainText(v, indent + '  ')).join('') : 'None';
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return 'None';
    return entries.map(([k, v]) => '\n' + indent + '  ' + fieldName(k) + ': ' + plainText(v, indent + '  ')).join('').replace(/^\n\s*/, '');
  }
  return String(value);
}

/** What an approval leads to, as lines of plain text for an email or a chat message. */
export function nextActionLines(next: NextActionDto[] | undefined): string[] {
  if (!next?.length) return [];
  return [
    '',
    'If approved, Nodstep will:',
    ...next.flatMap((a) => [
      '- ' + a.step + ' (' + a.action + ')' + (a.items !== undefined ? ', once for each of ' + a.items + ' items' : ''),
      ...a.params.map((p) => '    ' + p.label + ': ' + (p.later ?? plainText(p.value, '    '))),
    ]),
  ];
}

/** The steps that will act as the approver, as lines of plain text for an email or a chat message. */
export function actsAsYouLines(steps: ActsAsYouDto[] | undefined): string[] {
  if (!steps?.length) return [];
  return ['', ...steps.map(actsAsYouText)];
}

/** "If you approve, the step "Validate the order" will act in erp as you, with your own key." */
export function actsAsYouText(step: ActsAsYouDto): string {
  return 'If you approve, the step "' + step.step + '" will act in ' + step.system + ' as you, with your own key.';
}

/**
 * How the AI read a request, as a sentence of its own: "The AI read your request as: a purchase
 * request for two label printers." The AI writes its reading as one short sentence, with or without
 * a capital and a closing full stop, so it is never set inside another sentence. Empty when the AI
 * gave no reading. `who` is "The AI", or "I" where the AI speaks for itself, as in a chat.
 */
export function readingSentence(who: string, interpretation: string | null | undefined): string {
  // Closing full stops and spaces are dropped with a loop, not a regular expression: /[.\s]+$/
  // backtracks over a long run of spaces that is not at the end, and the reading is the AI's text.
  const text = (interpretation ?? '').trim();
  let end = text.length;
  while (end > 0 && (text[end - 1] === '.' || /\s/.test(text[end - 1]!))) end--;
  const reading = text.slice(0, end);
  return reading ? who + ' read your request as: ' + reading + '.' : '';
}

/** A path into the job's data, for example "nodes.read.output.amount", in words. */
export function pathLabel(path: string, names: ExplainNames): string {
  const parts = path.split('.');
  const [head, ...rest] = parts;
  if (head === 'nodes' && rest.length >= 1) {
    const step = names.step(rest[0]!) ?? '"' + words(rest[0]!) + '"';
    const after = rest.slice(1);
    if (after[0] === 'output') after.shift();
    // What a person typed at an approval step sits under "value".
    if (after[0] === 'value' && after.length > 1) {
      return words(after.slice(1).join(' ')) + ' given at ' + step;
    }
    if (after.length === 0) return 'the result of ' + step;
    if (after[0] === 'decidedBy') return 'the person who decided at ' + step + (after[1] ? ' (' + words(after[1]) + ')' : '');
    return words(after.join(' ')) + ' from ' + step;
  }
  if (head === 'rules' && rest.length) {
    const name = rest.join('.');
    const value = names.rule?.(name);
    // Numbers as the rule's title shows them: "20,000".
    const now = typeof value === 'number' ? value.toLocaleString('en') : plainValue(value);
    return 'the ' + words(name) + (value !== undefined ? ' (now ' + now + ')' : '');
  }
  if (head === 'trigger') {
    if (rest.join('.') === 'text') return 'the text of the request';
    return rest.length ? "the request's " + words(rest.join(' ')) : 'the request';
  }
  // What a hard-rule check sees when an action is called.
  // The current item of an action step that repeats for each item of a list.
  if (head === 'item') return rest.length ? "the item's " + words(rest.join(' ')) : 'the item';
  if (head === 'params') return rest.length ? "the action's " + words(rest.join(' ')) : "the action's details";
  if (head === 'action' && rest.length === 0) return 'the name of the action';
  if (head === 'requester') return rest.length ? "the requester's " + words(rest.join(' ')) : 'the requester';
  return words(path);
}

const COMPARE: Record<string, string> = {
  '==': 'is',
  '===': 'is',
  '!=': 'is not',
  '!==': 'is not',
  '<': 'is less than',
  '<=': 'is at most',
  '>': 'is more than',
  '>=': 'is at least',
};
const ARITHMETIC: Record<string, string> = { '+': 'plus', '-': 'minus', '*': 'times', '/': 'divided by', '%': 'remainder after dividing by' };

const isOp = (e: unknown, op: string): e is Record<string, unknown[]> =>
  !!e && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 1 && op in e;
const args = (e: unknown): unknown[] => {
  const v = Object.values(e as object)[0];
  return Array.isArray(v) ? v : [v];
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A JSONLogic expression in words. Anything not understood is shown as written. */
export function describeLogic(e: unknown, names: ExplainNames): string {
  const d = (x: unknown) => describeLogic(x, names);
  // "and"/"or" inside another "and"/"or" are put in brackets so the reading is not ambiguous.
  const grouped = (x: unknown) => (isOp(x, 'and') || isOp(x, 'or') ? '(' + d(x) + ')' : d(x));
  if (e === null || typeof e !== 'object') return plainValue(e);
  if (Array.isArray(e)) return e.map(d).join(', ');
  const keys = Object.keys(e);
  if (keys.length !== 1) return JSON.stringify(e);
  const op = keys[0]!;
  const a = args(e);
  switch (op) {
    case 'var': {
      const path = String(a[0] ?? '');
      return path ? pathLabel(path, names) + (a.length > 1 ? ' (or ' + plainValue(a[1]) + ' when there is none)' : '') : 'the data';
    }
    case 'if': {
      // The common "X when given, otherwise Y".
      if (a.length === 3 && isOp(a[0], '!=') && args(a[0])[1] === null && same(args(a[0])[0], a[1])) {
        return d(a[1]) + ' (or, when there is none, ' + d(a[2]) + ')';
      }
      const parts: string[] = [];
      for (let i = 0; i + 1 < a.length; i += 2) parts.push(d(a[i + 1]) + ' if ' + d(a[i]));
      if (a.length % 2 === 1) parts.push('otherwise ' + d(a[a.length - 1]));
      return parts.join(', ');
    }
    case 'and':
      return a.map(grouped).join(' and ');
    case 'or':
      return a.map(grouped).join(' or ');
    case '!':
      return 'not (' + d(a[0]) + ')';
    case '!!':
      return d(a[0]) + ' is given';
    case 'in':
      return Array.isArray(a[1]) ? d(a[0]) + ' is one of ' + a[1].map(d).join(', ') : d(a[1]) + ' contains ' + d(a[0]);
    case 'missing':
      return 'which of ' + a.map(d).join(', ') + ' are missing';
    case 'max':
      return 'the largest of ' + a.map(d).join(', ');
    case 'min':
      return 'the smallest of ' + a.map(d).join(', ');
    case 'cat':
      return 'the text ' + a.map(d).join(' followed by ');
  }
  if (op in COMPARE) {
    if ((op === '!=' || op === '!==') && a[1] === null) return d(a[0]) + ' is given';
    if ((op === '==' || op === '===') && a[1] === null) return d(a[0]) + ' is empty';
    // "a < b < c": b lies between a and c.
    if (a.length === 3 && (op === '<' || op === '<=')) return d(a[1]) + ' is between ' + d(a[0]) + ' and ' + d(a[2]);
    return d(a[0]) + ' ' + COMPARE[op] + ' ' + d(a[1]);
  }
  if (op in ARITHMETIC) return a.map(grouped).join(' ' + ARITHMETIC[op] + ' ');
  return JSON.stringify(e);
}

/** The paths of the job's data an expression reads, in the order first met. */
export function logicPaths(e: unknown): string[] {
  const found: string[] = [];
  const walk = (x: unknown) => {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    if (isOp(x, 'var')) {
      const path = args(x)[0];
      if (typeof path === 'string' && path && !found.includes(path)) found.push(path);
      return;
    }
    Object.values(x).forEach(walk);
  };
  walk(e);
  return found;
}

/** Text with {{paths}}, each path put in words in [brackets]. */
export function describeTemplate(text: string, names: ExplainNames): string {
  return text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, inner: string) =>
    '[' + inner.split('??').map((p) => pathLabel(p.trim(), names)).join(', or else ') + ']',
  );
}

/** Any parameter value in words: text with {{paths}} described, lists and objects item by item. */
function describeValue(v: unknown, names: ExplainNames): string {
  if (typeof v === 'string') return describeTemplate(v, names);
  if (Array.isArray(v)) return v.length ? v.map((x) => describeValue(x, names)).join('; ') : 'none';
  if (v && typeof v === 'object') {
    return Object.entries(v)
      .map(([k, x]) => words(k) + ': ' + describeValue(x, names))
      .join(', ');
  }
  return plainValue(v);
}

const actorLabel = (actor: Actor): string =>
  'requester' in actor
    ? 'the requester'
    : 'direct_manager' in actor
      ? "the requester's manager"
      : 'role' in actor
        ? 'anyone in the ' + roleLabel(actor.role) + ' group'
        : actor.user;

function durationLabel(d: { minutes?: number; hours?: number; days?: number; workingDays?: number }): string {
  const part = (n: number | undefined, one: string) => (n ? n + ' ' + one + (n === 1 ? '' : 's') : '');
  return [part(d.days, 'day'), part(d.workingDays, 'working day'), part(d.hours, 'hour'), part(d.minutes, 'minute')].filter(Boolean).join(' ');
}

const fieldNames = (schema: unknown): string => {
  const props = (schema as { properties?: Record<string, { title?: string }> } | undefined)?.properties;
  return props ? Object.entries(props).map(([k, p]) => p?.title ?? words(k)).join(', ') : '';
};

/** What a step does, as label and value pairs. */
export function stepDetails(node: WorkflowNode, names: ExplainNames): StepDetail[] {
  const out: StepDetail[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value) out.push({ label, value });
  };
  switch (node.type) {
    case 'ai':
      add('Instruction to the AI', node.instruction);
      for (const [key, v] of Object.entries(node.input)) add('Given: ' + words(key), describeValue(v, names));
      if (node.includeAttachments) add('Files', 'The files attached to the request are given to the AI too.');
      if (node.includeFiles) add('Files from other systems', 'The files earlier steps got from other systems are given to the AI too.');
      if (node.includeReplyFiles?.length) add('Files of a reply', 'The files that came with the reply to ' + node.includeReplyFiles.map((id) => '"' + id + '"').join(', ') + ' are given to the AI too.');
      add('Must answer with', fieldNames(node.outputSchema));
      add('Model', node.model && (tierOf(node.model) ? 'Tier ' + tierOf(node.model) + ', as set under Settings' : node.model));
      break;
    case 'action':
      add('Action', names.action?.(node.action) ?? node.action);
      if (node.forEach) add('Repeated', 'Once for each item of ' + describeTemplate(node.forEach, names) + ', at most ' + MAX_FOR_EACH + ' items');
      for (const [key, v] of Object.entries(node.params)) add(words(key), describeValue(v, names));
      if (node.outputFields?.length) add('Keeps from the result', node.outputFields.map(words).join(', '));
      break;
    case 'approval':
      add('Decided by', actorLabel(node.approver));
      add('Asks', node.mode === 'approve' ? 'To approve or reject' : 'To fill in: ' + fieldNames(node.inputSchema));
      add('Question', describeTemplate(node.title, names));
      for (const item of node.show) add('Shows: ' + item.label, describeValue(item.value, names));
      if (node.editable) add('May edit', describeTemplate(node.editable, names));
      if (node.remindAfter) add('Reminder after', durationLabel(node.remindAfter));
      if (node.timeoutAfter) add('If nobody answers within', durationLabel(node.timeoutAfter));
      if (node.escalateTo) add('Then handed to', actorLabel(node.escalateTo));
      if (node.uiOnly) add('Where', 'Only in the web page, not by email reply');
      break;
    case 'condition':
      add('Test', describeLogic(node.expression, names));
      add('Decided by', 'Code, the same way every time. The AI is not asked.');
      break;
    case 'wait':
      if (node.duration) add('Waits for', durationLabel(node.duration));
      if (node.event) add('Waits for the event', node.event);
      if (node.timeoutAfter) add('Gives up after', durationLabel(node.timeoutAfter));
      break;
  }
  return out;
}
