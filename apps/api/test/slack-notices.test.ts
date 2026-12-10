/** What Nodstep says in Slack of its own accord: approvals with buttons, questions, summaries and proposals. */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_NOTIFICATIONS, type JobDto, type MyNotificationsDto, type SettingsDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { approvals, jobs, triggers, users } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { deliverRuleProposal } from '../src/gateway/deliver';
import { Gateway } from '../src/gateway/inbound';
import { SlackError, testSlack } from '../src/channels/slack/api';
import { ChatGateway as SlackGateway, processChatEvents as processSlackEvents } from '../src/gateway/chat/inbound';
import { slackSignature } from '../src/channels/slack/verify';
import { testOutbox } from '../src/mailer';
import { MockAdapter, useModel, type CompleteRequest } from '../src/model';
import { refreshSettings } from '../src/services/settings';
import { saveWorkflow } from '../src/services/workflows';
import { Client, company, linkSlack, resetDb } from './helpers';

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let gateway: SlackGateway;
let admin: Client;
let mei: Client;

const SECRET = '0123456789abcdef0123456789abcdef';
let aiStep: () => object;
let allocator: (ids: Record<string, string>) => object;
const result = (value: object) => ({ status: 'result', result: value, evidence: [{ field: 'result', source: 'data', quote: 'sample' }], question: '', missing: '', reason: '' });

const readSchema = { type: 'object', properties: { amount: { type: 'number' }, summary: { type: 'string' } }, required: ['amount', 'summary'], additionalProperties: false };
const purchase = (over: object = {}) => ({
  name: 'Purchase request',
  description: 'Buy something for the company.',
  definition: {
    schemaVersion: 1,
    start: 'read',
    nodes: [
      { id: 'read', type: 'ai', name: 'Read the request', instruction: 'Extract the amount.', input: { request: '{{trigger.text}}' }, outputSchema: readSchema },
      { id: 'approve', type: 'approval', name: 'Manager approval', approver: { role: 'business_manager' }, mode: 'approve', title: 'Approve the purchase for {{requester.name}}?', show: [{ label: 'Amount', value: '{{nodes.read.output.amount}}' }], ...over },
    ],
    edges: [{ from: 'read', to: 'approve' }],
  },
});
const ASK = {
  name: 'Ask for the amount',
  description: 'Asks the requester for a number.',
  definition: {
    schemaVersion: 1,
    start: 'ask',
    nodes: [{ id: 'ask', type: 'approval', name: 'Ask', approver: { requester: true }, mode: 'provide_input', title: 'What is the amount?', inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false } }],
    edges: [],
  },
};
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  useModel(null);
  await app.close();
  await pool.end();
});

const link = (email: string, slackUserId: string | null) => linkSlack(email, slackUserId);

async function setUp(workflow: object = purchase()) {
  await resetDb();
  await refreshSettings();
  ({ admin, mei } = await company(app));
  aiStep = () => result({ amount: 3480, summary: 'Two label printers' });
  allocator = (ids) => ({ decision: 'start_workflow', workflow_id: Object.values(ids)[0], confidence: 0.95, question: '', interpretation: 'a purchase request' });
  model = new MockAdapter((req: CompleteRequest) => {
    const system = req.system ?? '';
    if (system.startsWith('You are the allocator')) {
      const listed = JSON.parse(req.messages[0]!.content.match(/<data name="workflows">\n([\s\S]*?)\n<\/data>/)![1]!) as { id: string; name: string }[];
      return allocator(Object.fromEntries(listed.map((w) => [w.name, w.id])));
    }
    return aiStep();
  });
  useModel(model);
  engine = new Engine({ model });
  gateway = new SlackGateway({ model });
  await saveWorkflow(workflow as Parameters<typeof saveWorkflow>[0], null);
  testSlack.respond = (call) => (call.method === 'auth.test' ? { team_id: 'T1', team: 'Acme', user: 'nodstep' } : call.method === 'chat.postMessage' && /^U/.test(String(call.body.channel)) ? { channel: 'D' + call.body.channel } : undefined);
  await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-1111-2222-abcDEF', signingSecret: SECRET });
  await link('boss@acme.test', 'U-BOSS');
  await link('mei@acme.test', 'U-MEI');
  testSlack.calls.length = 0;
  testOutbox.length = 0;
}
beforeEach(() => setUp());

interface Post {
  channel: string;
  text: string;
  thread_ts?: string;
  reply_broadcast?: boolean;
  blocks?: { type: string; elements?: { action_id: string; value: string }[] }[];
  ts?: string;
}
const posts = (channel?: string) => testSlack.calls.filter((c) => c.method === 'chat.postMessage' && (!channel || c.body.channel === channel)).map((c) => c.body as unknown as Post);
const updates = () => testSlack.calls.filter((c) => c.method === 'chat.update').map((c) => c.body as unknown as Post);
const buttons = (post: Post) => (post.blocks ?? []).flatMap((b) => b.elements ?? []).map((e) => e.action_id);
const tsOfCall = (post: Post) => '1700000000.' + String(testSlack.calls.findIndex((c) => c.body === (post as unknown)) + 1).padStart(6, '0');
const mailTo = (address: string) => testOutbox.filter((m) => [m.to].flat().includes(address));

function fromSlack(url: string, body: object, form = false) {
  const payload = form ? 'payload=' + encodeURIComponent(JSON.stringify(body)) : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return app.inject({ method: 'POST', url, payload, headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': slackSignature(SECRET, timestamp, payload) } });
}
/** Press a button under a message the bot posted, as the Slack account `user`. */
function click(post: Post, action: string, user: string, value?: string) {
  const channel = /^U/.test(post.channel) ? 'D' + post.channel : post.channel;
  const button = (post.blocks ?? []).flatMap((b) => b.elements ?? []).find((e) => e.action_id === action);
  return fromSlack('/api/slack/interactions', { type: 'block_actions', team: { id: 'T1' }, user: { id: user }, channel: { id: channel }, message: { ts: tsOfCall(post), thread_ts: post.thread_ts, blocks: post.blocks }, actions: [{ action_id: action, value: value ?? button?.value }] }, true);
}
let sent = 0;
/** A direct message to the bot from a Slack account, optionally in the thread of one of the bot's messages. */
async function dm(user: string, text: string, under?: Post) {
  const ts = '1700000009.' + String(++sent).padStart(6, '0');
  await fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T1', event_id: 'Ev-' + Math.random(), event: { type: 'message', channel_type: 'im', user, channel: 'D' + user, text, ts, ...(under ? { thread_ts: tsOfCall(under) } : {}) } });
  await processSlackEvents(gateway);
  return ts;
}

/** Mei asks in the web UI; the engine runs to wherever it stops. */
async function ask(text = 'Please can I buy two label printers? HKD 3,480.') {
  const res = await mei.post('/api/requests', { subject: 'Label printers', text });
  await engine.runUntilIdle();
  return res.body as { outcome: string; jobId?: string };
}
const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const decision = async () => (await db.select().from(approvals))[0]!;

describe('an approval, for someone who has linked Slack', () => {
  it('arrives in Slack with buttons and not by email, and Approve decides it', async () => {
    const { jobId } = await ask();
    const [notice] = posts('U-BOSS');
    expect(notice!.text).toContain('Approval needed');
    expect(notice!.text).toContain('*Approve the purchase for Mei?*');
    expect(notice!.text).toContain('Amount: 3,480');
    expect(notice!.text).toMatch(/\?item=.*&sig=/);
    expect(buttons(notice!)).toEqual(['approval_approve', 'approval_reject']);
    expect(mailTo('boss@acme.test')).toHaveLength(0);

    expect((await click(notice!, 'approval_approve', 'U-BOSS')).statusCode).toBe(200);
    expect(await decision()).toMatchObject({ decision: 'approved', channel: 'slack' });
    expect(updates().at(-1)!.text).toBe('You approved this.');
    expect(JSON.stringify(updates().at(-1)!.blocks)).not.toContain('approval_approve');
    await engine.runUntilIdle();
    expect((await job(jobId!)).status).toBe('completed');
  });

  it('is rejected by its other button', async () => {
    const { jobId } = await ask();
    await click(posts('U-BOSS')[0]!, 'approval_reject', 'U-BOSS');
    expect(await decision()).toMatchObject({ decision: 'rejected', channel: 'slack' });
    await engine.runUntilIdle();
    expect((await job(jobId!)).steps.at(-1)).toMatchObject({ outcome: 'rejected' });
  });

  it('is decided only by someone who may: not the requester, not a stranger, and not twice', async () => {
    await ask();
    const notice = posts('U-BOSS')[0]!;
    // The requester got hold of the button's id.
    await click(notice, 'approval_approve', 'U-MEI');
    expect((await decision()).decision).toBeNull();
    expect(posts().at(-1)!.text).toMatch(/not yours to decide/);
    await click(notice, 'approval_approve', 'U-NOBODY');
    expect((await decision()).decision).toBeNull();

    await click(notice, 'approval_reject', 'U-BOSS');
    await click(notice, 'approval_approve', 'U-BOSS');
    expect((await decision()).decision).toBe('rejected');
    expect(posts().at(-1)!.text).toMatch(/no longer waiting/);
  });

  it('is not decided by typing in its thread', async () => {
    await ask();
    const notice = posts('U-BOSS')[0]!;
    await dm('U-BOSS', 'Approve', notice);
    expect((await decision()).decision).toBeNull();
    expect(posts().at(-1)!.text).toMatch(/not taken that as a decision/);
    expect(await db.select().from(triggers)).toHaveLength(1);
  });

  it('kept to the web UI has no buttons, and a made-up click decides nothing', async () => {
    await setUp(purchase({ uiOnly: true }));
    await ask();
    const notice = posts('U-BOSS')[0]!;
    expect(buttons(notice)).toEqual([]);
    expect(notice.text).toContain('can only be made in Nodstep');
    const [approval] = await db.select().from(approvals);
    await click(notice, 'approval_approve', 'U-BOSS', approval!.id);
    expect((await decision()).decision).toBeNull();
    expect(posts().at(-1)!.text).toMatch(/must be decided in the web UI/);
  });

  it('that asks for information is answered in Nodstep, not with a button', async () => {
    await setUp(ASK);
    await ask();
    const notice = posts('U-MEI')[0]!;
    expect(notice.text).toContain('Information needed');
    expect(notice.text).toContain('Answer it in Nodstep:');
    expect(buttons(notice)).toEqual([]);
  });

  it('goes by email to those who have not linked, and to anyone Slack cannot reach', async () => {
    await link('boss@acme.test', null);
    await ask();
    expect(posts('U-BOSS')).toHaveLength(0);
    expect(mailTo('boss@acme.test').at(-1)!.subject).toContain('Approval needed');

    await setUp();
    testSlack.respond = (call) => {
      if (call.method === 'chat.postMessage') throw new SlackError('channel_not_found', 'Slack could not find that conversation.');
      return undefined;
    };
    await ask();
    expect(mailTo('boss@acme.test').at(-1)!.subject).toContain('Approval needed');
  });
});

describe('a question from the AI in a running job', () => {
  it('is asked in Slack and answered by a reply in its thread', async () => {
    aiStep = () => ({ status: 'needs_human', result: null, evidence: [], question: 'Is HKD or USD meant?', missing: 'the currency', reason: 'The request gives no currency.' });
    const { jobId } = await ask();
    const question = posts().find((p) => p.text.includes('Is HKD or USD meant?'))!;
    expect(question).toBeDefined();
    expect(question.text).toContain('Reply in this thread with your decision');
    const asked = question.channel;

    aiStep = () => result({ amount: 3480, summary: 'Two label printers' });
    // Someone else cannot answer it, even in a thread with the same timestamp in their own conversation.
    await dm(asked === 'U-BOSS' ? 'U-MEI' : 'U-BOSS', 'USD', question);
    expect((await job(jobId!)).currentStep).toBe('Read the request');

    await dm(asked, 'HKD', question);
    expect(posts().at(-1)!.text).toMatch(/job carries on/);
    await engine.runUntilIdle();
    expect((await job(jobId!)).currentStep).toBe('Manager approval');
  });
});

describe('for the requester of a job asked for in Slack', () => {
  /** A reply typed by Mei in the thread of her own request. */
  async function inRequestThread(requestTs: string, text: string) {
    await fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T1', event_id: 'Ev-' + Math.random(), event: { type: 'message', channel_type: 'im', user: 'U-MEI', channel: 'DU-MEI', text, ts: '1700000010.' + String(++sent).padStart(6, '0'), thread_ts: requestTs } });
    await processSlackEvents(gateway);
  }

  it('an approval is asked in the thread of the request only, not also in the conversation', async () => {
    await setUp(ASK);
    const ts = await dm('U-MEI', 'I need to give an amount.');
    await engine.runUntilIdle();
    const notice = posts().find((p) => p.text.includes('Information needed'))!;
    expect(notice).toMatchObject({ channel: 'DU-MEI', thread_ts: ts });
    expect(notice.reply_broadcast).toBeUndefined();
    expect(posts('U-MEI')).toHaveLength(0);
  });

  it('an approval for someone else still goes to their own conversation, not into the thread', async () => {
    const ts = await dm('U-MEI', 'Please can I buy two label printers?');
    await engine.runUntilIdle();
    const [notice] = posts('U-BOSS');
    expect(notice!.thread_ts).toBeUndefined();
    expect(posts().filter((p) => p.thread_ts === ts).every((p) => !p.text.includes('Approval needed'))).toBe(true);
  });

  it('a question from the AI is asked in the thread, and answered by a reply there', async () => {
    await setUp(purchase());
    const workflow = purchase() as { definition: { nodes: Record<string, unknown>[] } };
    workflow.definition.nodes[0]!.escalateTo = { requester: true };
    await saveWorkflow(workflow as Parameters<typeof saveWorkflow>[0], null);
    allocator = (ids) => ({ decision: 'start_workflow', workflow_id: Object.values(ids).at(-1), confidence: 0.95, question: '', interpretation: 'a purchase request' });
    aiStep = () => ({ status: 'needs_human', result: null, evidence: [], question: 'Is HKD or USD meant?', missing: 'the currency', reason: 'The request gives no currency.' });
    const ts = await dm('U-MEI', 'Please can I buy two label printers? 3,480.');
    await engine.runUntilIdle();
    const question = posts().find((p) => p.text.includes('Is HKD or USD meant?'))!;
    expect(question).toMatchObject({ channel: 'DU-MEI', thread_ts: ts });
    expect(question.text).toContain('Reply in the thread of your request');

    aiStep = () => result({ amount: 3480, summary: 'Two label printers' });
    await inRequestThread(ts, 'HKD');
    expect(posts().at(-1)!.text).toMatch(/job carries on/);
    await engine.runUntilIdle();
    const [started] = await db.select().from(jobs);
    expect((await job(started!.id)).currentStep).toBe('Manager approval');
  });

  it('falls back to their own conversation when the thread cannot take it', async () => {
    await setUp(ASK);
    const ts = await dm('U-MEI', 'I need to give an amount.');
    testSlack.respond = (call) => {
      if (call.method === 'chat.postMessage' && call.body.thread_ts === ts && call.body.blocks) throw new SlackError('thread_not_found', 'gone');
      return call.method === 'chat.postMessage' && /^U/.test(String(call.body.channel)) ? { channel: 'D' + call.body.channel } : undefined;
    };
    await engine.runUntilIdle();
    expect(posts('U-MEI').find((p) => p.text.includes('Information needed'))).toBeDefined();
    expect(mailTo('mei@acme.test')).toHaveLength(0);
  });
});

describe('for the requester of a job asked for by email', () => {
  const email = (body: string) =>
    ['Authentication-Results: mx.acme.test; spf=pass smtp.mailfrom=acme.test; dmarc=pass header.from=acme.test', 'From: mei@acme.test', 'To: ai@acme.test', 'Subject: Label printers', 'Message-ID: <in-' + ++sent + '@mail.acme.test>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');

  it('an approval is asked by email, even though they linked Slack', async () => {
    await setUp(ASK);
    expect((await new Gateway({ model }).receive(email('I need to give an amount.'))).disposition).toBe('job_started');
    await engine.runUntilIdle();
    expect(mailTo('mei@acme.test').at(-1)!.subject).toContain('Information needed');
    expect(posts().filter((p) => p.text.includes('Information needed'))).toHaveLength(0);
  });

  it('an approval for someone else still goes to their Slack', async () => {
    await new Gateway({ model }).receive(email('Please can I buy two label printers? HKD 3,480.'));
    await engine.runUntilIdle();
    expect(posts('U-BOSS')[0]!.text).toContain('Approval needed');
    expect(mailTo('boss@acme.test')).toHaveLength(0);
  });
});

describe('how a job ended', () => {
  it('is told in Slack to a requester who has linked it', async () => {
    await ask();
    await click(posts('U-BOSS')[0]!, 'approval_approve', 'U-BOSS');
    await engine.runUntilIdle();
    const summary = posts('U-MEI').at(-1)!;
    expect(summary.text).toContain('Completed: Purchase request');
    expect(summary.text).toContain('2. Manager approval: Approved by Bo Boss');
    expect(mailTo('mei@acme.test')).toHaveLength(0);
  });

  it('is told in the thread of the request when it was made in Slack', async () => {
    const ts = await dm('U-MEI', 'Please can I buy two label printers?');
    await engine.runUntilIdle();
    await click(posts('U-BOSS')[0]!, 'approval_approve', 'U-BOSS');
    await engine.runUntilIdle();
    const summary = posts().at(-1)!;
    expect(summary).toMatchObject({ channel: 'DU-MEI', thread_ts: ts });
    expect(summary.text).toContain('Completed: Purchase request');
  });
});

describe('a proposal from the AI', () => {
  const origin = { jobId: 'j', jobNumber: 7, workflowId: 'w', nodeId: 'read', workflowName: 'Purchase request', nodeName: 'Read the request', question: 'HKD or USD?', decision: 'HKD', decidedBy: 'Bo Boss', conflicts: [] };

  it('goes to Slack for the linked and by email for the rest, in the same words', async () => {
    const people = await db.select({ id: users.id, email: users.email }).from(users);
    await deliverRuleProposal(people, { text: 'Amounts without a currency are in HKD.', origin } as Parameters<typeof deliverRuleProposal>[1]);
    expect(posts('U-BOSS')[0]!.text).toContain('*A rule is proposed from JOB-7*');
    expect(posts('U-BOSS')[0]!.text).toContain('Proposed rule: Amounts without a currency are in HKD.');
    const mail = testOutbox.at(-1)!;
    expect([mail.to].flat().sort()).toEqual(['admin@acme.test', 'sam@acme.test']);
    expect(mail.subject).toBe('A rule is proposed from JOB-7');

  });
});

describe('notification settings', () => {
  const company = (choices: Partial<Record<string, { email: boolean; chat: boolean }>>) =>
    admin.call('PUT', '/api/settings/notifications', { ...DEFAULT_NOTIFICATIONS, ...choices });
  const mine = (email: string, choices: object) => db.update(users).set({ notifications: choices }).where(eq(users.email, email));

  it('are set by a system admin for everyone, and by each person for themselves', async () => {
    expect(((await admin.get('/api/settings')).body as SettingsDto).notifications).toEqual({ source: 'environment', choices: DEFAULT_NOTIFICATIONS, chat: 'Slack' });
    expect((await mei.call('PUT', '/api/settings/notifications', DEFAULT_NOTIFICATIONS)).status).toBe(403);
    const saved = await company({ job_started: { email: false, chat: true } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((saved.body as SettingsDto).notifications).toMatchObject({ source: 'saved', choices: { job_started: { email: false, chat: true } } });

    // Only system admins hear of proposed rules, so only they are offered the choice.
    const meis = (await mei.get('/api/me/notifications')).body as MyNotificationsDto;
    expect(meis.events).toEqual(['job_started', 'job_finished', 'waiting', 'reminder']);
    expect(meis).toMatchObject({ mine: {}, chat: { name: 'Slack', linked: true }, company: { job_started: { email: false, chat: true } } });
    expect(((await admin.get('/api/me/notifications')).body as MyNotificationsDto).events).toContain('rule_proposal');

    const chose = await mei.call('PUT', '/api/me/notifications', { job_started: { email: true }, job_finished: {} });
    expect(chose.status, JSON.stringify(chose.body)).toBe(200);
    expect((chose.body as MyNotificationsDto).mine).toEqual({ job_started: { email: true } });
    expect((await mei.call('PUT', '/api/me/notifications', { job_started: { fax: true } })).status).toBe(400);

    // Cleared, everyone is told of everything again.
    expect(((await admin.del('/api/settings/notifications')).body as SettingsDto).notifications).toEqual({ source: 'environment', choices: DEFAULT_NOTIFICATIONS, chat: 'Slack' });
  });

  it('turned off in Slack for a started request, tell the requester by email instead', async () => {
    await company({ job_started: { email: true, chat: false } });
    const ts = await dm('U-MEI', 'Please can I buy two label printers?');
    expect(posts('DU-MEI').filter((p) => p.thread_ts === ts && p.text.includes('started the Purchase request workflow'))).toHaveLength(0);
    expect(mailTo('mei@acme.test').at(-1)!.subject).toMatch(/Started: Purchase request/);

    // Her own choice wins over the company's.
    await mine('mei@acme.test', { job_started: { chat: true, email: false } });
    testOutbox.length = 0;
    const again = await dm('U-MEI', 'And two more, please.');
    expect(posts('DU-MEI').find((p) => p.thread_ts === again)!.text).toContain('started the Purchase request workflow');
    expect(mailTo('mei@acme.test')).toHaveLength(0);
  });

  it('turned off both ways, tell nobody, and the approval still waits in the inbox', async () => {
    await mine('boss@acme.test', { waiting: { email: false, chat: false } });
    await ask();
    expect(posts('U-BOSS')).toHaveLength(0);
    expect(mailTo('boss@acme.test')).toHaveLength(0);
    expect((await db.select().from(approvals))).toHaveLength(1);

    // Slack turned off alone: the approval comes by email.
    await setUp();
    await mine('boss@acme.test', { waiting: { chat: false } });
    await ask();
    expect(posts('U-BOSS')).toHaveLength(0);
    expect(mailTo('boss@acme.test').at(-1)!.subject).toContain('Approval needed');
  });

  it('turned off for how a job ended, send no summary', async () => {
    await company({ job_finished: { email: false, chat: false } });
    await ask();
    await click(posts('U-BOSS')[0]!, 'approval_approve', 'U-BOSS');
    await engine.runUntilIdle();
    expect(posts('U-MEI').filter((p) => p.text.includes('Completed: Purchase request'))).toHaveLength(0);
    expect(mailTo('mei@acme.test')).toHaveLength(0);
  });
});
