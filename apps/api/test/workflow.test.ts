import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import {
  nextEdge,
  parseWorkflowFile,
  resolveTemplates,
  validateWorkflow,
  workflowJsonSchema,
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
} from '@nodstep/shared';
import { addDuration } from '../src/engine/duration';
import { pool } from '../src/db/client';
import { actionCatalogue } from '../src/actions/gate';
import { resetDb } from './helpers';

const root = new URL('./fixtures/workflows/', import.meta.url);
// The catalogue includes actions imported from connectors, so the database must be in place.
await resetDb();
const actions = await actionCatalogue();
afterAll(() => pool.end());

const ai = (id: string, input: object = {}) => ({
  id,
  type: 'ai',
  name: id,
  instruction: 'Do it.',
  input,
  outputSchema: { type: 'object', properties: {}, additionalProperties: false },
});
const approval = (id: string) => ({ id, type: 'approval', name: id, approver: { role: 'business_manager' }, mode: 'approve', title: 'OK?' });
const send = (id: string) => ({ id, type: 'action', name: id, action: 'send_email', params: { to: 'x@customer.test', subject: 's', body: 'b' } });
const def = (nodes: object[], edges: object[]): WorkflowDefinition =>
  WorkflowDefinitionSchema.parse({ schemaVersion: 1, start: (nodes[0] as { id: string }).id, nodes, edges });

describe('workflow validator', () => {
  it('accepts a reference workflow and matches the published JSON Schema', () => {
    const file = JSON.parse(readFileSync(new URL('internal-request.json', root), 'utf8'));
    expect(() => parseWorkflowFile(file, actions)).not.toThrow();
    const published = JSON.parse(readFileSync(new URL('../../../docs/workflow.schema.json', import.meta.url), 'utf8'));
    // Run `pnpm schema:generate` after changing the workflow format.
    expect(published).toEqual(JSON.parse(JSON.stringify(workflowJsonSchema())));
  });

  it('rejects a sixth node type and unknown fields', () => {
    expect(WorkflowDefinitionSchema.safeParse({ schemaVersion: 1, start: 'a', nodes: [{ id: 'a', type: 'loop', name: 'a' }], edges: [] }).success).toBe(false);
    expect(WorkflowDefinitionSchema.safeParse({ schemaVersion: 1, start: 'a', nodes: [{ ...ai('a'), actions: ['x'] }], edges: [] }).success).toBe(false);
  });

  it('rejects cycles, unknown nodes and unreachable nodes', () => {
    expect(validateWorkflow(def([ai('a'), ai('b')], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }]))[0]).toMatch(/cycle/);
    expect(validateWorkflow(def([ai('a')], [{ from: 'a', to: 'zzz' }]))[0]).toMatch(/unknown node/);
    expect(validateWorkflow(def([ai('a'), ai('b')], []))[0]).toMatch(/cannot be reached/);
  });

  it('checks that paths refer to nodes that run earlier', () => {
    const ok = def([ai('a'), ai('b', { x: '{{nodes.a.output.v}} and {{trigger.text}}' })], [{ from: 'a', to: 'b' }]);
    expect(validateWorkflow(ok)).toEqual([]);
    const later = def([ai('a', { x: '{{nodes.b.output}}' }), ai('b')], [{ from: 'a', to: 'b' }]);
    expect(validateWorkflow(later)[0]).toMatch(/does not run before/);
    expect(validateWorkflow(def([ai('a', { x: '{{secrets.key}}' })], []))[0]).toMatch(/must start with/);
  });

  it('checks edges against the node type', () => {
    expect(validateWorkflow(def([ai('a'), ai('b')], [{ from: 'a', to: 'b', when: 'maybe' }]))[0]).toMatch(/no outcomes to choose between/);
    expect(validateWorkflow(def([approval('a'), ai('b')], [{ from: 'a', to: 'b', when: 'timeout' }]))[0]).toMatch(/needs timeoutAfter/);
  });

  it('lets a step act as an approver only after that approval, by its "approved" edge, and only for a call of another system', () => {
    const keyed = { ...actions, 'erp.validate': { class: 'read' as const, usesKeys: true } };
    const validate = (id: string, approverOf: string, action = 'erp.validate') => ({ id, type: 'action', name: id, action, params: {}, actAs: { approverOf } });
    expect(validateWorkflow(def([approval('ok'), validate('v', 'ok')], [{ from: 'ok', to: 'v', when: 'approved' }]), keyed)).toEqual([]);
    // "download_file" uses the connector's key too.
    expect(actions.download_file).toMatchObject({ usesKeys: true });
    expect(actions.send_email).toMatchObject({ usesKeys: false });

    expect(validateWorkflow(def([approval('ok'), validate('v', 'nope')], [{ from: 'ok', to: 'v', when: 'approved' }]), keyed)).toEqual([
      'Node "v": "actAs" names "nope", which is not a step of this workflow.',
    ]);
    const input = { ...approval('ask'), mode: 'provide_input', inputSchema: { type: 'object', properties: {} } };
    expect(validateWorkflow(def([input, validate('v', 'ask')], [{ from: 'ask', to: 'v' }]), keyed)[0]).toMatch(/not an approval step that asks for a decision/);
    expect(validateWorkflow(def([ai('a'), validate('v', 'a')], [{ from: 'a', to: 'v' }]), keyed)[0]).toMatch(/not an approval step/);

    // A path around the approval, and a path after a rejection or a timeout, are refused.
    const around = def(
      [{ id: 'c', type: 'condition', name: 'c', expression: true }, approval('ok'), validate('v', 'ok')],
      [{ from: 'c', to: 'ok', when: 'true' }, { from: 'c', to: 'v', when: 'false' }, { from: 'ok', to: 'v', when: 'approved' }],
    );
    expect(validateWorkflow(around, keyed)).toEqual(['Node "v": it acts as the approver of "ok", but it can be reached without passing "ok". Every path to it must pass that approval.']);
    const rejected = def([approval('ok'), validate('v', 'ok')], [{ from: 'ok', to: 'v', when: 'rejected' }]);
    expect(validateWorkflow(rejected, keyed)[0]).toMatch(/can be reached when "ok" is rejected or times out/);

    // An action that uses nobody's key has nobody to act as.
    const email = def([approval('ok'), { ...send('s'), actAs: { approverOf: 'ok' } }], [{ from: 'ok', to: 's', when: 'approved' }]);
    expect(validateWorkflow(email, keyed)).toEqual(['Node "s": "send_email" uses nobody\'s key, so it cannot act as an approver. Only actions of another system and "download_file" can. Remove "actAs".']);
  });

  it('requires a new approval after an AI step or a wait before a write', () => {
    const wait = { id: 'w', type: 'wait', name: 'w', event: 'reply' };
    const afterAi = def([approval('ok'), ai('draft'), send('s')], [{ from: 'ok', to: 'draft', when: 'approved' }, { from: 'draft', to: 's' }]);
    expect(validateWorkflow(afterAi, actions)[0]).toMatch(/after the AI step "draft" with no approval between them/);
    const reapproved = def(
      [approval('ok'), ai('draft'), approval('again'), send('s')],
      [{ from: 'ok', to: 'draft', when: 'approved' }, { from: 'draft', to: 'again' }, { from: 'again', to: 's', when: 'approved' }],
    );
    expect(validateWorkflow(reapproved, actions)).toEqual([]);
    const afterWait = def([approval('ok'), wait, send('s')], [{ from: 'ok', to: 'w', when: 'approved' }, { from: 'w', to: 's' }]);
    expect(validateWorkflow(afterWait, actions).join(' ')).toMatch(/after the wait "w"/);
  });

  it('requires an approval before every write', () => {
    const unapproved = def([ai('a'), send('s')], [{ from: 'a', to: 's' }]);
    expect(validateWorkflow(unapproved, actions)[0]).toMatch(/without an approval/);

    const approved = def([ai('a'), approval('ok'), send('s')], [{ from: 'a', to: 'ok' }, { from: 'ok', to: 's', when: 'approved' }]);
    expect(validateWorkflow(approved, actions)).toEqual([]);

    // A rejection is not an approval.
    const onReject = def([approval('ok'), send('s')], [{ from: 'ok', to: 's', when: 'rejected' }]);
    expect(validateWorkflow(onReject, actions)[0]).toMatch(/without an approval/);

    // A branch that skips the approval is caught.
    const bypass = def(
      [{ id: 'c', type: 'condition', name: 'c', expression: true }, approval('ok'), send('s')],
      [{ from: 'c', to: 'ok', when: 'true' }, { from: 'c', to: 's', when: 'false' }, { from: 'ok', to: 's', when: 'approved' }],
    );
    expect(validateWorkflow(bypass, actions)[0]).toMatch(/without an approval/);
    expect(validateWorkflow(def([{ id: 't', type: 'action', name: 't', action: 'drop_tables', params: {} }], []), actions)[0]).toMatch(/unknown action/);
  });
});

describe('path expressions', () => {
  const context = { trigger: { text: 'hi' }, nodes: { a: { output: { amount: 12, list: [1, 2] } }, b: { output: null } } };
  it('keeps types for whole-value paths and inserts text otherwise', () => {
    expect(resolveTemplates('{{nodes.a.output.amount}}', context)).toBe(12);
    expect(resolveTemplates({ x: ['{{nodes.a.output.list}}', 'Total: {{nodes.a.output.amount}}'] }, context)).toEqual({ x: [[1, 2], 'Total: 12'] });
    expect(resolveTemplates('{{nodes.zzz.output}}', context)).toBeNull();
    expect(resolveTemplates('{{nodes.b.output.amount ?? nodes.a.output.amount}}', context)).toBe(12);
  });
});

describe('edges and durations', () => {
  it('lets an action repeat for each item of a list, and nothing else', () => {
    const list = (id: string) => ({ id, type: 'action', name: id, action: 'search_job_history', params: { query: 'x' } });
    const each = (id: string, from: string, params: object = { to: '{{item.email}}', subject: 's', body: 'Dear {{item.name}}' }) => ({ ...send(id), forEach: '{{nodes.' + from + '.output.jobs}}', params });
    const ok = def([list('find'), approval('ok'), each('send', 'find')], [{ from: 'find', to: 'ok' }, { from: 'ok', to: 'send', when: 'approved' }]);
    expect(validateWorkflow(ok, actions)).toEqual([]);

    // The list must be one path to an earlier node.
    for (const forEach of ['{{trigger.lines}}', 'each of {{nodes.find.output.jobs}}', '{{nodes.find.output.a ?? nodes.find.output.b}}', 'nodes.find.output.jobs']) {
      expect(WorkflowDefinitionSchema.safeParse({ schemaVersion: 1, start: 'send', nodes: [{ ...send('send'), forEach }], edges: [] }).success).toBe(false);
    }
    const later = def([approval('ok'), each('send', 'find'), list('find')], [{ from: 'ok', to: 'send', when: 'approved' }, { from: 'send', to: 'find' }]);
    expect(validateWorkflow(later, actions).join(' ')).toMatch(/does not run before/);

    // {{item}} belongs to a repeated action's params, and a repeated action must use it.
    const same = def([list('find'), approval('ok'), each('send', 'find', { to: 'x@customer.test', subject: 's', body: 'b' })], [{ from: 'find', to: 'ok' }, { from: 'ok', to: 'send', when: 'approved' }]);
    expect(validateWorkflow(same, actions)[0]).toMatch(/must use \{\{item\}\}/);
    const stray = def([approval('ok'), { ...send('send'), params: { to: '{{item.email}}', subject: 's', body: 'b' } }], [{ from: 'ok', to: 'send', when: 'approved' }]);
    expect(validateWorkflow(stray, actions)[0]).toMatch(/can only be used in the "params" of an action node that has "forEach"/);
    expect(validateWorkflow(def([list('find'), ai('a', { x: '{{item}}' })], [{ from: 'find', to: 'a' }]), actions)[0]).toMatch(/can only be used/);

    // A repeated write is approved as a list: the approval comes after the list exists.
    const unseen = def([approval('ok'), list('find'), each('send', 'find')], [{ from: 'ok', to: 'find', when: 'approved' }, { from: 'find', to: 'send' }]);
    expect(validateWorkflow(unseen, actions).join(' ')).toMatch(/nobody approves the list/);
    const none = def([list('find'), each('send', 'find')], [{ from: 'find', to: 'send' }]);
    expect(validateWorkflow(none, actions).join(' ')).toMatch(/can be reached without an approval/);
    // A repeated read needs no approval.
    const reads = def([list('find'), { ...list('again'), forEach: '{{nodes.find.output.jobs}}', params: { query: '{{item.request}}' } }], [{ from: 'find', to: 'again' }]);
    expect(validateWorkflow(reads, actions)).toEqual([]);
  });

  it('never follows the default edge after a rejection', () => {
    const d = def([approval('ok'), ai('next')], [{ from: 'ok', to: 'next' }]);
    expect(nextEdge(d, 'ok', 'approved')?.to).toBe('next');
    expect(nextEdge(d, 'ok', 'rejected')).toBeNull();
  });

  it('counts working days past the weekend', () => {
    const friday = new Date('2026-11-13T09:00:00Z');
    expect(addDuration(friday, { workingDays: 2 }, 'UTC').toISOString()).toBe('2026-11-17T09:00:00.000Z');
    expect(addDuration(friday, { hours: 2, minutes: 30 }, 'UTC').toISOString()).toBe('2026-11-13T11:30:00.000Z');
  });
});
