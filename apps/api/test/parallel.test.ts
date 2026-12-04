import type { FastifyInstance } from 'fastify';
import { and, eq, isNotNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  progress,
  stepList,
  stepListText,
  validateWorkflow,
  WorkflowDefinitionSchema,
  type InboxItemDto,
  type JobDto,
  type JobSummaryDto,
  type WorkflowDefinition,
} from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { jobs, stepRuns, workflowVersions } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { Gateway } from '../src/gateway/inbound';
import { testOutbox } from '../src/mailer';
import { MockAdapter } from '../src/model';
import { deliverEvent } from '../src/services/jobs';
import { saveWorkflow } from '../src/services/workflows';
import { actionCatalogue } from '../src/actions/gate';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
  model = new MockAdapter(() => ({ status: 'result', result: { reply: 'We confirm your order.' }, evidence: [{ field: 'result', source: 'data', quote: 'sample' }], question: '', missing: '', reason: '' }));
  engine = new Engine({ model });
});

/* ---------- Building blocks ---------- */

const draft = {
  id: 'draft',
  type: 'ai',
  name: 'Draft the reply',
  instruction: 'Draft a reply.',
  input: { email: '{{trigger.text}}' },
  outputSchema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false },
};
const approve = (id: string, name: string, approver: object, extra: object = {}) => ({
  id,
  type: 'approval',
  name,
  approver,
  mode: 'approve',
  title: name + '?',
  show: [{ label: 'Reply', value: '{{nodes.draft.output.reply}}' }],
  ...extra,
});
const tell = (id: string, name: string, body: string) => ({
  id,
  type: 'action',
  name,
  action: 'notify_internal',
  params: { to: '{{requester.email}}', subject: name, body },
});
const send = {
  id: 'send',
  type: 'action',
  name: 'Send the reply',
  action: 'send_email',
  params: { to: 'buyer@customer.test', subject: 'Your order', body: '{{nodes.draft.output.reply}}' },
};
const file = (name: string, nodes: object[], edges: object[]) => ({
  name,
  definition: { schemaVersion: 1, start: (nodes[0] as { id: string }).id, nodes, edges },
});
const parse = (f: { definition: object }): WorkflowDefinition => WorkflowDefinitionSchema.parse(f.definition);

/** Two people sign off independently; the reply goes out only when both have. */
const TWO_SIGN_OFFS = file(
  'Two sign-offs',
  [draft, approve('finance', 'Finance signs off', { role: 'business_manager' }), approve('owner', 'Requester signs off', { requester: true }), send, tell('done', 'Tell the requester', 'Sent.')],
  [
    { from: 'draft', to: 'finance' },
    { from: 'draft', to: 'owner' },
    { from: 'finance', to: 'send', when: 'approved' },
    { from: 'owner', to: 'send', when: 'approved' },
    { from: 'send', to: 'done' },
  ],
);

async function start(f: object, text = 'Please confirm the order.') {
  const { id } = await saveWorkflow(f, null);
  const res = await mei.post('/api/jobs', { workflowId: id, text });
  expect(res.status).toBe(201);
  return (res.body as JobSummaryDto).id;
}
const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const inbox = async (client: Client) => (await client.get('/api/inbox')).body as InboxItemDto[];
const sentTo = (address: string) => testOutbox.filter((m) => [m.to].flat().includes(address));
const decide = (client: Client, item: InboxItemDto, decision: 'approved' | 'rejected') =>
  client.post('/api/approvals/' + item.id + '/decide', { decision });
/** Make every timer and retry delay of a job due now. */
const expire = async (id: string) => {
  const past = new Date(Date.now() - 1000);
  await db.update(stepRuns).set({ wakeAt: past }).where(and(eq(stepRuns.jobId, id), isNotNull(stepRuns.wakeAt)));
  await db.update(jobs).set({ wakeAt: past }).where(eq(jobs.id, id));
};

/* ---------- Where a job is ---------- */

describe('working out where a job is', () => {
  const done = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id.split(':')[0]!, { outcome: id.split(':')[1] ?? null }]));

  it('starts every branch of a fork, and holds the join until all have arrived', () => {
    const def = parse(TWO_SIGN_OFFS);
    expect(progress(def, {}).active).toEqual(['draft']);
    expect(progress(def, done('draft')).active).toEqual(['finance', 'owner']);
    // One sign-off is not enough.
    expect(progress(def, done('draft', 'finance:approved')).active).toEqual(['owner']);
    expect(progress(def, done('draft', 'finance:approved', 'owner:approved')).active).toEqual(['send']);
    expect(progress(def, done('draft', 'finance:approved', 'owner:approved', 'send', 'done')).active).toEqual([]);
  });

  it('does not wait for a branch that a condition ruled out', () => {
    const def = parse(
      file(
        'Merge',
        [
          { id: 'big', type: 'condition', name: 'Big?', expression: { '>': [{ var: 'trigger.data.amount' }, 1000] } },
          tell('a', 'Large', 'Large.'),
          tell('b', 'Small', 'Small.'),
          tell('end', 'Finish', 'Done.'),
        ],
        [
          { from: 'big', to: 'a', when: 'true' },
          { from: 'big', to: 'b', when: 'false' },
          { from: 'a', to: 'end' },
          { from: 'b', to: 'end' },
        ],
      ),
    );
    expect(progress(def, done('big:true'))).toEqual({ active: ['a'], skipped: ['b'] });
    expect(progress(def, done('big:true', 'a')).active).toEqual(['end']);
  });

  it('says in the step list which steps run together and which wait', () => {
    const steps = stepList(parse(TWO_SIGN_OFFS));
    expect(steps[0]!.next).toBe('steps 2 and 3 at the same time');
    expect(steps.find((s) => s.id === 'send')).toMatchObject({ number: 4, after: '2 and 3' });
    expect(steps.find((s) => s.id === 'done')!.after).toBeUndefined();
    expect(stepListText(parse(TWO_SIGN_OFFS))).toContain('Starts when steps 2 and 3 are done');
  });

  it('still needs an approval before a write on every branch', async () => {
    const actions = await actionCatalogue();
    expect(validateWorkflow(parse(TWO_SIGN_OFFS), actions)).toEqual([]);
    // One branch reaches the send without an approval.
    const open = file(
      'Open',
      [draft, approve('finance', 'Finance signs off', { role: 'business_manager' }), tell('note', 'Note', 'Started.'), send],
      [
        { from: 'draft', to: 'finance' },
        { from: 'draft', to: 'note' },
        { from: 'finance', to: 'send', when: 'approved' },
        { from: 'note', to: 'send' },
      ],
    );
    expect(validateWorkflow(parse(open), actions)[0]).toMatch(/can be reached without an approval/);
    // The same edge twice is a mistake, not a fork.
    const twice = file('Twice', [draft, tell('note', 'Note', 'x')], [{ from: 'draft', to: 'note' }, { from: 'draft', to: 'note' }]);
    expect(validateWorkflow(parse(twice))[0]).toMatch(/more than once/);
  });
});

/* ---------- Running ---------- */

describe('parallel branches', () => {
  it('asks two people at once and continues only when both have decided', async () => {
    const id = await start(TWO_SIGN_OFFS);
    await engine.runUntilIdle();

    let state = await job(id);
    expect(state.status).toBe('waiting');
    expect(state.currentStep).toBe('Finance signs off, Requester signs off');
    const [forManager] = await inbox(manager);
    const [forMei] = await inbox(mei);
    expect(forManager!.stepName).toBe('Finance signs off');
    expect(forMei!.stepName).toBe('Requester signs off');

    expect((await decide(manager, forManager!, 'approved')).status).toBe(200);
    // A restart in the middle: everything needed is in the database.
    engine = new Engine({ model: new MockAdapter() });
    await engine.runUntilIdle();
    state = await job(id);
    expect(state.status).toBe('waiting');
    expect(state.currentStep).toBe('Requester signs off');
    expect(sentTo('buyer@customer.test')).toHaveLength(0);

    expect((await decide(mei, forMei!, 'approved')).status).toBe(200);
    await engine.runUntilIdle();
    state = await job(id);
    expect(state.status).toBe('completed');
    expect(sentTo('buyer@customer.test')).toHaveLength(1);
    // Both people who approved are named.
    expect(state.outcome).toMatch(/^Approved by .+ and .+$/);
    // Each step ran exactly once.
    expect(state.steps.map((s) => s.nodeId).sort()).toEqual(['done', 'draft', 'finance', 'owner', 'send']);
  });

  it('does not let a branch that waits hold up another', async () => {
    const id = await start(
      file(
        'Tell and ask',
        [draft, approve('owner', 'Requester signs off', { requester: true }), tell('note', 'Tell the requester', 'Draft: {{nodes.draft.output.reply}}'), tell('after', 'Second note', 'Still going.')],
        [
          { from: 'draft', to: 'owner' },
          { from: 'draft', to: 'note' },
          { from: 'note', to: 'after' },
        ],
      ),
    );
    await engine.runUntilIdle();
    // The other branch ran to its end while the approval is still open.
    expect(sentTo('mei@acme.test').map((m) => m.text)).toEqual(expect.arrayContaining(['Draft: We confirm your order.', 'Still going.']));
    const state = await job(id);
    expect(state.status).toBe('waiting');
    expect(state.currentStep).toBe('Requester signs off');

    await decide(mei, (await inbox(mei))[0]!, 'approved');
    await engine.runUntilIdle();
    expect((await job(id)).status).toBe('completed');
  });

  it('ends the whole job when one branch is rejected', async () => {
    const id = await start(TWO_SIGN_OFFS);
    await engine.runUntilIdle();
    const [forManager] = await inbox(manager);
    const [forMei] = await inbox(mei);

    await decide(manager, forManager!, 'rejected');
    await engine.runUntilIdle();
    const state = await job(id);
    expect(state.status).toBe('cancelled');
    expect(state.error).toBe('Rejected at "Finance signs off".');
    // The job says who rejected it.
    expect(state.outcome).toMatch(/^Rejected by /);
    // The other approval is no longer asked for, and cannot be decided.
    expect(await inbox(mei)).toEqual([]);
    expect((await decide(mei, forMei!, 'approved')).status).toBe(409);
    await engine.runUntilIdle();
    expect(sentTo('buyer@customer.test')).toHaveLength(0);
  });

  it('keeps timers per branch', async () => {
    const id = await start(
      file(
        'Remind one',
        [
          draft,
          approve('finance', 'Finance signs off', { role: 'business_manager' }, { remindAfter: { hours: 1 } }),
          { id: 'reply', type: 'wait', name: 'Wait for the receipt', event: 'reply' },
          tell('thanks', 'Say thanks', 'Got it: {{nodes.reply.output.payload.text}}'),
        ],
        [
          { from: 'draft', to: 'finance' },
          { from: 'draft', to: 'reply' },
          { from: 'reply', to: 'thanks', when: 'event' },
        ],
      ),
    );
    await engine.runUntilIdle();
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    // The job wakes for the reminder; the wait for a reply has no timer.
    expect(row!.status).toBe('waiting');
    expect(row!.wakeAt).not.toBeNull();

    await expire(id);
    await engine.runUntilIdle();
    expect(sentTo('boss@acme.test').map((m) => m.subject.replace(/^\[JOB-\d+\] /, ''))).toEqual(['Approval needed: Finance signs off?', 'Reminder: Finance signs off?']);
    expect((await job(id)).currentStep).toBe('Finance signs off, Wait for the receipt');

    // The reply arrives while the approval is still open: only that branch moves.
    expect(await deliverEvent(id, 'reply', { text: 'receipt attached' })).toBe(true);
    await engine.runUntilIdle();
    expect(sentTo('mei@acme.test').map((m) => m.text)).toContain('Got it: receipt attached');
    expect((await job(id)).currentStep).toBe('Finance signs off');
  });

  it('decides the approval whose email was answered, and does not guess otherwise', async () => {
    const both = file(
      'Both mine',
      [draft, approve('first', 'First check', { requester: true }), approve('second', 'Second check', { requester: true }), tell('done', 'Finish', 'Done.')],
      [
        { from: 'draft', to: 'first' },
        { from: 'draft', to: 'second' },
        { from: 'first', to: 'done', when: 'approved' },
        { from: 'second', to: 'done', when: 'approved' },
      ],
    );
    const id = await start(both);
    await engine.runUntilIdle();
    const requests = sentTo('mei@acme.test').filter((m) => /Approval needed/.test(m.subject));
    expect(requests).toHaveLength(2);
    const gateway = new Gateway({ model });
    const replyTo = (n: number, inReplyTo: string | null, subject: string) =>
      gateway.receive(
        [
          'Authentication-Results: mx.acme.test;\r\n spf=pass smtp.mailfrom=acme.test;\r\n dkim=pass header.d=acme.test;\r\n dmarc=pass (p=REJECT) header.from=acme.test',
          'From: mei@acme.test',
          'To: ai@acme.test',
          'Subject: ' + subject,
          'Message-ID: <reply-' + n + '@mail.acme.test>',
          ...(inReplyTo ? ['In-Reply-To: ' + inReplyTo, 'References: ' + inReplyTo] : []),
          'Date: Mon, 16 Nov 2026 09:00:00 +0800',
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          '',
          'Approve',
        ].join('\r\n'),
      );

    // Only the job number, as in an email someone else wrote to Mei: nothing is decided.
    const unclear = await replyTo(1, null, 'Re: ' + requests[0]!.subject);
    expect(unclear).toMatchObject({ disposition: 'approval_unclear', jobId: id });
    expect(await inbox(mei)).toHaveLength(2);
    const answer = sentTo('mei@acme.test').at(-1)!;
    expect(answer.text).toContain('First check?');
    expect(answer.text).toContain('Second check?');

    // A reply to one of the request emails decides that one.
    expect(await replyTo(2, requests[0]!.messageId!, 'Re: ' + requests[0]!.subject)).toMatchObject({ disposition: 'approval_decided', jobId: id });
    expect(await inbox(mei)).toHaveLength(1);
  });

  it('runs every branch in a test run', async () => {
    const { id: workflowId } = await saveWorkflow(TWO_SIGN_OFFS, null);
    const [version] = await db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, workflowId));
    const res = await admin.post('/api/workflows/' + workflowId + '/versions/' + version!.id + '/test-run', { text: 'Please confirm.' });
    expect(res.status).toBeLessThan(300);
    await engine.runUntilIdle();
    const state = (await manager.get('/api/jobs/' + (res.body as JobSummaryDto).id)).body as JobDto;
    expect(state.status).toBe('completed');
    expect(state.steps.map((s) => s.nodeId).sort()).toEqual(['done', 'draft', 'finance', 'owner', 'send']);
    expect(sentTo('buyer@customer.test')).toHaveLength(0);
  });
});
