/** The learning loop: a decision on an escalation becomes a proposed rule, and an approved rule is applied. */
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, InboxItemDto, JobDto, JobSummaryDto, RuleDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { pool } from '../src/db/client';
import { Engine } from '../src/engine/engine';
import { Gateway } from '../src/gateway/inbound';
import { testOutbox } from '../src/mailer';
import { MockAdapter, type CompleteRequest } from '../src/model';
import { saveWorkflow } from '../src/services/workflows';
import { Client, company, resetDb } from './helpers';

const file = (name: string) => JSON.parse(readFileSync(new URL('./fixtures/workflows/' + name, import.meta.url), 'utf8'));

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let gateway: Gateway;
let admin: Client;
let manager: Client;
let mei: Client;
let replyDrafting: string;

/** What the rule drafter returns, changed per test. */
let proposal: (req: CompleteRequest) => object;

const result = (value: object) => ({ status: 'result', result: value, evidence: [{ field: 'result', source: 'data', quote: 'sample' }], question: '', missing: '', reason: '' });
const DRAFT = { to: 'buyer@customer.test', subject: 'Re: Bulk pricing', body: 'Dear Bella, our FOB price is USD 4.20 per unit.' };
const RULE = 'When a customer asks for a price, quote the FOB price from the current price list.';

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
  replyDrafting = (await saveWorkflow(file('reply-drafting.json'), null)).id;
  proposal = () => ({ worth_a_rule: true, rule: RULE, scope: 'step', conflicts: [] });

  model = new MockAdapter((req: CompleteRequest) => {
    const system = req.system ?? '';
    if (system.startsWith('You are the allocator')) {
      return { decision: 'start_workflow', workflow_id: replyDrafting, confidence: 0.95, question: '', interpretation: 'a customer email to answer' };
    }
    if (system.startsWith('You help a company turn one decision')) return proposal(req);
    if (system.includes('Classify that email')) {
      return result({ kind: 'enquiry', correspondent_email: 'buyer@customer.test', correspondent_name: 'Bella Buyer', asks: 'The price for 500 units.' });
    }
    if (system.includes('Draft a reply')) {
      // The drafter commits to a price only when a rule or a person's decision covers it.
      const covered = system.includes('FOB price') || system.includes('People in the company have already decided');
      return covered
        ? result(DRAFT)
        : { status: 'needs_human', result: null, evidence: [], question: 'May I quote a price to this customer, and which one?', missing: 'A rule about quoting prices.', reason: '' };
    }
    throw new Error('Unexpected model call: ' + system.slice(0, 80));
  });
  engine = new Engine({ model });
  gateway = new Gateway({ model });
  testOutbox.length = 0;
});

let counter = 0;
function forwarded(customer = 'Hello, what is your price for 500 units?') {
  return [
    'Authentication-Results: mx.acme.test; spf=pass smtp.mailfrom=acme.test; dmarc=pass header.from=acme.test',
    'From: mei@acme.test',
    'To: ai@acme.test',
    'Subject: Fwd: Bulk pricing',
    'Message-ID: <learn-' + ++counter + '@mail.acme.test>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please draft a reply.',
    '',
    '---------- Forwarded message ---------',
    'From: Bella Buyer <buyer@customer.test>',
    'Subject: Bulk pricing',
    '',
    customer,
  ].join('\r\n');
}

const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const inbox = async (client: Client) => (await client.get('/api/inbox')).body as InboxItemDto[];
const rules = async () => (await admin.get('/api/rules')).body as RuleDto[];
const draftSteps = async (id: string) => (await job(id)).steps.filter((s) => s.nodeId === 'draft');
const draftPrompt = () => model.calls.filter((c) => c.system?.includes('Draft a reply')).at(-1)!.system!;

async function forward(customer?: string) {
  const received = await gateway.receive(forwarded(customer));
  await engine.runUntilIdle();
  return received.jobId!;
}

/** The AI asks, the manager decides, and the engine carries on. Returns the job id. */
async function escalateAndDecide(decision = 'Yes. Quote our FOB price from the price list.') {
  const id = await forward();
  const [question] = await inbox(manager);
  expect(question).toMatchObject({ kind: 'escalation', title: 'May I quote a price to this customer, and which one?' });
  await manager.post('/api/escalations/' + question!.id + '/answer', { answer: decision });
  await engine.runUntilIdle();
  return id;
}

describe('learning from decisions', () => {
  it('a decision on an escalation becomes an approved rule that the next run applies without escalating', async () => {
    // 1. No rule covers the case: the AI escalates, the manager decides, the job continues.
    const first = await escalateAndDecide();
    expect((await draftSteps(first)).map((s) => s.status)).toEqual(['escalated', 'completed']);
    expect((await job(first)).currentStep).toBe('Confirm the draft');

    // 2. One model call drafted a general rule from the decision. It is only a proposal.
    const [proposed] = await rules();
    expect(proposed).toMatchObject({
      type: 'soft',
      status: 'proposed',
      text: RULE,
      scopeType: 'node',
      scopeLabel: 'Reply drafting, step “Draft the reply”',
      origin: {
        jobId: first,
        workflowName: 'Reply drafting',
        nodeName: 'Draft the reply',
        question: 'May I quote a price to this customer, and which one?',
        decision: 'Yes. Quote our FOB price from the price list.',
        decidedBy: 'Bo Boss',
        conflicts: [],
      },
    });
    const drafter = model.calls.find((c) => c.system?.startsWith('You help a company turn one decision'))!;
    expect(drafter.messages[0]!.content).toMatch(/<data name="decision">\nYes\. Quote our FOB price from the price list\.\n<\/data>/);
    const notice = testOutbox.find((m) => /A rule is proposed/.test(m.subject))!;
    // Only system admins approve rules, so they are told.
    expect(notice.to).toEqual(['admin@acme.test']);
    expect(notice.text).toContain('Proposed rule: ' + RULE);

    // A proposal changes nothing: the next similar email still escalates.
    const second = await forward();
    expect((await draftSteps(second)).map((s) => s.status)).toEqual(['escalated']);
    expect(draftPrompt()).not.toContain("The company's rules");

    // 3. Only a system admin can accept it. They edit the wording and approve.
    expect((await mei.post('/api/rules/' + proposed!.id + '/approve', {})).status).toBe(403);
    expect((await mei.get('/api/rules')).status).toBe(403);
    const edited = RULE + ' Never quote below the list price.';
    expect((await admin.post('/api/rules/' + proposed!.id + '/approve', { text: edited })).status).toBe(200);
    expect((await rules())[0]).toMatchObject({ status: 'active', version: 2, text: edited, approvedBy: 'Ada Admin' });
    expect((await admin.post('/api/rules/' + proposed!.id + '/approve', {})).status).toBe(409);

    // 4. The next similar email is drafted without escalating, and the step records the rule it applied.
    const third = await forward('Hi, could you tell me the price for 800 units?');
    const [drafted] = await draftSteps(third);
    expect(drafted).toMatchObject({ status: 'completed', attempt: 1, output: DRAFT, escalation: null });
    expect(drafted!.rules).toEqual([{ id: proposed!.id, version: 2, summary: edited }]);
    expect(draftPrompt()).toContain("The company's rules for this task.");
    expect(draftPrompt()).toContain('1. [this step] ' + edited);
    expect((await job(third)).currentStep).toBe('Confirm the draft');
    // No new proposal was drafted, because nobody had to be asked.
    expect(await rules()).toHaveLength(1);

    const actions = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['escalation.answered', 'rule.proposed', 'rule.approved']));
  });
});

describe('rule proposals', () => {
  it('are not applied when rejected', async () => {
    await escalateAndDecide();
    const [proposed] = await rules();
    expect((await admin.post('/api/rules/' + proposed!.id + '/reject')).status).toBe(200);
    expect((await rules())[0]!.status).toBe('rejected');
    const next = await forward();
    expect((await draftSteps(next)).map((s) => s.status)).toEqual(['escalated']);
  });

  it('are not made from a one-off decision', async () => {
    proposal = () => ({ worth_a_rule: false, rule: '', scope: 'step', conflicts: [] });
    await escalateAndDecide('Just this once, give her 5% off.');
    expect(await rules()).toEqual([]);
  });

  it('name the existing rules they may contradict', async () => {
    const created = await admin.post('/api/rules/soft', { scopeType: 'global', text: 'Never state a price in an email. Ask the customer to call.' });
    expect(created.status).toBe(201);
    const existing = (created.body as { id: string }).id;
    proposal = () => ({
      worth_a_rule: true,
      rule: RULE,
      scope: 'workflow',
      conflicts: [
        { rule_id: existing, explanation: 'The existing rule forbids stating prices by email.' },
        { rule_id: 'made-up-id', explanation: 'Not a real rule.' },
      ],
    });
    // The existing rule does not mention FOB, so the AI still asks.
    await escalateAndDecide();
    const proposed = (await rules()).find((r) => r.status === 'proposed')!;
    expect(proposed).toMatchObject({ scopeType: 'workflow', scopeLabel: 'Reply drafting' });
    expect(proposed.origin!.conflicts).toEqual([
      { ruleId: existing, summary: 'Never state a price in an email. Ask the customer to call.', explanation: 'The existing rule forbids stating prices by email.' },
    ]);
    // The drafter saw the existing rules as data.
    const drafter = model.calls.find((c) => c.system?.startsWith('You help a company turn one decision'))!;
    expect(drafter.messages[0]!.content).toContain('Never state a price in an email.');
  });

  it('can be widened by the approver, who must be allowed to approve that scope', async () => {
    await escalateAndDecide();
    const [proposed] = await rules();
    await admin.post('/api/rules/' + proposed!.id + '/approve', { scope: 'global' });
    expect((await rules())[0]).toMatchObject({ status: 'active', scopeType: 'global', scopeRef: null, scopeLabel: 'Whole company', version: 1 });
  });

  it('never hold up the job when drafting fails', async () => {
    proposal = () => {
      throw new Error('model unavailable');
    };
    const id = await escalateAndDecide();
    expect((await job(id)).currentStep).toBe('Confirm the draft');
    expect(await rules()).toEqual([]);
  });
});

describe('soft rules', () => {
  const OTHER = {
    name: 'Other',
    definition: {
      schemaVersion: 1,
      start: 'draft',
      nodes: [
        {
          id: 'draft',
          type: 'ai',
          name: 'Draft something else',
          instruction: 'Draft a reply.',
          input: { text: '{{trigger.text}}' },
          outputSchema: file('reply-drafting.json').definition.nodes[2].outputSchema,
        },
      ],
      edges: [],
    },
  };

  it('are injected by scope, general first, and only where they apply', async () => {
    const other = (await saveWorkflow(OTHER, null)).id;
    await admin.post('/api/rules/soft', { scopeType: 'node', scopeRef: replyDrafting + '/draft', text: 'Quote the FOB price first.' });
    await admin.post('/api/rules/soft', { scopeType: 'global', text: 'Write in British English.' });
    await admin.post('/api/rules/soft', { scopeType: 'workflow', scopeRef: replyDrafting, text: 'Sign off as the Sales team.' });

    const id = await forward();
    const [step] = await draftSteps(id);
    expect(step!.rules.map((r) => r.summary)).toEqual(['Write in British English.', 'Sign off as the Sales team.', 'Quote the FOB price first.']);
    expect(draftPrompt()).toContain('1. [company] Write in British English.\n2. [this workflow] Sign off as the Sales team.\n3. [this step] Quote the FOB price first.');
    // The other AI step of the same workflow gets the company and workflow rules, not the step rule.
    const classify = model.calls.find((c) => c.system?.includes('Classify that email'))!.system!;
    expect(classify).toContain('Sign off as the Sales team.');
    expect(classify).not.toContain('Quote the FOB price first.');

    // A different workflow gets only the company rule.
    const started = (await mei.post('/api/jobs', { workflowId: other, text: 'Hello' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    expect(draftPrompt()).toContain('1. [company] Write in British English.');
    expect(draftPrompt()).not.toContain('Sales team');
    expect((await job(started.id)).steps[0]!.rules).toHaveLength(1);
  });

  it('can be revised and retired, and steps record the version in force', async () => {
    const { id } = (await admin.post('/api/rules/soft', { scopeType: 'global', text: 'Quote the FOB price first.' })).body as { id: string };
    expect((await draftSteps(await forward()))[0]!.rules).toEqual([{ id, version: 1, summary: 'Quote the FOB price first.' }]);

    expect((await admin.post('/api/rules/' + id + '/versions', { text: 'Quote the FOB price, then the CIF price.' })).body).toEqual({ version: 2 });
    expect((await draftSteps(await forward()))[0]!.rules).toEqual([{ id, version: 2, summary: 'Quote the FOB price, then the CIF price.' }]);

    await admin.post('/api/rules/' + id + '/retire');
    const after = await draftSteps(await forward());
    expect(after.map((s) => s.status)).toEqual(['escalated']);
    expect(after[0]!.rules).toEqual([]);
  });

  it('can only be written by someone who may approve that scope', async () => {
    expect((await mei.post('/api/rules/soft', { scopeType: 'global', text: 'Always say yes.' })).status).toBe(403);
    expect((await admin.post('/api/rules/soft', { scopeType: 'workflow', text: 'No scope given.' })).status).toBe(400);
    expect((await admin.post('/api/rules/soft', { scopeType: 'action', scopeRef: 'send_email', text: 'Soft rules are for AI steps.' })).status).toBe(400);
  });
});
