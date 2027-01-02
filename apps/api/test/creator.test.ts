/** The workflow creator: change requests, test runs and diffs; and a request no workflow fits. */
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  describeLogic,
  diffWorkflows,
  stepDetails,
  stepList,
  WorkflowDefinitionSchema,
  type InboxItemDto,
  type JobDto,
  type SettingsDto,
  type StepDiff,
  type WorkflowSummaryDto,
  type WorkflowVersionDto,
} from '@nodstep/shared';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { db, pool } from '../src/db/client';
import { jobs, triggers, users } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { Gateway } from '../src/gateway/inbound';
import { testOutbox } from '../src/mailer';
import { MockAdapter, useModel, type CompleteRequest } from '../src/model';
import { saveWorkflow, workflowAccess } from '../src/services/workflows';
import { draftWorkflow } from '../src/services/creator';
import { Client, company, resetDb } from './helpers';

const file = (name: string) => JSON.parse(readFileSync(new URL('./fixtures/workflows/' + name, import.meta.url), 'utf8'));

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let gateway: Gateway;
let admin: Client;
let manager: Client;
let mei: Client;

/** What the mock model answers, per kind of call. */
let creator: (req: CompleteRequest) => object;
let aiStep: (req: CompleteRequest) => object;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

/* ---------- Definitions the mock creator returns ---------- */

const detailsSchema = {
  type: 'object',
  properties: { pickup: { type: 'string' }, destination: { type: 'string' }, parcels: { type: 'number' } },
  required: ['pickup', 'destination', 'parcels'],
  additionalProperties: false,
};
const emailSchema = {
  type: 'object',
  properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } },
  required: ['to', 'subject', 'body'],
  additionalProperties: false,
};
const NODES = {
  extract: { id: 'extract', type: 'ai', name: 'Read the booking details', instruction: 'Extract the courier booking details.', input: { request: '{{trigger.text}}' }, outputSchema: detailsSchema },
  check: { id: 'check', type: 'approval', name: 'Check the details', approver: { requester: true }, mode: 'approve', title: 'Are these booking details right?', editable: '{{nodes.extract.output}}' },
  draft: { id: 'draft', type: 'ai', name: 'Draft the booking email', instruction: 'Draft the booking email to the courier.', input: { details: '{{nodes.check.output.value ?? nodes.extract.output}}' }, outputSchema: emailSchema },
  confirm: { id: 'confirm', type: 'approval', name: 'Confirm the email', approver: { requester: true }, mode: 'approve', title: 'Send this booking to {{nodes.draft.output.to}}?', editable: '{{nodes.draft.output}}' },
  send: { id: 'send', type: 'action', name: 'Send the booking', action: 'send_email', params: { to: '{{nodes.confirm.output.value.to}}', subject: '{{nodes.confirm.output.value.subject}}', body: '{{nodes.confirm.output.value.body}}' } },
};

/** A courier booking: an approval after each AI step and before the write. */
const PLAN = {
  schemaVersion: 1,
  start: 'extract',
  nodes: [NODES.extract, NODES.check, NODES.draft, NODES.confirm, NODES.send],
  edges: [
    { from: 'extract', to: 'check' },
    { from: 'check', to: 'draft', when: 'approved' },
    { from: 'draft', to: 'confirm' },
    { from: 'confirm', to: 'send', when: 'approved' },
  ],
};
/** The same without the check after the first AI step. */
const PLAN_WITHOUT_CHECK = {
  ...PLAN,
  nodes: [{ ...NODES.extract }, { ...NODES.draft, input: { details: '{{nodes.extract.output}}' } }, NODES.confirm, NODES.send],
  edges: [{ from: 'extract', to: 'draft' }, { from: 'draft', to: 'confirm' }, { from: 'confirm', to: 'send', when: 'approved' }],
};
const PLAN_WITH_CC = {
  ...PLAN,
  nodes: [...PLAN.nodes.slice(0, 4), { ...NODES.send, params: { ...NODES.send.params, cc: 'accounts@acme.test' } }],
};

const drafted = (definition: object, name = 'Book a courier') => ({
  possible: true,
  reason: '',
  name,
  description: 'Book a courier collection.',
  trigger_examples: ['Please book a courier for two parcels.'],
  definition_json: JSON.stringify(definition),
});
const result = (value: object) => ({ status: 'result', result: value, evidence: [{ field: 'result', source: 'data', quote: 'sample' }], question: '', missing: '', reason: '' });

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
  creator = () => drafted(PLAN);
  aiStep = (req) =>
    req.system!.includes('Extract the courier booking details')
      ? result({ pickup: 'Warehouse', destination: 'Kwun Tong', parcels: 2 })
      : result({ to: 'bookings@fastship.test', subject: 'Collection request', body: 'Please collect 2 parcels from our warehouse.' });

  model = new MockAdapter((req: CompleteRequest) => {
    const system = req.system ?? '';
    if (system.startsWith('You are the allocator')) {
      // Route to the courier template once it exists; until then, nothing fits.
      const offered = JSON.parse(req.messages[0]!.content.match(/<data name="workflows">\n([\s\S]*?)\n<\/data>/)![1]!) as { id: string; name: string }[];
      const courier = offered.find((w) => w.name === 'Courier booking');
      return courier
        ? { decision: 'start_workflow', workflow_id: courier.id, confidence: 0.95, question: '', interpretation: 'a courier booking' }
        : { decision: 'no_workflow', workflow_id: '', confidence: 0.9, question: '', interpretation: 'a request to book a courier' };
    }
    if (system.startsWith('You are the workflow creator')) return creator(req);
    return aiStep(req);
  });
  useModel(model);
  engine = new Engine({ model });
  gateway = new Gateway({ model });
  // One existing workflow, so the allocator has something to not match.
  await saveWorkflow(LEAVE, null);
  testOutbox.length = 0;
});

const LEAVE = {
  name: 'Leave request',
  description: 'Ask for time off.',
  definition: { schemaVersion: 1, start: 'wait', nodes: [{ id: 'wait', type: 'wait', name: 'Wait', duration: { days: 1 } }], edges: [] },
};

/* ---------- Mail and helpers ---------- */

let counter = 0;
function raw(body: string, { from = 'mei@acme.test', subject = 'Courier', inReplyTo }: { from?: string; subject?: string; inReplyTo?: string } = {}) {
  return [
    'Authentication-Results: mx.acme.test; spf=pass smtp.mailfrom=acme.test; dmarc=pass header.from=acme.test',
    'From: ' + from,
    'To: ai@acme.test',
    'Subject: ' + subject,
    'Message-ID: <creator-' + ++counter + '@mail.acme.test>',
    ...(inReplyTo ? ['In-Reply-To: ' + inReplyTo] : []),
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');
}

const lastTo = (address: string, subject: RegExp) => {
  const mail = testOutbox.filter((m) => [m.to].flat().includes(address) && subject.test(m.subject)).at(-1);
  if (!mail) throw new Error('No mail to ' + address + ' matching ' + subject + '. Sent: ' + testOutbox.map((m) => m.subject).join(' | '));
  return mail;
};
const job = async (client: Client, id: string) => (await client.get('/api/jobs/' + id)).body as JobDto;
const inbox = async (client: Client) => (await client.get('/api/inbox')).body as InboxItemDto[];
const workflowList = async (client: Client) => (await client.get('/api/workflows')).body as WorkflowSummaryDto[];

describe('a request that no workflow fits', () => {
  it('starts nothing and drafts nothing: the requester is told a system admin can add a workflow', async () => {
    expect((await gateway.receive(raw('Please book a courier for two parcels to Kwun Tong.'))).disposition).toBe('no_workflow');
    expect(lastTo('mei@acme.test', /No workflow for this yet/).text).toContain('A system admin can add one.');
    // The creator is not asked, no workflow is made, nothing waits in the inbox.
    expect(model.calls.filter((c) => c.system?.startsWith('You are the workflow creator'))).toHaveLength(0);
    expect((await workflowList(manager)).map((w) => w.name)).toEqual(['Leave request']);
    expect(await inbox(mei)).toEqual([]);
    expect(await db.select().from(jobs)).toHaveLength(0);
    const [trigger] = await db.select().from(triggers);
    expect(trigger).toMatchObject({ status: 'no_workflow' });
  });
});

describe('the workflow builder model', () => {
  it('writes workflows with its own model when one is set, and with the default model otherwise', async () => {
    const saved = config.BUILDER_MODEL;
    try {
      const answers = new MockAdapter(() => drafted(PLAN));
      config.BUILDER_MODEL = 'claude-opus-5-5';
      await draftWorkflow(answers, { brief: 'Book a courier.' });
      config.BUILDER_MODEL = '';
      await draftWorkflow(answers, { brief: 'Book a courier.' });
      expect(answers.calls.map((c) => c.model)).toEqual(['claude-opus-5-5', undefined]);
    } finally {
      config.BUILDER_MODEL = saved;
    }
  });
});

describe('the names of groups', () => {
  it('gives the creator the name people see beside the internal one, and accepts only the internal one', async () => {
    expect((await admin.post('/api/roles', { name: 'Finance', permissions: { system: { admin: false }, workflows: { start: '*', approve: '*' }, actions: { read: '*', write: '*' }, jobs: { view: 'own' } } })).status).toBe(201);
    const asking = (role: string) => ({ ...PLAN, nodes: PLAN.nodes.map((n) => (n.id === 'confirm' ? { ...n, approver: { role } } : n)) });
    const names = ['Manager', 'business_manager'];
    const answers = new MockAdapter(() => drafted(asking(names.shift()!)));
    const { definition } = await draftWorkflow(answers, { brief: 'Book a courier. Ask the Manager group to confirm.' });
    const [first, second] = answers.calls.map((c) => JSON.stringify(c.messages));
    expect(first).toContain(JSON.stringify('- business_manager (people call it "Manager")').slice(1, -1));
    expect(first).toContain('- Finance\\n');
    expect(second).toContain('does not exist');
    expect(definition.nodes.find((n) => n.id === 'confirm')).toMatchObject({ approver: { role: 'business_manager' } });
  });
});

describe('a step approved by one named person', () => {
  const named = (first: string, second: string) => ({
    ...PLAN,
    nodes: [NODES.extract, { ...NODES.check, approver: { user: first } }, NODES.draft, { ...NODES.confirm, approver: { user: second } }, NODES.send],
  });

  it('gives the creator the people it may name, and refuses a draft that names anyone else', async () => {
    const answers = new MockAdapter(() => drafted(named('Sam@acme.test', 'boss@acme.test')));
    const draft = await draftWorkflow(answers, { brief: 'Sam checks the details, then Bo confirms the email.' });
    expect(draft.definition.nodes.flatMap((n) => (n.type === 'approval' ? [n.approver] : []))).toEqual([{ user: 'Sam@acme.test' }, { user: 'boss@acme.test' }]);
    const sent = answers.calls[0]!;
    expect(sent.system).toContain('{ "user": "<email address>" }');
    expect(sent.messages[0]!.content).toMatch(/<data name="people">\n- Ada Admin <admin@acme.test>\n- Bo Boss <boss@acme.test>\n- Mei <mei@acme.test>\n- Sam <sam@acme.test>\n<\/data>/);

    // Someone who cannot sign in is not offered.
    const [samRow] = await db.select().from(users).where(eq(users.email, 'sam@acme.test'));
    await admin.call('PATCH', '/api/users/' + samRow!.id, { status: 'disabled' });
    await draftWorkflow(answers, { brief: 'Again.' });
    expect(answers.calls.at(-1)!.messages[0]!.content).not.toContain('sam@acme.test');

    // A person who is not a user: the creator is told once, then the draft is given up.
    const stranger = new MockAdapter(() => drafted(named('tom@acme.test', 'boss@acme.test')));
    await expect(draftWorkflow(stranger, { brief: 'Tom checks the details.' })).rejects.toThrow(/still did not pass the checks/);
    expect(stranger.calls).toHaveLength(2);
    expect(stranger.calls[1]!.messages[0]!.content).toContain('Node "check": the user "tom@acme.test" does not exist.');
  });

  it('is refused when saved by hand with an unknown person, and warns about a person who cannot decide', async () => {
    const save = (first: string, second: string) => saveWorkflow({ name: 'Courier', description: '', definition: named(first, second) }, null);
    await expect(save('tom@acme.test', 'boss@acme.test')).rejects.toThrow(/the user "tom@acme.test" does not exist/);

    const { id } = await save('sam@acme.test', 'boss@acme.test');
    const definition = WorkflowDefinitionSchema.parse(named('sam@acme.test', 'boss@acme.test'));
    // Sam is staff, and staff may not approve steps; Bo is a business manager and may.
    expect((await workflowAccess(id, definition)).checks).toEqual([
      'Step "Check the details" asks Sam, but none of their groups may approve this workflow, so they cannot decide. Tick "May approve steps" for one of their groups under Groups.',
    ]);
    const [boss] = await db.select().from(users).where(eq(users.email, 'boss@acme.test'));
    await admin.call('PATCH', '/api/users/' + boss!.id, { status: 'disabled' });
    expect((await workflowAccess(id, definition)).checks[1]).toMatch(/asks Bo Boss, whose account is disabled or has expired, so nobody would be asked/);
  });
});

describe('an approval with a time limit', () => {
  const tell = { id: 'closed', type: 'action', name: 'Tell the requester nobody answered', action: 'notify_internal', params: { to: '{{requester.email}}', subject: 'Closed', body: 'Nobody answered within 2 days, so the request was closed.' } };
  const timed = (afterTimeout: object) => ({
    ...PLAN,
    nodes: [...PLAN.nodes.slice(0, 3), { ...NODES.confirm, remindAfter: { days: 1 }, timeoutAfter: { days: 2 } }, NODES.send, afterTimeout],
    edges: [...PLAN.edges, { from: 'confirm', to: (afterTimeout as { id: string }).id, when: 'timeout' }],
  });

  it('tells the creator about reminders, time limits and hand-over, and keeps a timeout branch that only tells people', async () => {
    const answers = new MockAdapter(() => drafted(timed(tell)));
    const draft = await draftWorkflow(answers, { brief: 'Remind me after a day. If nobody confirms within 2 days, tell the requester and close it.' });
    const confirm = draft.definition.nodes.find((n) => n.id === 'confirm');
    expect(confirm).toMatchObject({ remindAfter: { days: 1 }, timeoutAfter: { days: 2 } });
    expect(draft.definition.edges).toContainEqual({ from: 'confirm', to: 'closed', when: 'timeout' });
    const system = answers.calls[0]!.system!;
    for (const field of ['"remindAfter"', '"timeoutAfter"', '"escalateTo"', '{ "workingDays": n }']) expect(system).toContain(field);
    expect(system).toContain('"approved" or "rejected" (a rejection with no edge ends the job), and "timeout" when it has "timeoutAfter"');
  });

  it('refuses a timeout branch that sends what nobody approved', async () => {
    const send = { ...NODES.send, id: 'send_anyway', params: { to: '{{nodes.draft.output.to}}', subject: '{{nodes.draft.output.subject}}', body: '{{nodes.draft.output.body}}' } };
    const answers = new MockAdapter(() => drafted(timed(send)));
    await expect(draftWorkflow(answers, { brief: 'If nobody confirms within 2 days, send it anyway.' })).rejects.toThrow(/still did not pass the checks/);
    expect(answers.calls[1]!.messages[0]!.content).toContain('send_anyway');
  });
});

describe('change requests, diffs and test runs', () => {
  const reference = () => saveWorkflow(file('reply-drafting.json'), null);

  it('lets a change drop the approval before a write that a rule lets run on its own in this workflow', async () => {
    const { id } = await reference();
    const unattended = {
      schemaVersion: 1,
      start: 'send',
      nodes: [{ id: 'send', type: 'action', name: 'Send it', action: 'send_email', params: { to: '{{requester.email}}', subject: 'Hello', body: 'Hello.' } }],
      edges: [],
    };
    creator = () => drafted(unattended, 'Reply drafting');
    // Without the rule, the AI's draft is refused: a write needs an approval first.
    expect((await admin.post('/api/workflows/' + id + '/change-request', { request: 'Send it without asking me.' })).status).toBe(422);

    await admin.post('/api/rules', { scopeType: 'workflow', scopeRef: id, constraint: { type: 'auto_execute', action: 'send_email' } });
    expect((await admin.post('/api/workflows/' + id + '/change-request', { request: 'Send it without asking me.' })).status).toBe(201);
    // The AI is told which write may run on its own here.
    const told = model.calls.filter((c) => c.system?.startsWith('You are the workflow creator')).at(-1)!;
    expect(told.messages[0]!.content).toContain('send_email (write, but a rule lets it run without an approval in this workflow)');
  });

  it('deletes a workflow no real job was run with, and its test runs, triggers and rules', async () => {
    const { id } = await reference();
    await admin.post('/api/rules', { scopeType: 'workflow', scopeRef: id, constraint: { type: 'auto_execute', action: 'send_email' } });
    expect(((await admin.get('/api/workflows/' + id)).body as { jobs: number }).jobs).toBe(0);
    const [version] = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    const test = await admin.post('/api/workflows/' + id + '/versions/' + version!.id + '/test-run', { text: 'Please reply to this customer.' });
    expect(test.status, JSON.stringify(test.body)).toBe(201);

    // Only those who may put it into use may delete it, and not while a test run is still going.
    expect((await mei.del('/api/workflows/' + id)).status).toBe(403);
    const early = await admin.del('/api/workflows/' + id);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('"Reply drafting" cannot be deleted while a test run of it is still in progress. Let it finish, or cancel it, first.');
    await manager.post('/api/jobs/' + (test.body as { id: string }).id + '/cancel');

    expect((await admin.del('/api/workflows/' + id)).status).toBe(200);
    expect((await workflowList(manager)).map((w) => w.id)).not.toContain(id);
    expect((await admin.get('/api/workflows/' + id)).status).toBe(404);
    expect((await manager.get('/api/jobs/' + (test.body as { id: string }).id)).status).toBe(404);
    const rules = (await admin.get('/api/rules')).body as { scopeRef: string | null; status: string }[];
    expect(rules.filter((r) => r.scopeRef === id).map((r) => r.status)).toEqual(['retired']);
    const audit = (await admin.get('/api/audit-log')).body as { action: string; detail: Record<string, unknown> }[];
    expect(audit.find((e) => e.action === 'workflow.deleted')!.detail).toMatchObject({ workflow: 'Reply drafting', versions: 1, testRuns: 1, rulesRetired: 1 });
  });

  it('keeps a workflow that a real job was run with: it can only be retired', async () => {
    const { id } = await reference();
    const started = await mei.post('/api/jobs', { workflowId: id, text: 'Please reply to this customer.' });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    expect(((await admin.get('/api/workflows/' + id)).body as { jobs: number }).jobs).toBe(1);

    const refused = await admin.del('/api/workflows/' + id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('"Reply drafting" cannot be deleted: 1 job was run with it, and its record is kept. Retire it instead, so nobody can start it.');
    expect((await workflowList(manager)).map((w) => w.id)).toContain(id);
    // Retired, it still cannot go: the job's record needs it.
    await admin.post('/api/workflows/' + id + '/retire');
    expect((await admin.del('/api/workflows/' + id)).status).toBe(409);
  });

  it('lets a workflow whose only draft was discarded be changed again, from that draft', async () => {
    creator = () => drafted(PLAN);
    const described = await admin.post('/api/workflows/describe', { description: 'Book a courier when staff ask for one, after they confirm the email.' });
    expect(described.status, JSON.stringify(described.body)).toBe(201);
    const id = (described.body as { id: string }).id;
    const [first] = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    expect((await admin.post('/api/workflows/' + id + '/versions/' + first!.id + '/discard')).status).toBe(200);

    // Nothing in use and no draft: the request builds on the discarded draft, and makes a new one.
    creator = () => drafted(PLAN_WITH_CC);
    const saved = await admin.post('/api/workflows/' + id + '/change-request', { request: 'Copy accounts on the booking email.' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body).toMatchObject({ version: 2 });
    const told = model.calls.filter((c) => c.system?.startsWith('You are the workflow creator')).at(-1)!;
    expect(told.messages[0]!.content).toContain('Confirm the email');
    const versions = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    expect(versions.map((v) => [v.version, v.status])).toEqual([[2, 'draft'], [1, 'discarded']]);

    // Approved, it is in use like any other workflow.
    expect((await admin.post('/api/workflows/' + id + '/versions/' + saved.body.versionId + '/activate')).body).toEqual({ version: 2 });
  });

  it('takes descriptions as long as a system admin allows under Settings', async () => {
    creator = () => drafted(PLAN);
    // Longer than the 4,000 characters allowed before the limit could be set.
    const long = 'Book a courier when staff ask for one, after they confirm the email. '.repeat(100);
    expect(long.length).toBeGreaterThan(4000);
    const described = await admin.post('/api/workflows/describe', { description: long });
    expect(described.status, JSON.stringify(described.body)).toBe(201);
    const id = (described.body as { id: string }).id;
    creator = () => drafted(PLAN_WITH_CC);
    const changed = await admin.post('/api/workflows/' + id + '/change-request', { request: long });
    expect(changed.status, JSON.stringify(changed.body)).toBe(201);

    expect(((await admin.get('/api/settings')).body as SettingsDto).creator).toEqual({ source: 'environment', maxDescriptionChars: 20000 });
    expect((await mei.call('PUT', '/api/settings/creator', { maxDescriptionChars: 1000 })).status).toBe(403);
    expect((await admin.call('PUT', '/api/settings/creator', { maxDescriptionChars: 999 })).body.error).toBe('Allow at least 1,000 characters.');
    const saved = await admin.call('PUT', '/api/settings/creator', { maxDescriptionChars: 1000 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((saved.body as SettingsDto).creator).toEqual({ source: 'saved', maxDescriptionChars: 1000 });

    const tooLong = 'Keep it to 1,000 characters or fewer. A system admin can change this limit under Settings, Workflows.';
    const refused = await admin.post('/api/workflows/describe', { description: long });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe(tooLong);
    const refusedChange = await admin.post('/api/workflows/' + id + '/change-request', { request: long });
    expect(refusedChange.status).toBe(400);
    expect(refusedChange.body.error).toBe(tooLong);

    // Cleared, the environment's limit applies again.
    const cleared = await admin.del('/api/settings/creator');
    expect((cleared.body as SettingsDto).creator).toEqual({ source: 'environment', maxDescriptionChars: 20000 });
  });

  it('turns a change request into a draft that a manager compares, approves or discards', async () => {
    const { id } = await reference();
    const current = WorkflowDefinitionSchema.parse(file('reply-drafting.json').definition);
    const changed = {
      ...current,
      nodes: [
        ...current.nodes.map((n) => (n.id === 'confirm' ? { ...n, approver: { role: 'business_manager' } } : n)),
        { id: 'log', type: 'action', name: 'Tell the requester it was sent', action: 'notify_internal', params: { to: '{{requester.email}}', subject: 'Sent', body: 'Your reply was sent.' } },
      ],
      edges: [...current.edges, { from: 'send', to: 'log' }],
    };
    creator = () => drafted(changed, 'Reply drafting');

    expect((await mei.post('/api/workflows/' + id + '/change-request', { request: 'Have a manager confirm the draft.' })).status).toBe(403);
    const saved = await admin.post('/api/workflows/' + id + '/change-request', { request: 'Have a manager confirm the draft, and tell the requester when it is sent.' });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ version: 2 });

    // The active version is untouched until the draft is approved.
    const versions = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    expect(versions.map((v) => [v.version, v.status])).toEqual([[2, 'draft'], [1, 'active']]);
    expect(versions[0]).toMatchObject({ note: 'Have a manager confirm the draft, and tell the requester when it is sent.', createdBy: 'Ada Admin' });
    // The AI's new description waits with the draft, and takes effect on approval.
    expect(versions[0]!.description).toBe('Book a courier collection.');
    expect((await workflowList(manager)).find((w) => w.id === id)!.description).not.toBe('Book a courier collection.');

    const diff = (await admin.get('/api/workflows/' + id + '/diff?to=' + saved.body.versionId)).body as StepDiff[];
    expect(diff.filter((d) => d.change !== 'unchanged').map((d) => [d.name, d.change, d.changes])).toEqual([
      ['Confirm the draft', 'changed', ['approver']],
      ['Email the reply to the staff member', 'changed', ['next steps']],
      ['Tell the requester it was sent', 'added', []],
    ]);

    expect((await admin.post('/api/workflows/' + id + '/versions/' + saved.body.versionId + '/activate')).body).toEqual({ version: 2 });
    expect((await workflowList(manager)).find((w) => w.id === id)!.description).toBe('Book a courier collection.');
    expect(((await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[]).map((v) => v.status)).toEqual(['active', 'retired']);

    // A second request is discarded; a request the creator cannot do is refused.
    const second = await admin.post('/api/workflows/' + id + '/change-request', { request: 'Remove the last step.' });
    expect((await admin.post('/api/workflows/' + id + '/versions/' + second.body.versionId + '/discard')).status).toBe(200);
    expect((await workflowList(manager)).find((w) => w.id === id)).toMatchObject({ version: 2, draftVersionId: null, proposed: false, active: true });
    // A discarded draft was never in use, so it is not called retired.
    expect(((await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[]).map((v) => v.status)).toEqual(['discarded', 'active', 'retired']);
    creator = () => ({ possible: false, reason: 'There is no action for sending faxes.', name: '', description: '', trigger_examples: [], definition_json: '' });
    const impossible = await admin.post('/api/workflows/' + id + '/change-request', { request: 'Send it by fax.' });
    expect(impossible.status).toBe(422);
    expect(impossible.body.error).toContain('There is no action for sending faxes.');
  });

  it('saves a definition edited by hand as a draft, after the same checks', async () => {
    const { id } = await reference();
    const [active] = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    const edited = { ...active!.definition, nodes: active!.definition.nodes.map((n) => (n.id === 'confirm' ? { ...n, name: 'Check the draft' } : n)) };
    const url = '/api/workflows/' + id + '/edit';

    expect((await mei.post(url, { definition: edited, note: 'Rename a step' })).status).toBe(403);
    // Not a workflow at all, and a workflow that refers to a step that does not exist: refused, with every problem listed.
    const shape = await admin.post(url, { definition: { ...edited, nodes: [] }, note: 'Remove everything' });
    expect(shape.status).toBe(422);
    expect(shape.body.error).toContain('nodes');
    const broken = await admin.post(url, { definition: { ...edited, edges: [...edited.edges, { from: 'send', to: 'nowhere' }] }, note: 'Add a step' });
    expect(broken.status).toBe(422);
    expect(broken.body.error).toContain('nowhere');
    expect((await admin.post(url, { definition: edited, note: '' })).status).toBe(400);

    const saved = await admin.post(url, { definition: edited, note: 'Rename the confirm step' });
    expect(saved.status).toBe(201);
    const versions = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    expect(versions.map((v) => [v.version, v.status])).toEqual([[2, 'draft'], [1, 'active']]);
    expect(versions[0]).toMatchObject({ note: 'Edited by hand: Rename the confirm step', createdBy: 'Ada Admin' });
    const diff = (await admin.get('/api/workflows/' + id + '/diff?to=' + saved.body.versionId)).body as StepDiff[];
    expect(diff.filter((d) => d.change !== 'unchanged').map((d) => [d.id, d.changes])).toEqual([['confirm', ['name']]]);
  });

  it('test-runs a version without sending, asking or deciding anything for real', async () => {
    const { id } = await reference();
    const [version] = (await admin.get('/api/workflows/' + id + '/versions')).body as WorkflowVersionDto[];
    aiStep = (req) =>
      req.system!.includes('Classify that email')
        ? result({ kind: 'enquiry', correspondent_email: 'buyer@customer.test', correspondent_name: null, asks: 'A quote.' })
        : result({ to: 'buyer@customer.test', subject: 'Re: Quote', body: 'Dear customer, here is the quote.' });

    expect((await mei.post('/api/workflows/' + id + '/versions/' + version!.id + '/test-run', { text: 'x' })).status).toBe(403);
    const run = (await admin.post('/api/workflows/' + id + '/versions/' + version!.id + '/test-run', { subject: 'Fwd: Quote', text: 'Please draft a reply.' })).body as { id: string };
    await engine.runUntilIdle();

    const test = await job(manager, run.id);
    expect(test).toMatchObject({ status: 'completed', dryRun: true });
    // Approvals passed by themselves: nobody decided.
    expect(test.outcome).toBe('Approved (test run)');
    expect(test.steps.map((s) => [s.nodeId, s.status])).toEqual([['classify', 'completed'], ['history', 'completed'], ['draft', 'completed'], ['confirm', 'completed'], ['send', 'completed']]);
    // The read action ran for real; the write was only described.
    expect(test.steps[1]!.output).toEqual({ jobs: [] });
    expect(test.steps[4]!.output).toMatchObject({ sent: false });
    expect(testOutbox).toHaveLength(0);

    // If the AI would have asked a person, the test run stops there and says so. Nobody is asked.
    aiStep = (req) =>
      req.system!.includes('Classify that email')
        ? result({ kind: 'enquiry', correspondent_email: 'buyer@customer.test', correspondent_name: null, asks: 'A price.' })
        : { status: 'needs_human', result: null, evidence: [], question: 'May I quote a price?', missing: 'A rule.', reason: '' };
    const asked = (await admin.post('/api/workflows/' + id + '/versions/' + version!.id + '/test-run', { text: 'Please draft a reply.' })).body as { id: string };
    await engine.runUntilIdle();
    expect(await job(manager, asked.id)).toMatchObject({
      status: 'completed',
      error: 'The test run stopped at "Draft the reply": the AI would ask a person. May I quote a price?',
    });
    expect(await inbox(manager)).toEqual([]);
    expect(testOutbox).toHaveLength(0);
  });
});

describe('step lists and diffs', () => {
  const plan = WorkflowDefinitionSchema.parse(PLAN);

  it('describes a workflow as a numbered step list, branches included', () => {
    expect(stepList(plan).map((s) => s.number + ' ' + s.name + ' | ' + s.next)).toEqual([
      '1 Read the booking details | step 2',
      '2 Check the details | Approved: step 3 · Rejected: the job ends',
      '3 Draft the booking email | step 4',
      '4 Confirm the email | Approved: step 5 · Rejected: the job ends',
      '5 Send the booking | the job ends',
    ]);
    const reference = stepList(WorkflowDefinitionSchema.parse(file('internal-request.json').definition));
    expect(reference.find((s) => s.id === 'over_limit')).toMatchObject({ detail: expect.stringMatching(/^Code decides, not the AI: /), next: 'Yes: step 6 · No: step 7' });
    // Step summaries read as words: no {{…}} placeholders, and actions by their plain names when given.
    const named = stepList(WorkflowDefinitionSchema.parse(file('purchase-request.json').definition), { action: (n) => (n === 'notify_internal' ? 'Email people inside the company' : undefined) });
    expect(named.find((s) => s.id === 'ask_amount')!.detail).toBe('Information from the requester: How much will [item from step 1] cost?');
    expect(named.find((s) => s.id === 'manager_approval')!.detail).toMatch(/^Approval by a business manager: \[the requester's name\] asks to buy \[item from step 1\]/);
    expect(named.find((s) => s.id === 'tell_auto')!.detail).toBe('Action: Email people inside the company, to the requester: “Your purchase is approved”');
    // Each step carries its exact definition, and a condition reads as words.
    const purchase = stepList(WorkflowDefinitionSchema.parse(file('purchase-request.json').definition));
    const within = purchase.find((s) => s.id === 'within_limit')!;
    expect(within.node.type).toBe('condition');
    expect(within.detail).toBe(
      'Code decides, not the AI: amount given at step 3 (or, when there is none, amount from step 1) is at most the purchase approval limit',
    );
    const names = { step: (id: string) => 'step ' + id, rule: (n: string) => (n === 'purchase_approval_limit' ? 1000 : undefined) };
    expect(stepDetails(within.node, names)[0]).toEqual({
      label: 'Test',
      value: 'amount given at step ask_amount (or, when there is none, amount from step read) is at most the purchase approval limit (now 1,000)',
    });
    expect(describeLogic({ and: [{ '>': [{ var: 'trigger.amount' }, 5] }, { or: [{ '==': [{ var: 'requester.name' }, 'Mei'] }, { in: [{ var: 'x' }, ['a', 'b']] }] }] }, names)).toBe(
      'the request\'s amount is more than 5 and (the requester\'s name is "Mei" or x is one of "a", "b")',
    );
    // What a hard-rule check reads when an action is called.
    expect(describeLogic({ '!': [{ in: ['discount', { var: 'params.body' }] }] }, names)).toBe('not (the action\'s body contains "discount")');
    expect(describeLogic({ '!=': [{ var: 'action' }, 'send_email'] }, names)).toBe('the name of the action is not "send_email"');
    // A step that several branches lead to is listed after all of them.
    expect(reference.findIndex((s) => s.id === 'check')).toBeGreaterThan(reference.findIndex((s) => s.id === 'ask_amount'));
  });

  it('compares two versions node by node', () => {
    const diff = diffWorkflows(WorkflowDefinitionSchema.parse(PLAN_WITHOUT_CHECK), plan);
    expect(diff.map((d) => [d.id, d.change, d.changes])).toEqual([
      ['extract', 'changed', ['next steps']],
      ['check', 'added', []],
      ['draft', 'changed', ['input']],
      ['confirm', 'unchanged', []],
      ['send', 'unchanged', []],
    ]);
    expect(diffWorkflows(plan, WorkflowDefinitionSchema.parse(PLAN_WITHOUT_CHECK)).at(-1)).toMatchObject({ id: 'check', change: 'removed' });
    expect(diffWorkflows(plan, plan).every((d) => d.change === 'unchanged')).toBe(true);
  });
});
