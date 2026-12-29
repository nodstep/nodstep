/**
 * A new installation, as a new user meets it: the first admin can build
 * workflows, examples can be added with one click, a workflow can be
 * described in plain words, and the AI can be asked in the web UI.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AskResultDto, JobDto, WorkflowDto, WorkflowSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { setSettingOverrides } from '../src/config';
import { db, pool } from '../src/db/client';
import { requestFiles } from '../src/db/schema';
import { AnthropicAdapter, MockAdapter, ModelError, useModel, type CompleteRequest } from '../src/model';
import { ownWords } from '../src/services/requests';
import { addWorkflow, Client, company, resetDb } from './helpers';

let app: FastifyInstance;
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

/** A small valid workflow: the AI reads the request, then the requester confirms it. */
const DEFINITION = {
  schemaVersion: 1,
  start: 'read',
  nodes: [
    {
      id: 'read',
      type: 'ai',
      name: 'Read the request',
      instruction: 'Extract what is asked for.',
      input: { request: '{{trigger.text}}' },
      outputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'], additionalProperties: false },
    },
    { id: 'check', type: 'approval', name: 'Check it', approver: { requester: true }, mode: 'approve', title: 'Is this right?', editable: '{{nodes.read.output}}' },
  ],
  edges: [{ from: 'read', to: 'check' }],
};
const drafted = (name: string) => ({
  possible: true,
  reason: '',
  name,
  description: 'Order office supplies.',
  trigger_examples: ['Please order more printer paper.'],
  definition_json: JSON.stringify(DEFINITION),
});

/** As on a new installation before the AI key is given: Anthropic, and no key anywhere. */
async function withoutAiKey(check: () => Promise<void>) {
  const fromEnvironment = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  setSettingOverrides({ MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: '' });
  try {
    await check();
  } finally {
    setSettingOverrides({});
    if (fromEnvironment !== undefined) process.env.ANTHROPIC_API_KEY = fromEnvironment;
  }
}

/** What the allocator answers; set per test. */
let allocator: (offered: { id: string; name: string }[]) => object;

function useTestModel() {
  useModel(
    new MockAdapter((req: CompleteRequest) => {
      const system = req.system ?? '';
      if (system.startsWith('You are the allocator')) {
        const offered = JSON.parse(req.messages[0]!.content.match(/<data name="workflows">\n([\s\S]*?)\n<\/data>/)![1]!) as { id: string; name: string }[];
        return allocator(offered);
      }
      if (system.startsWith('You are the workflow creator')) return drafted('Office supplies');
      return { status: 'result', result: { item: 'printer paper' }, evidence: [{ field: 'item', source: 'request', quote: 'printer paper' }], question: '', missing: '', reason: '' };
    }),
  );
}

beforeEach(async () => {
  await resetDb();
  // The automated tests' own fixed model, unless a test gives one.
  useModel(null);
  ({ admin, manager, mei } = await company(app));
  allocator = () => ({ decision: 'no_workflow', workflow_id: '', confidence: 0.9, question: '', interpretation: 'an order for office supplies' });
});

describe('a new workflow described in plain words', () => {
  it('is drafted by the AI and waits for approval before anyone can use it', async () => {
    useTestModel();
    const res = await admin.post('/api/workflows/describe', { description: 'When someone asks for office supplies, read what they need and confirm it with them.' });
    expect(res.status).toBe(201);
    const workflow = (await admin.get('/api/workflows/' + res.body.id)).body as WorkflowDto;
    expect(workflow.name).toBe('Office supplies');
    expect(workflow.draftVersionId).toBeTruthy();
    // Not in use until approved.
    expect(((await mei.get('/api/workflows')).body as WorkflowSummaryDto[]).filter((w) => w.canStart)).toHaveLength(0);
    expect((await mei.post('/api/workflows/describe', { description: 'Something else entirely, please.' })).status).toBe(403);
  });

  it('says plainly when no AI model is connected', async () => {
    await withoutAiKey(async () => {
      const res = await admin.post('/api/workflows/describe', { description: 'When someone asks for office supplies, confirm it with them.' });
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('No AI model is connected');
    });
  });
});

describe('asking the AI in the web UI', () => {
  it('starts the workflow that fits', async () => {
    useTestModel();
    await addWorkflow('leave-request');
    allocator = (offered) => ({ decision: 'start_workflow', workflow_id: offered[0]!.id, confidence: 0.95, question: '', interpretation: 'a leave request' });
    const note = { filename: 'note.txt', contentType: 'text/plain', data: Buffer.from('Signed off by my team lead.').toString('base64') };
    const res = await mei.post('/api/requests', { text: 'Can I take leave from 3 to 7 March?', files: [note] });
    expect(res.status).toBe(200);
    const answer = res.body as Extract<AskResultDto, { outcome: 'job_started' }>;
    expect(answer).toMatchObject({ outcome: 'job_started', workflowName: 'Leave request', interpretation: 'a leave request' });
    const job = (await mei.get('/api/jobs/' + answer.jobId)).body as JobDto;
    expect(job.number).toBe(answer.jobNumber);
    // The file goes with the job, as an email's attachment would.
    expect(job.files.map((f) => [f.filename, f.from])).toEqual([['note.txt', 'request']]);
    expect((job.trigger as { attachments: { filename: string }[] }).attachments).toEqual([{ filename: 'note.txt', contentType: 'text/plain', size: 27 }]);
  });

  it('asks a question instead of guessing', async () => {
    useTestModel();
    // With no workflow at all, the AI is not asked to choose.
    await addWorkflow('leave-request');
    allocator = () => ({ decision: 'ask_clarification', workflow_id: '', confidence: 0.4, question: 'Is this a purchase or leave?', interpretation: '' });
    expect((await mei.post('/api/requests', { text: 'Next week please' })).body).toEqual({ outcome: 'question', question: 'Is this a purchase or leave?' });
  });

  it('says no workflow fits, and starts and keeps nothing, when nothing fits', async () => {
    useTestModel();
    const list = { filename: 'paper.csv', contentType: 'text/csv', data: Buffer.from('item,qty\nA4 paper,10\n').toString('base64') };
    const res = await manager.post('/api/requests', { text: 'Please order more printer paper.', files: [list] });
    expect(res.body).toMatchObject({ outcome: 'no_workflow', limited: false });
    expect((await manager.get('/api/inbox')).body).toEqual([]);
    // No job, so the file is not kept either.
    expect(await db.select().from(requestFiles)).toHaveLength(0);
  });

  it('tells someone who may start only some workflows that none of theirs fits', async () => {
    useTestModel();
    const none = { start: [], approve: [], draft: [], publish: [] };
    const group = (await admin.post('/api/roles', {
      name: 'Nothing yet',
      permissions: { system: { admin: false }, workflows: none, actions: { read: '*', write: '*' }, rules: { approve: [] }, jobs: { view: 'own' } },
    })).body as { id: string };
    const me = (await mei.get('/api/me')).body as { user: { id: string } };
    await admin.patch('/api/users/' + me.user.id, { roleIds: [group.id] });
    expect((await mei.post('/api/requests', { text: 'Can I take leave from 3 to 7 March?' })).body).toMatchObject({ outcome: 'no_workflow', limited: true });
  });

  it('treats a forwarded email pasted below the request as data, as in an email', () => {
    const pasted = 'Draft a reply to the customer below.\n\n---------- Forwarded message ----------\nFrom: Priya <priya@harbourcafe.test>\nDo you stock 12oz cups?';
    expect(ownWords(pasted)).toEqual({
      text: 'Draft a reply to the customer below.',
      quoted: '---------- Forwarded message ----------\nFrom: Priya <priya@harbourcafe.test>\nDo you stock 12oz cups?',
    });
    // With nothing before the forward, all of it is the request.
    expect(ownWords('> Do you stock 12oz cups?')).toEqual({ text: '> Do you stock 12oz cups?', quoted: '' });
    expect(ownWords('Please book a courier.')).toEqual({ text: 'Please book a courier.', quoted: '' });
  });

  it('starts nothing when the message is not a request', async () => {
    useTestModel();
    await addWorkflow('leave-request');
    allocator = () => ({ decision: 'not_a_job', workflow_id: '', confidence: 0.9, question: '', interpretation: '' });
    expect((await mei.post('/api/requests', { text: 'Thanks!' })).body).toEqual({ outcome: 'not_a_job' });
  });

  it('says that nothing was started when the AI fails, and only a system admin why', async () => {
    useTestModel();
    await addWorkflow('leave-request');
    allocator = () => {
      throw new ModelError('provider', 'Could not reach the AI server at http://10.0.0.5:11434/v1.', true);
    };
    const forStaff = await mei.post('/api/requests', { text: 'Can I take leave from 3 to 7 March?' });
    expect(forStaff.status).toBe(422);
    expect(forStaff.body.error).toContain('nothing was started');
    expect(forStaff.body.error).not.toContain('10.0.0.5');
    const forAdmin = await admin.post('/api/requests', { text: 'Can I take leave from 3 to 7 March?' });
    expect(forAdmin.status).toBe(422);
    expect(forAdmin.body.error).toContain('Could not reach the AI server at http://10.0.0.5:11434/v1.');
  });

  it('shows a question cut off at its limit up to its last whole sentence', async () => {
    useTestModel();
    await addWorkflow('leave-request');
    const cut = 'Is this 1.5 days of leave? ' + 'Please tell me more. '.repeat(20);
    allocator = () => ({ decision: 'ask_clarification', workflow_id: '', confidence: 0.4, question: cut.slice(0, 300), interpretation: '' });
    const { question } = (await mei.post('/api/requests', { text: 'Next week please' })).body as { question: string };
    expect(question).toMatch(/^Is this 1\.5 days of leave\? .*tell me more\.$/);
    expect(question.length).toBeLessThan(300);
  });

  it('says plainly when no AI model is connected', async () => {
    await withoutAiKey(async () => {
      const res = await mei.post('/api/requests', { text: 'Can I take leave from 3 to 7 March?' });
      expect(res.status).toBe(409);
      expect(res.body.error).toContain('No AI model is connected');
    });
  });
});

describe('without an AI key', () => {
  it('tells the web UI, which turns the AI features off', async () => {
    expect((await mei.get('/api/me')).body.aiConnected).toBe(true);
    await withoutAiKey(async () => {
      expect((await mei.get('/api/me')).body.aiConnected).toBe(false);
    });
  });

  it('an AI step fails with a plain message, not the provider\'s', async () => {
    await withoutAiKey(async () => {
      const adapter = new AnthropicAdapter({ defaultModel: 'claude-opus-5-5', refusalFallback: false });
      await expect(adapter.complete({ messages: [{ role: 'user', content: 'Hello' }], jsonSchema: { type: 'object' } })).rejects.toThrow(
        'No AI model is connected',
      );
    });
  });
});
