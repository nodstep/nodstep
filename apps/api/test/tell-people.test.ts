/**
 * "Tell people": a step names people as
 * approvers are named, and Nodstep reaches each where they are told,
 * with files. The requester hears back the way they asked; the message that
 * a job has finished follows the same rule.
 */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { InboxItemDto, JobDto, JobSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { messages, triggers, users } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { SlackError, testSlack } from '../src/channels/slack/api';
import { testOutbox } from '../src/mailer';
import { MockAdapter } from '../src/model';
import { refreshSettings } from '../src/services/settings';
import { Client, company, linkSlack, resetDb } from './helpers';

const SECRET = '0123456789abcdef0123456789abcdef';

let app: FastifyInstance;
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
  await refreshSettings();
  ({ admin, manager, mei } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  testSlack.respond = (call) =>
    call.method === 'auth.test'
      ? { team_id: 'T1', team: 'Acme', user: 'nodstep' }
      : call.method === 'files.getUploadURLExternal'
        ? { upload_url: 'https://files.slack.test/upload/' + String(call.body.filename), file_id: 'F-' + String(call.body.filename) }
        : call.method === 'chat.postMessage'
          ? { channel: String(call.body.channel).startsWith('U-') ? 'D' + String(call.body.channel) : String(call.body.channel) }
          : undefined;
  await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-1111-2222-abcDEF', signingSecret: SECRET });
  // Mei (the requester) and Sam have linked Slack; Bo, the manager, has not.
  await linkSlack('mei@acme.test', 'U-MEI', 'Mei');
  await linkSlack('sam@acme.test', 'U-SAM', 'Sam');
  testSlack.calls.length = 0;
  testOutbox.length = 0;
});

/* ---------- Helpers ---------- */

const tellStep = (to: unknown) => ({
  id: 'tell',
  type: 'action',
  name: 'Tell them',
  action: 'tell_people',
  params: {
    to,
    subject: 'Labels for {{trigger.text}}',
    message: 'The labels are ready.',
    attachments: [{ type: 'text', filename: 'labels.txt', text: 'RC-42 labels' }],
  },
});

/** A check by the requester, then the step: the check holds the job while a test says how the request came. */
async function start(to: unknown): Promise<string> {
  const saved = await admin.post('/api/workflows', {
    name: 'Tell ' + Math.random().toString(36).slice(2, 7),
    definition: {
      schemaVersion: 1,
      start: 'ok',
      nodes: [{ id: 'ok', type: 'approval', name: 'Ready?', approver: { requester: true }, mode: 'approve', title: 'Go on?' }, tellStep(to)],
      edges: [{ from: 'ok', to: 'tell', when: 'approved' }],
    },
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text: 'RC-42' })).body as JobSummaryDto;
  await engine.runUntilIdle();
  return started.id;
}

/** Record that the job's request came by email or in Slack, as the gateways do. */
async function askedBy(jobId: string, channel: 'email' | 'slack'): Promise<string> {
  const messageId = channel === 'slack' ? 'slack.DU-MEI.1700000001.000001' : '<request-1@mail.acme.test>';
  const [message] = await db.insert(messages).values({ direction: 'inbound', channel, messageId, from: 'mei@acme.test', authorText: 'RC-42', jobId }).returning();
  const [mine] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'mei@acme.test'));
  await db.insert(triggers).values({ messageId: message!.id, senderUserId: mine!.id, status: 'allocated', jobId });
  return messageId;
}

async function goOn(): Promise<void> {
  const item = ((await mei.get('/api/inbox')).body as InboxItemDto[]).find((i) => i.kind === 'approval')!;
  testSlack.calls.length = 0;
  testOutbox.length = 0;
  expect((await mei.post('/api/approvals/' + item.id + '/decide', { decision: 'approved' })).status).toBe(200);
  await engine.runUntilIdle();
}

const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const told = async (id: string) => (await job(id)).steps.find((s) => s.nodeId === 'tell')!.output as { told: { email: string; via: string }[]; attached: string[] };
const calls = (method: string) => testSlack.calls.filter((c) => c.method === method).map((c) => c.body);
const mailTo = (email: string) => testOutbox.filter((m) => [m.to].flat().includes(email));
const labelsMail = (email: string) => mailTo(email).filter((m) => /Labels for RC-42/.test(m.subject));

/* ---------- Tests ---------- */

describe('Tell people', () => {
  it.each(['direct_manager', 'manager'])('tells the direct manager, or the otherwise group, when written as "%s"', async (key) => {
    const id = await start({ [key]: true, otherwise: 'business_manager' });
    await goOn();
    expect((await told(id)).told).toEqual([{ email: 'boss@acme.test', via: 'email' }]);
  });

  it('tells each person where they are told, with the files: Slack if linked, otherwise email', async () => {
    const id = await start([{ requester: true }, { role: 'business_manager' }, { user: 'sam@acme.test' }]);
    await goOn();
    expect((await job(id)).status).toBe('completed');
    expect(await told(id)).toEqual({
      told: [
        { email: 'mei@acme.test', via: 'slack' },
        { email: 'sam@acme.test', via: 'slack' },
        { email: 'boss@acme.test', via: 'email' },
      ],
      attached: ['labels.txt'],
    });

    // In Slack: the file is handed over first, then the message, then the file is shown under it.
    const order = testSlack.calls.map((c) => c.method).filter((m) => m !== 'users.info');
    expect(order.slice(0, 4)).toEqual(['files.getUploadURLExternal', 'upload', 'chat.postMessage', 'files.completeUploadExternal']);
    const posted = calls('chat.postMessage').filter((b) => String(b.text).includes('Labels for RC-42'));
    expect(posted.map((b) => b.channel).sort()).toEqual(['U-MEI', 'U-SAM']);
    expect(String(posted[0]!.text)).toContain('The labels are ready.');
    expect(calls('files.completeUploadExternal')).toContainEqual({ files: [{ id: 'F-labels.txt', title: 'labels.txt' }], channel_id: 'DU-MEI' });

    // By email, the manager, with the file attached.
    expect(labelsMail('boss@acme.test')[0]!.attachments!.map((a) => a.filename)).toEqual(['labels.txt']);
    expect(labelsMail('mei@acme.test')).toEqual([]);
  });

  it('answers a requester who asked by email by email, though they linked Slack, and so is the job-finished message', async () => {
    const id = await start({ requester: true });
    const request = await askedBy(id, 'email');
    await goOn();
    expect(await told(id)).toMatchObject({ told: [{ email: 'mei@acme.test', via: 'email' }] });
    const [mail] = labelsMail('mei@acme.test');
    expect(mail!.inReplyTo).toBe(request);
    expect(mail!.attachments!.map((a) => a.filename)).toEqual(['labels.txt']);
    // How the job ended: by email too, not in Slack.
    expect(mailTo('mei@acme.test').some((m) => /Completed:/.test(m.subject))).toBe(true);
    expect(calls('chat.postMessage')).toEqual([]);
  });

  it('answers a requester who asked in Slack in the thread of the request, with the files there', async () => {
    const id = await start({ requester: true });
    await askedBy(id, 'slack');
    await goOn();
    expect(await told(id)).toMatchObject({ told: [{ email: 'mei@acme.test', via: 'slack' }] });
    const posted = calls('chat.postMessage');
    expect(posted.find((b) => String(b.text).includes('Labels for RC-42'))).toMatchObject({ channel: 'DU-MEI', thread_ts: '1700000001.000001' });
    expect(calls('files.completeUploadExternal')).toEqual([{ files: [{ id: 'F-labels.txt', title: 'labels.txt' }], channel_id: 'DU-MEI', thread_ts: '1700000001.000001' }]);
    // The job-finished message, in the same thread.
    expect(posted.find((b) => String(b.text).includes('Completed:'))).toMatchObject({ channel: 'DU-MEI', thread_ts: '1700000001.000001' });
    expect(mailTo('mei@acme.test')).toEqual([]);
  });

  it('emails a person instead, with nothing half-sent in Slack, when Slack will not take the files', async () => {
    const before = testSlack.respond!;
    testSlack.respond = (call) => {
      if (call.method === 'files.getUploadURLExternal') throw new SlackError('missing_scope', 'The Slack app lacks a permission it needs.');
      return before(call);
    };
    try {
      const id = await start({ requester: true });
      await goOn();
      expect(await told(id)).toMatchObject({ told: [{ email: 'mei@acme.test', via: 'email' }] });
      expect(calls('chat.postMessage').filter((b) => String(b.text).includes('Labels for RC-42'))).toEqual([]);
      expect(labelsMail('mei@acme.test')[0]!.attachments!.map((a) => a.filename)).toEqual(['labels.txt']);
    } finally {
      testSlack.respond = before;
    }
  });

  it('tells everyone by email when Slack is not connected, in one email', async () => {
    await admin.call('DELETE', '/api/channel-settings/slack');
    await refreshSettings();
    const id = await start([{ requester: true }, { user: 'sam@acme.test' }]);
    await goOn();
    expect((await told(id)).told).toEqual([
      { email: 'mei@acme.test', via: 'email' },
      { email: 'sam@acme.test', via: 'email' },
    ]);
    const sent = testOutbox.filter((m) => /Labels for RC-42/.test(m.subject));
    expect(sent).toHaveLength(1);
    expect([sent[0]!.to].flat().sort()).toEqual(['mei@acme.test', 'sam@acme.test']);
  });

  it('reaches only people with an account', async () => {
    const stranger = await start({ user: 'stranger@gmail.com' });
    await goOn();
    expect((await job(stranger)).status).toBe('failed');
    expect((await job(stranger)).error).toMatch(/does not exist/);

    // Nor a typed address: the step names people, never addresses.
    expect(labelsMail('stranger@gmail.com')).toEqual([]);
  });

  it('refuses a "to" that does not name people as approvers are named', async () => {
    const id = await start('mei@acme.test');
    await goOn();
    expect((await job(id)).error).toMatch(/Invalid parameters for tell_people/);
    expect(testOutbox.filter((m) => /Labels/.test(m.subject))).toEqual([]);
  });
});
