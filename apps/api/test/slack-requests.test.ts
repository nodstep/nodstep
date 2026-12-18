/** Requests from Slack: a direct message starts a job, and threads carry the conversation. */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, JobDto, ReceivedEmailDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { chatEvents, jobs, messages, triggers, users, workflows } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { testSlack, typedText } from '../src/channels/slack/api';
import { CHAT_MESSAGES_PER_HOUR as SLACK_MESSAGES_PER_HOUR, ChatGateway as SlackGateway, processChatEvents as processSlackEvents } from '../src/gateway/chat/inbound';
import { slackSignature } from '../src/channels/slack/verify';
import { testOutbox } from '../src/mailer';
import { MockAdapter, useModel, type CompleteRequest } from '../src/model';
import { authForUser } from '../src/auth/session';
import { startJob } from '../src/services/jobs';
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

/** What the mock model answers, per kind of call. */
let allocator: (ids: Record<string, string>) => object;

const start = (name: string, confidence = 0.95) => (ids: Record<string, string>) => ({ decision: 'start_workflow', workflow_id: ids[name], confidence, question: '', interpretation: 'a purchase request for label printers' });
const nothingFits = () => ({ decision: 'no_workflow', workflow_id: '', confidence: 0.9, question: '', interpretation: 'a request to book a courier' });
const result = (value: object) => ({ status: 'result', result: value, evidence: [{ field: 'result', source: 'data', quote: 'sample' }], question: '', missing: '', reason: '' });

const PURCHASE = {
  name: 'Purchase request',
  description: 'Buy something for the company.',
  definition: {
    schemaVersion: 1,
    start: 'receipt',
    nodes: [
      { id: 'receipt', type: 'wait', name: 'Wait for the receipt', event: 'reply', timeoutAfter: { days: 14 } },
      { id: 'thanks', type: 'action', name: 'Confirm the receipt', action: 'notify_internal', params: { to: '{{requester.email}}', subject: 'Receipt received', body: 'Thanks: {{nodes.receipt.output.payload.text}}' } },
    ],
    edges: [{ from: 'receipt', to: 'thanks', when: 'event' }],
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

beforeEach(async () => {
  await resetDb();
  await refreshSettings();
  ({ admin, mei } = await company(app));
  allocator = start('Purchase request');
  model = new MockAdapter((req: CompleteRequest) => {
    const system = req.system ?? '';
    if (system.startsWith('You are the allocator')) {
      const listed = JSON.parse(req.messages[0]!.content.match(/<data name="workflows">\n([\s\S]*?)\n<\/data>/)![1]!) as { id: string; name: string }[];
      return allocator(Object.fromEntries(listed.map((w) => [w.name, w.id])));
    }
    return result({ destination: 'Kwun Tong' });
  });
  useModel(model);
  engine = new Engine({ model });
  gateway = new SlackGateway({ model });
  await saveWorkflow(PURCHASE, null);

  testSlack.respond = (call) => (call.method === 'auth.test' ? { team_id: 'T1', team: 'Acme', user: 'nodstep' } : undefined);
  await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-1111-2222-abcDEF', signingSecret: SECRET });
  // Mei and Sam have linked their Slack accounts.
  await linkSlack('mei@acme.test', 'U-MEI', 'Mei');
  await linkSlack('sam@acme.test', 'U-SAM', 'Sam');
  testSlack.calls.length = 0;
  testOutbox.length = 0;
  sent = 0;
});

function fromSlack(url: string, body: object, form = false) {
  const payload = form ? 'payload=' + encodeURIComponent(JSON.stringify(body)) : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return app.inject({
    method: 'POST',
    url,
    payload,
    headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': slackSignature(SECRET, timestamp, payload) },
  });
}

let sent = 0;
const tsOf = (n: number) => '1700000001.' + String(n).padStart(6, '0');
/** A direct message to the bot. Returns its timestamp, which is its id in Slack. */
async function dm(text: string, opts: { user?: string; thread?: string; ts?: string; blocks?: object[] } = {}): Promise<string> {
  const user = opts.user ?? 'U-MEI';
  const ts = opts.ts ?? tsOf(++sent);
  await fromSlack('/api/slack/events', {
    type: 'event_callback',
    team_id: 'T1',
    event_id: 'Ev-' + Math.random(),
    event: { type: 'message', channel_type: 'im', user, channel: 'D' + user, text, ts, ...(opts.thread ? { thread_ts: opts.thread } : {}), ...(opts.blocks ? { blocks: opts.blocks } : {}) },
  });
  await processSlackEvents(gateway);
  return ts;
}
/** What happened to the most recent delivery from Slack. */
const outcome = async () => (await db.select().from(chatEvents)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1)!.outcome;

interface Post {
  channel: string;
  text: string;
  thread_ts?: string;
  blocks?: { type: string; elements?: { action_id: string; value: string }[] }[];
  ts?: string;
}
const posts = () => testSlack.calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body as unknown as Post);
const lastPost = () => posts().at(-1)!;

const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const allJobs = () => db.select().from(jobs);
const allocatorCalls = () => model.calls.filter((c) => c.system?.startsWith('You are the allocator')).length;

describe('a request by direct message', () => {
  it('starts the workflow that fits and answers in a thread under the request', async () => {
    const ts = await dm('Please can I buy two label printers? HKD 3,480.');
    expect(await outcome()).toBe('job_started');
    const [started] = await allJobs();
    expect(lastPost()).toMatchObject({ channel: 'DU-MEI', thread_ts: ts });
    expect(lastPost().text).toContain('started the Purchase request workflow as JOB-' + started!.number);
    expect(lastPost().text).toContain('/jobs/' + started!.id);
    expect((await job(started!.id)).trigger).toMatchObject({ source: 'slack', text: 'Please can I buy two label printers? HKD 3,480.', subject: 'Please can I buy two label printers? HKD 3,480.' });
    // Asked in Slack, answered in Slack: no email about it.
    expect(testOutbox).toHaveLength(0);
    expect(((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action)).toContain('request.asked');
  });

  it('acts on a message once, however often Slack delivers it', async () => {
    const ts = await dm('Two label printers please.');
    await dm('Two label printers please.', { ts });
    expect(await outcome()).toBe('duplicate');
    expect(await allJobs()).toHaveLength(1);
    expect(allocatorCalls()).toBe(1);
  });

  it('reads what the person typed, not how Slack wraps links and symbols', async () => {
    expect(typedText('Order from <https://shop.example/a?b=1&amp;c=2|the shop> &lt;today&gt; &amp; tell <mailto:sam@acme.test|sam@acme.test>')).toBe(
      'Order from the shop (https://shop.example/a?b=1&c=2) <today> & tell sam@acme.test',
    );
    expect(typedText('See <https://shop.example/a>')).toBe('See https://shop.example/a');
  });

  it('reads a table pasted into the message, which Slack sends only in its blocks', async () => {
    const rich = (text: string) => ({ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text, style: { bold: true } }] }] });
    const ts = await dm('Please buy these:, with interactive elements', {
      blocks: [
        { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'Please buy these:' }] }] },
        { type: 'table', rows: [[rich('Label printer'), rich('2')], [{ type: 'raw_text', text: 'Tape <A&B>' }, { type: 'raw_text', text: '10' }]] },
      ],
    });
    expect(await outcome()).toBe('job_started');
    const [started] = await allJobs();
    expect(((await job(started!.id)).trigger as { text: string }).text).toBe('Please buy these:\n\nLabel printer | 2\nTape <A&B> | 10');
    expect(lastPost().thread_ts).toBe(ts);
  });

  it('says when no workflow fits, and drafts nothing', async () => {
    allocator = nothingFits;
    const ts = await dm('Please book a courier to Kwun Tong.');
    expect(await outcome()).toBe('no_workflow');
    expect(lastPost()).toMatchObject({ thread_ts: ts });
    expect(lastPost().text).toContain('There is no workflow for this yet, so nothing was started.');
    expect(lastPost().text).toContain('A business manager can add one.');
    expect(lastPost().blocks).toBeUndefined();
    expect(model.calls.filter((c) => c.system?.startsWith('You are the workflow creator'))).toHaveLength(0);
    expect(await allJobs()).toHaveLength(0);
  });

  it('says so when there is nothing to do, or no workflow the person may start', async () => {
    allocator = () => ({ decision: 'not_a_job', workflow_id: '', confidence: 0.9, question: '', interpretation: '' });
    await dm('thanks!');
    expect(await outcome()).toBe('not_a_job');
    expect(lastPost().text).toMatch(/did not find anything to do/);
    expect(await allJobs()).toHaveLength(0);
  });

  it('does not put the name of a workflow or a request into Slack as a link or a mention', async () => {
    allocator = (ids) => ({ ...start('Purchase request')(ids), interpretation: 'a request <!channel> <https://evil.example|click here>' });
    await dm('Printers.');
    expect(lastPost().text).toContain('&lt;!channel&gt; &lt;https://evil.example|click here&gt;');
  });

  it('keeps Slack messages off the Received email page', async () => {
    await dm('Two label printers please.');
    expect((await admin.get('/api/received-email')).body as ReceivedEmailDto[]).toHaveLength(0);
    expect(await db.select().from(messages).where(eq(messages.channel, 'slack'))).toHaveLength(1);
  });

  it('stops acting on one person\'s messages past the hourly limit, and says so once', async () => {
    await db.insert(messages).values(
      Array.from({ length: SLACK_MESSAGES_PER_HOUR }, (_, i) => ({ direction: 'inbound' as const, channel: 'slack' as const, messageId: 'slack.DU-MEI.old' + i, from: 'mei@acme.test' })),
    );
    await dm('Two label printers please.');
    await dm('And two more.');
    expect(await outcome()).toBe('limited');
    expect(posts()).toHaveLength(1);
    expect(lastPost().text).toMatch(/more messages than I act on in an hour/);
    expect(allocatorCalls()).toBe(0);
    expect(await allJobs()).toHaveLength(0);
    // Someone else is not held back by it.
    await dm('Two label printers please.', { user: 'U-SAM' });
    expect(await outcome()).toBe('job_started');
  });
});

describe('a question from the AI', () => {
  beforeEach(() => {
    allocator = () => ({ decision: 'ask_clarification', workflow_id: '', confidence: 0.5, question: 'Is this a purchase or a leave request?', interpretation: '' });
  });

  it('is asked in the thread, and an answer there carries the request on', async () => {
    const ts = await dm('Printers?');
    expect(await outcome()).toBe('clarifying');
    expect(lastPost()).toMatchObject({ thread_ts: ts });
    expect(lastPost().text).toContain('Is this a purchase or a leave request?');

    allocator = start('Purchase request');
    await dm('A purchase: two label printers.', { thread: ts });
    expect(await outcome()).toBe('job_started');
    const [started] = await allJobs();
    const text = ((await job(started!.id)).trigger as { text: string }).text;
    expect(text).toContain('Printers?');
    expect(text).toContain('A purchase: two label printers.');
    expect(await db.select().from(triggers)).toHaveLength(1);
    expect(lastPost().thread_ts).toBe(ts);
  });

  it('is also answered by the next message outside the thread, once', async () => {
    const ts = await dm('Printers?');
    allocator = start('Purchase request');
    await dm('A purchase: two label printers.');
    expect(await outcome()).toBe('job_started');
    expect(await db.select().from(triggers)).toHaveLength(1);
    // The answer goes where the question was.
    expect(lastPost().thread_ts).toBe(ts);

    // The question is settled, so the message after that is a request of its own.
    const next = await dm('And a leave request for Friday.');
    expect(await db.select().from(triggers)).toHaveLength(2);
    expect(lastPost().thread_ts).toBe(next);
  });
});

describe('a reply in the thread of a job', () => {
  it('reaches the step that waits for it', async () => {
    const ts = await dm('Two label printers please.');
    await engine.runUntilIdle();
    const [started] = await allJobs();
    await dm('Here is the receipt: HKD 3,480 from Fortress.', { thread: ts });
    expect(await outcome()).toBe('event_delivered');
    await engine.runUntilIdle();
    expect((await job(started!.id)).status).toBe('completed');
    expect(testOutbox.at(-1)!.text).toContain('Thanks: Here is the receipt: HKD 3,480 from Fortress.');

    await dm('One more thing.', { thread: ts });
    expect(await outcome()).toBe('recorded');
    expect(lastPost().text).toMatch(/not waiting for anything from you/);
  });
});

describe('the message that starts a job', () => {
  /** A request as the gateway stores it, before it has started anything. */
  const stored = async (ts: string, jobId: string | null = null) =>
    (await db.insert(messages).values({ direction: 'inbound', channel: 'slack', messageId: 'slack.DU-MEI.' + ts, from: 'mei@acme.test', authorText: 'Two label printers please.', jobId }).returning())[0]!;
  const startAsMei = async (messageId: string) => {
    const [user] = await db.select().from(users).where(eq(users.email, 'mei@acme.test'));
    const [workflow] = await db.select().from(workflows).where(eq(workflows.name, 'Purchase request'));
    return startJob((await authForUser(user!.id))!, workflow!.id, { source: 'slack', text: 'Two label printers please.', messageId });
  };
  const ownerOf = async (id: string) => (await db.select().from(messages).where(eq(messages.id, id)))[0]!.jobId;

  // The worker may run the first step before the requester has been told the job started.
  // A step that reads the request's attachments must find the message already the job's.
  it('is the job\'s as soon as the job exists', async () => {
    const message = await stored(tsOf(1));
    const started = await startAsMei(message.id);
    expect(await ownerOf(message.id)).toBe(started.id);
  });

  it('stays with the job that already has it', async () => {
    const first = await startAsMei((await stored(tsOf(2))).id);
    const message = await stored(tsOf(3), first.id);
    await startAsMei(message.id);
    expect(await ownerOf(message.id)).toBe(first.id);
  });
});
