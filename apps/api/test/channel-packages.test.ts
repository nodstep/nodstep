/**
 * Chat channel packages: what is loaded and what is refused, then a package
 * built outside Nodstep (test/fixtures/channels/example-chat) taken through
 * every flow the core has for a chat app.
 */
import { createHash, createHmac } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatContent } from '@nodstep/channel-sdk';
import type { AuditEntryDto, ChannelSettingsDto, ChannelsDto, InboxItemDto, JobDto, JobSummaryDto, MyChatDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { loadChannelPackages } from '../src/channels/packages';
import { activeChannel, channelById } from '../src/channels/registry';
import { db, pool } from '../src/db/client';
import { approvals, chatAccounts, messages, users } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { ChatGateway, processChatEvents } from '../src/gateway/chat/inbound';
import { testOutbox } from '../src/mailer';
import { MockAdapter, useModel, type CompleteRequest } from '../src/model';
import { encryptSecrets } from '../src/services/secrets';
import { refreshSettings } from '../src/services/settings';
import { writeSection } from '../src/services/settings-store';
import { saveWorkflow } from '../src/services/workflows';
import { CURRENT_VERSION } from '../src/version';
import { type Client, company, resetDb } from './helpers';

/* ---------- Loading ---------- */

const FIXTURE = join(import.meta.dirname, 'fixtures', 'channels', 'example-chat');
const root = mkdtempSync(join(tmpdir(), 'nodstep-channels-'));

/** A package folder made from the fixture, changed as given. */
function variant(folder: string, manifest: Record<string, unknown> = {}, code?: (source: string) => string): void {
  const dir = join(root, folder);
  cpSync(FIXTURE, dir, { recursive: true });
  const json = JSON.parse(readFileSync(join(dir, 'channel.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(join(dir, 'channel.json'), JSON.stringify({ ...json, id: folder, ...manifest }));
  const source = readFileSync(join(dir, 'channel.js'), 'utf8').replaceAll("'example-chat'", JSON.stringify(folder));
  writeFileSync(join(dir, 'channel.js'), code ? code(source) : source);
}
const RAN = "globalThis.ranPackages = [...(globalThis.ranPackages ?? []), import.meta.url];\n";

cpSync(FIXTURE, join(root, 'example-chat'), { recursive: true });
variant('too-new', { nodstep: '99.0.0' }, (s) => RAN + s);
variant('too-old', { nodstep: '0.1.0' }, (s) => RAN + s);
variant('throws', {}, (s) => "throw new Error('broken on purpose');\n" + s);
variant('fails-to-start', {}, (s) => s.replace('function create(ctx) {', "function create(ctx) {\n  throw new Error('cannot start');"));
variant('no-send', {}, (s) => s.replace('async send(to, content) {', 'async sendLater(to, content) {'));
variant('misnamed', { id: 'other-name' });
variant('says-otherwise', {}, (s) => s.replace("version: '1.0.0'", "version: '2.0.0'"));
variant('slack', {}, (s) => s);
variant('escapes', { entry: '../example-chat/channel.js' });
variant('linked');
symlinkSync(join(root, 'example-chat', 'channel.js'), join(root, 'linked', 'linked.js'));
writeFileSync(join(root, 'linked', 'channel.json'), JSON.stringify({ id: 'linked', version: '1.0.0', nodstep: CURRENT_VERSION, entry: 'linked.js' }));
// Its code may import a file of its own, so a link anywhere in it is refused, not only as its entry.
variant('link-inside');
mkdirSync(join(root, 'link-inside', 'lib'));
symlinkSync(join(root, 'example-chat', 'channel.js'), join(root, 'link-inside', 'lib', 'helper.js'));
mkdirSync(join(root, 'Upper'));
writeFileSync(join(root, 'stray.js'), 'export default {}');

const result = await loadChannelPackages(root, { trustedFolderOnly: false });
const why = (folder: string) => result.problems.find((p) => p.folder === folder)?.reason;

describe('loading chat channel packages', () => {
  it('loads a package that is right, with the SHA-256 of its code', () => {
    const sha256 = createHash('sha256').update(readFileSync(join(FIXTURE, 'channel.js'))).digest('hex');
    expect(result.loaded).toEqual([{ id: 'example-chat', version: '1.0.0', nodstep: '0.8.0', sha256 }]);
    expect(channelById('example-chat')).toMatchObject({ name: 'Example Chat', version: '1.0.0', package: { nodstep: '0.8.0', sha256 } });
  });

  it('refuses one built for another Nodstep before running any of its code', () => {
    expect(why('too-new')).toMatch(/built for Nodstep 99\.0\.0, newer than this one/);
    expect(why('too-old')).toMatch(/interface has changed since/);
    expect((globalThis as { ranPackages?: string[] }).ranPackages).toBeUndefined();
  });

  it('skips a package that fails, and says why, without stopping the rest', () => {
    expect(why('throws')).toMatch(/failed to load: broken on purpose/);
    expect(why('fails-to-start')).toMatch(/could not start: cannot start/);
    expect(why('no-send')).toMatch(/lacks send/);
    expect(why('misnamed')).toMatch(/says its id is "other-name", but the folder is named "misnamed"/);
    expect(why('says-otherwise')).toMatch(/version 2\.0\.0, but its channel\.json says/);
    expect(why('slack')).toMatch(/already installed/);
    expect(why('escapes')).toMatch(/entry must be a file name in the same folder/);
    expect(why('linked')).toMatch(/is not a file in the folder/);
    expect(why('link-inside')).toMatch(/lib\/helper\.js is a link/);
    expect(why('Upper')).toMatch(/named by the channel id/);
    expect(why('stray.js')).toMatch(/Not a folder/);
    for (const id of ['throws', 'fails-to-start', 'no-send', 'misnamed', 'other-name', 'linked']) expect(channelById(id)).toBeNull();
  });

  it('loads nothing from a directory the user Nodstep runs as could change', async () => {
    const open = mkdtempSync(join(tmpdir(), 'nodstep-open-'));
    cpSync(FIXTURE, join(open, 'open-chat'), { recursive: true });
    const tried = await loadChannelPackages(open);
    expect(tried.loaded).toEqual([]);
    expect(tried.problems).toEqual([{ folder: '', reason: expect.stringMatching(/belongs to the user Nodstep runs as.*must belong to root/) }]);
    // Read-only changes nothing: whoever owns it can make it writable again.
    chmodSync(open, 0o555);
    expect((await loadChannelPackages(open)).problems[0]!.reason).toMatch(/belongs to the user Nodstep runs as/);
    chmodSync(open, 0o755);
  });

  it('looks in a directory that belongs to root and nobody else may change', async () => {
    // /usr is such a directory on Linux and macOS: its folders are looked at, and have no channel.json.
    const tried = await loadChannelPackages('/usr');
    expect(tried.problems.length).toBeGreaterThan(0);
    expect(tried.problems.every((p) => p.folder !== '')).toBe(true);
    expect(tried.problems.map((p) => p.reason)).toContain('It has no channel.json.');
  });

  it('loads nothing when there is no channels directory', async () => {
    expect(await loadChannelPackages(join(root, 'nothing-here'))).toEqual({ loaded: [], problems: [] });
  });
});

/* ---------- Every flow, through the package ---------- */

interface Sent {
  conversation: string;
  thread: string | null;
  message: string;
  content: ChatContent;
}
const chat = (globalThis as unknown as { exampleChat: { sent: Sent[]; closed: { conversation: string; message: string; outcome: string }[]; people: Record<string, { name: string; email: string | null }>; refuseFiles: boolean } })
  .exampleChat;
const textOf = (s: Sent) => s.content.lines.map((l) => (typeof l === 'string' ? l : 'bold' in l ? l.bold : l.text + l.link)).join('\n');

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let gateway: ChatGateway;
let admin: Client;
let mei: Client;
let boss: Client;
const SECRET = 'example-app-secret';

const readSchema = { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'], additionalProperties: false };
const PURCHASE = {
  name: 'Purchase request',
  description: 'Buy something for the company.',
  definition: {
    schemaVersion: 1,
    start: 'read',
    nodes: [
      { id: 'read', type: 'ai', name: 'Read the request', instruction: 'Extract the amount.', input: { request: '{{trigger.text}}' }, outputSchema: readSchema },
      { id: 'approve', type: 'approval', name: 'Manager approval', approver: { role: 'business_manager' }, mode: 'approve', title: 'Approve the purchase for {{requester.name}}?' },
      {
        id: 'tell',
        type: 'action',
        name: 'Tell them',
        action: 'tell_people',
        params: { to: { requester: true }, subject: 'Ordered', message: 'It is ordered.', attachments: [{ type: 'text', filename: 'order.txt', text: 'Two printers' }] },
      },
    ],
    edges: [
      { from: 'read', to: 'approve' },
      { from: 'approve', to: 'tell', when: 'approved' },
    ],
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
  ({ admin, mei, manager: boss } = await company(app));
  model = new MockAdapter((req: CompleteRequest) => {
    if ((req.system ?? '').startsWith('You are the allocator')) {
      const listed = JSON.parse(req.messages[0]!.content.match(/<data name="workflows">\n([\s\S]*?)\n<\/data>/)![1]!) as { id: string }[];
      return { decision: 'start_workflow', workflow_id: listed[0]!.id, confidence: 0.95, question: '', interpretation: 'a purchase request' };
    }
    return { status: 'result', result: { amount: 3480 }, evidence: [{ field: 'result', source: 'data', quote: '3,480' }], question: '', missing: '', reason: '' };
  });
  useModel(model);
  engine = new Engine({ model });
  gateway = new ChatGateway({ model });
  await saveWorkflow(PURCHASE as Parameters<typeof saveWorkflow>[0], null);
  expect((await admin.call('PUT', '/api/channel-settings/example-chat', { appId: 'A1', appSecret: SECRET })).status).toBe(200);
  Object.assign(chat, { sent: [], closed: [], refuseFiles: false });
  chat.people = { 'U-MEI': { name: 'Mei in Example', email: 'mei@acme.test' }, 'U-BOSS': { name: 'Bo in Example', email: 'boss@acme.test' } };
  testOutbox.length = 0;
});

/** A request as Example Chat would send it, signed. */
function fromChat(hook: string, body: object, secret = SECRET) {
  const payload = JSON.stringify({ workspace: 'W-A1', ...body });
  return app.inject({
    method: 'POST',
    url: '/api/channels/example-chat/hooks/' + hook,
    payload,
    headers: { 'content-type': 'application/json', 'x-example-signature': createHmac('sha256', secret).update(payload).digest('hex') },
  });
}
let sent = 0;
/** A message to the bot, handled by the worker. */
async function say(user: string, text: string, thread?: string): Promise<string> {
  const id = String(++sent);
  expect((await fromChat('events', { id: 'Ev' + id, message: { type: 'message', user, conversation: 'D-' + user, id, text, ...(thread ? { thread } : {}) } })).statusCode).toBe(200);
  await processChatEvents(gateway);
  return id;
}
/** Link an Example Chat account the way a person does: message the bot, open the link signed in. */
async function link(user: string, as: Client): Promise<void> {
  await say(user, 'hello');
  const token = textOf(chat.sent.at(-1)!).match(/#example-chat=([\w-]+)/)?.[1];
  expect(token).toBeTruthy();
  expect((await as.post('/api/me/chat/link', { token })).status).toBe(200);
}
const actions = async () => ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);
const mailTo = (address: string) => testOutbox.filter((m) => [m.to].flat().includes(address));

describe('a chat channel package', () => {
  it('is listed for admins with the SHA-256 of its code, beside what was not loaded', async () => {
    const listed = (await admin.get('/api/channels')).body as ChannelsDto;
    expect(listed.channels.find((c) => c.id === 'example-chat')).toMatchObject({ connected: true, package: { nodstep: '0.8.0', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(listed.channels.find((c) => c.id === 'slack')).toMatchObject({ package: null });
    expect(listed.problems.map((p) => p.folder)).toEqual(expect.arrayContaining(['too-new', 'throws', 'escapes']));
    expect(activeChannel()?.id).toBe('example-chat');
  });

  it('links an account only for the person whose address the chat app gives', async () => {
    await say('U-MEI', 'hello');
    expect(textOf(chat.sent.at(-1)!)).toMatch(/link this Example Chat account/);
    const token = textOf(chat.sent.at(-1)!).match(/#example-chat=([\w-]+)/)![1];
    expect((await boss.post('/api/me/chat/link', { token })).status).toBe(403);
    expect((await mei.post('/api/me/chat/link/check', { token })).body).toEqual({ name: 'Mei in Example', workspace: 'Workspace A1' });
    expect((await mei.post('/api/me/chat/link', { token })).body).toEqual({ channel: { id: 'example-chat', name: 'Example Chat' }, workspace: 'Workspace A1', linkedAs: 'Mei in Example' });
    expect(await actions()).toContain('example-chat.linked');
  });

  it('refuses what its chat app did not sign, or another workspace sent', async () => {
    expect((await fromChat('events', { id: 'Ev-x', message: { type: 'message', user: 'U-MEI', conversation: 'D-U-MEI', id: 'x', text: 'hi' } }, 'wrong-secret')).statusCode).toBe(401);
    expect((await fromChat('events', { workspace: 'W-OTHER', id: 'Ev-y', message: { type: 'message', user: 'U-MEI', conversation: 'D-U-MEI', id: 'y', text: 'hi' } })).statusCode).toBe(401);
    expect((await fromChat('nothing', {})).statusCode).toBe(404);
    expect(await db.select().from(messages)).toHaveLength(0);
    expect(await actions()).toContain('example-chat.refused');
  });

  it('starts a job from a message, asks the approver with buttons, takes a click, and sends the files', async () => {
    await link('U-MEI', mei);
    await link('U-BOSS', boss);
    chat.sent = [];

    const asked = await say('U-MEI', 'Please can I buy two label printers? HKD 3,480.');
    const started = chat.sent.find((s) => s.conversation === 'D-U-MEI')!;
    expect(started.thread).toBe(asked);
    expect(textOf(started)).toMatch(/JOB-\d+/);
    expect((await db.select().from(messages).where(eq(messages.direction, 'inbound')))[0]).toMatchObject({ channel: 'example-chat', messageId: 'example-chat.D-U-MEI.' + asked });

    await engine.runUntilIdle();
    const notice = chat.sent.find((s) => s.conversation === 'D-U-BOSS' && s.content.asks)!;
    expect(notice.content.asks).toMatchObject({ buttons: true });
    expect(textOf(notice)).toContain('Approve the purchase for Mei?');
    expect(mailTo('boss@acme.test')).toHaveLength(0);

    // Mei got hold of the button: not hers to decide.
    const press = (user: string) =>
      fromChat('clicks', { click: { user, action: 'approve', itemId: notice.content.asks!.itemId, conversation: notice.conversation, message: notice.message } });
    expect((await press('U-MEI')).statusCode).toBe(200);
    expect((await db.select().from(approvals))[0]!.decision).toBeNull();
    expect((await press('U-BOSS')).statusCode).toBe(200);
    expect((await db.select().from(approvals))[0]).toMatchObject({ decision: 'approved', channel: 'example-chat' });
    expect(chat.closed.at(-1)).toEqual({ conversation: 'D-U-BOSS', message: notice.message, outcome: 'You approved this.' });

    await engine.runUntilIdle();
    const told = chat.sent.find((s) => s.content.files?.length)!;
    expect(told).toMatchObject({ conversation: 'D-U-MEI', thread: asked });
    expect(told.content.files!.map((f) => f.filename)).toEqual(['order.txt']);
    const jobId = (await db.select().from(messages).where(eq(messages.direction, 'inbound')))[0]!.jobId!;
    const job = (await mei.get('/api/jobs/' + jobId)).body as JobDto;
    expect(job.status).toBe('completed');
    expect(job.steps.find((s) => s.nodeId === 'approve')!.approval).toMatchObject({ via: 'Example Chat' });
    expect((job.steps.find((s) => s.nodeId === 'tell')!.output as { told: { via: string }[] }).told).toEqual([expect.objectContaining({ via: 'example-chat' })]);
  });

  it('falls back to email when the chat app refuses', async () => {
    await link('U-MEI', mei);
    await link('U-BOSS', boss);
    chat.refuseFiles = true;
    const started = (await mei.post('/api/jobs', { workflowId: (await db.query.workflows.findFirst())!.id, text: 'Two printers, 3,480' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    const item = ((await boss.get('/api/inbox')).body as InboxItemDto[]).find((i) => i.kind === 'approval')!;
    expect((await boss.post('/api/approvals/' + item.id + '/decide', { decision: 'approved' })).status).toBe(200);
    await engine.runUntilIdle();
    expect(mailTo('mei@acme.test').some((m) => /Ordered/.test(m.subject) && m.attachments?.some((a) => a.filename === 'order.txt'))).toBe(true);
    const job = (await mei.get('/api/jobs/' + started.id)).body as JobDto;
    expect((job.steps.find((s) => s.nodeId === 'tell')!.output as { told: { via: string }[] }).told).toEqual([expect.objectContaining({ via: 'email' })]);
  });

  it('when taken out of the server, leaves people told by email, and its settings for an admin to remove', async () => {
    // As if a package once installed here had been taken out of the image: its settings and links stay.
    await admin.del('/api/channel-settings/example-chat');
    const [person] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'mei@acme.test'));
    await db.insert(chatAccounts).values({ userId: person!.id, channel: 'gone-chat', externalUserId: 'U-MEI' });
    await db.transaction((tx) => writeSection(tx, 'channel.gone-chat', { appId: 'A1', secret: encryptSecrets({ appSecret: SECRET }) }));
    await refreshSettings();

    expect(activeChannel()).toBeNull();
    expect(((await admin.get('/api/channels')).body as ChannelsDto).notInstalled).toEqual(['gone-chat']);
    expect((await app.inject({ method: 'POST', url: '/api/channels/gone-chat/hooks/events', payload: {} })).statusCode).toBe(404);
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).channel).toBeNull();

    // People are told by email.
    const started = (await mei.post('/api/jobs', { workflowId: (await db.query.workflows.findFirst())!.id, text: 'Two printers' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    expect(mailTo('boss@acme.test').length).toBeGreaterThan(0);
    expect(started.id).toBeTruthy();

    // One chat app at a time: its saved settings count until an admin removes them.
    const again = await admin.call('PUT', '/api/channel-settings/example-chat', { appId: 'A1', appSecret: SECRET });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/"gone-chat", which is no longer installed.*remove its settings first/);
    expect(((await admin.get('/api/channel-settings/example-chat')).body as ChannelSettingsDto).otherConnected).toEqual({ name: 'gone-chat', installed: false });
    expect((await admin.del('/api/channel-settings/gone-chat')).status).toBe(200);
    expect(((await admin.get('/api/channels')).body as ChannelsDto).notInstalled).toEqual([]);
    expect((await admin.call('PUT', '/api/channel-settings/example-chat', { appId: 'A1', appSecret: SECRET })).status).toBe(200);
    expect(await actions()).toContain('settings.gone-chat_cleared');
    // The links are kept, for if it comes back.
    expect(await db.select().from(chatAccounts).where(eq(chatAccounts.channel, 'gone-chat'))).toHaveLength(1);
  });
});
