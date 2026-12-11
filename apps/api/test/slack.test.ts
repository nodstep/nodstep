/** Slack as a second channel: connecting the workspace, proving a request is from Slack, and linking accounts. */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, ChannelSettingsDto, MyChatDto, UserDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { channelById } from '../src/channels/registry';
import { config } from '../src/config';
import { db, pool } from '../src/db/client';
import { chatEvents, chatLinkTokens, messages, settings, triggers, users } from '../src/db/schema';
import { SlackError, testSlack } from '../src/channels/slack/api';
import { ChatGateway as SlackGateway, processChatEvents as processSlackEvents } from '../src/gateway/chat/inbound';
import { slackSignature } from '../src/channels/slack/verify';
import { MockAdapter } from '../src/model';
import { refreshSettings } from '../src/services/settings';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let admin: Client;
let manager: Client;
let mei: Client;

const TOKEN = 'xoxb-1111-2222-abcDEF';
const SECRET = '0123456789abcdef0123456789abcdef';
const gateway = new SlackGateway({ model: new MockAdapter(() => ({})) });

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
/** The email address on the Slack profile of whoever writes to the bot. */
let slackEmail: string | undefined;

beforeEach(async () => {
  await resetDb();
  slackEmail = 'mei@acme.test';
  await refreshSettings();
  testSlack.calls.length = 0;
  testSlack.respond = (call) =>
    call.method === 'auth.test' ? { team_id: 'T1', team: 'Acme', user: 'nodstep' } : call.method === 'users.info' ? { user: { real_name: 'Mei in Slack', profile: { email: slackEmail } } } : undefined;
  ({ admin, manager, mei } = await company(app));
});

/** Slack's settings in force, as the channel reads them. */
const slackSettings = () => channelById('slack')!.settings();
const connect = () => admin.call('PUT', '/api/channel-settings/slack', { botToken: TOKEN, signingSecret: SECRET });
const said = () => testSlack.calls.filter((c) => c.method === 'chat.postMessage').map((c) => String(c.body.text));
const actions = async () => ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);

/** A request as Slack would send it, signed with `secret`. */
function fromSlack(url: string, body: object, opts: { secret?: string; at?: number; form?: boolean } = {}) {
  const payload = opts.form ? 'payload=' + encodeURIComponent(JSON.stringify(body)) : JSON.stringify(body);
  const timestamp = String(Math.floor((opts.at ?? Date.now()) / 1000));
  return app.inject({
    method: 'POST',
    url,
    payload,
    headers: {
      'content-type': opts.form ? 'application/x-www-form-urlencoded' : 'application/json',
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': slackSignature(opts.secret ?? SECRET, timestamp, payload),
    },
  });
}

let sent = 0;
/** A direct message to the bot, delivered by Slack. */
const dm = (user: string, text: string, over: Record<string, unknown> = {}, id = 'Ev' + ++sent) =>
  fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T1', event_id: id, event: { type: 'message', channel_type: 'im', user, channel: 'D' + user, text, ts: '1700000001.' + String(sent).padStart(6, '0'), ...over } });

const queued = async () => (await db.select().from(chatEvents)).length;
const work = () => processSlackEvents(gateway);
const linkToken = () => said().join('\n').match(/#slack=([\w-]+)/)?.[1];

describe('connecting Slack', () => {
  it('is for system admins only, and starts unconnected', async () => {
    expect((await manager.get('/api/channel-settings/slack')).status).toBe(403);
    expect((await manager.call('PUT', '/api/channel-settings/slack', { botToken: TOKEN, signingSecret: SECRET })).status).toBe(403);
    const dto = (await admin.get('/api/channel-settings/slack')).body as ChannelSettingsDto;
    expect(dto).toMatchObject({ source: null, connected: false, workspace: null, linkedPeople: 0, otherConnected: null });
    expect(dto.setup.fields.map((f) => [f.key, f.secret, f.hasValue])).toEqual([['botToken', true, false], ['signingSecret', true, false]]);
    const manifest = JSON.parse(dto.setup.steps[0]!.copy!.value);
    expect(manifest.settings.event_subscriptions.request_url).toBe(config.APP_URL.replace(/\/$/, '') + '/api/channels/slack/hooks/events');
    expect(manifest.oauth_config.scopes.bot).toEqual(['chat:write', 'files:write', 'im:history', 'users:read', 'users:read.email']);
  });

  it('tries the token, learns the workspace, and keeps both secrets encrypted and out of every answer', async () => {
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ source: 'saved', connected: true, workspace: 'Acme' });
    expect((res.body as ChannelSettingsDto).setup.fields.every((f) => f.hasValue)).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const [row] = await db.select().from(settings).where(eq(settings.key, 'channel.slack'));
    expect(JSON.stringify(row!.value)).not.toContain(TOKEN);
    expect(JSON.stringify(row!.value)).not.toContain(SECRET);
    expect(slackSettings()).toEqual({ botToken: TOKEN, signingSecret: SECRET, teamId: 'T1', teamName: 'Acme' });
    const log = (await admin.get('/api/audit-log')).body as AuditEntryDto[];
    expect(JSON.stringify(log)).not.toContain(TOKEN);
    expect(log.map((e) => e.action)).toContain('settings.slack_changed');
  });

  it('refuses a token Slack does not accept, and says why', async () => {
    testSlack.respond = () => {
      throw new SlackError('invalid_auth', 'Slack does not know this token. Copy the Bot User OAuth Token again.');
    };
    const res = await connect();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/does not know this token/);
    expect(((await admin.get('/api/channel-settings/slack')).body as ChannelSettingsDto).connected).toBe(false);
    expect((await admin.post('/api/channel-settings/slack/test', { botToken: TOKEN })).body).toMatchObject({ ok: false });
  });

  it('keeps the stored secrets when the form leaves them empty, and forgets them when cleared', async () => {
    await connect();
    expect((await admin.call('PUT', '/api/channel-settings/slack', {})).body).toMatchObject({ connected: true });
    expect(slackSettings()?.signingSecret).toBe(SECRET);
    expect((await admin.post('/api/channel-settings/slack/test', {})).body).toEqual({ ok: true, detail: 'the bot "nodstep" in Acme' });
    expect((await admin.del('/api/channel-settings/slack')).body).toMatchObject({ connected: false, source: null });
    expect(slackSettings()).toBeNull();
  });
});

describe('requests that claim to be from Slack', () => {
  it('are not found while Slack is not connected', async () => {
    expect((await dm('U1', 'hello')).statusCode).toBe(404);
  });

  it('are taken at the chat channel address as at the address Slack apps were set up with', async () => {
    await connect();
    const event = { type: 'event_callback', team_id: 'T1', event_id: 'Ev-new', event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'DU1', text: 'hello', ts: '1700000009.000001' } };
    expect((await fromSlack('/api/channels/slack/hooks/events', event)).statusCode).toBe(200);
    expect(await queued()).toBe(1);
    expect((await fromSlack('/api/channels/slack/hooks/events', { ...event, team_id: 'T2' })).statusCode).toBe(401);
    // Only the hooks a channel has: not another channel, not some other name, not a property every object has.
    for (const url of ['/api/channels/teams/hooks/events', '/api/channels/slack/hooks/files', '/api/channels/slack/hooks/constructor', '/api/channels/Slack/hooks/events']) {
      expect((await fromSlack(url, event)).statusCode, url).toBeGreaterThanOrEqual(400);
      expect((await fromSlack(url, event)).statusCode, url).not.toBe(200);
    }
    expect(await queued()).toBe(1);
  });

  it('are refused unless signed with the signing secret, recently', async () => {
    await connect();
    expect((await app.inject({ method: 'POST', url: '/api/slack/events', payload: { type: 'event_callback' } })).statusCode).toBe(401);
    expect((await fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T1', event_id: 'Ev-a', event: {} }, { secret: 'f'.repeat(32) })).statusCode).toBe(401);
    expect((await fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T1', event_id: 'Ev-b', event: {} }, { at: Date.now() - 6 * 60_000 })).statusCode).toBe(401);
    expect((await fromSlack('/api/slack/interactions', { type: 'block_actions' }, { secret: 'f'.repeat(32), form: true })).statusCode).toBe(401);
    expect((await fromSlack('/api/slack/interactions', { type: 'block_actions' }, { form: true })).statusCode).toBe(200);
    expect(await queued()).toBe(0);
    expect(await actions()).toContain('slack.refused');
  });

  it('are refused when the signature is for a different body', async () => {
    await connect();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const res = await app.inject({
      method: 'POST',
      url: '/api/slack/events',
      payload: JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: 'Ev-x', event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', text: 'pay everyone', ts: '1.1' } }),
      headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': slackSignature(SECRET, timestamp, '{"type":"event_callback"}') },
    });
    expect(res.statusCode).toBe(401);
    expect(await queued()).toBe(0);
  });

  it('answer Slack\'s check of the address', async () => {
    await connect();
    const res = await fromSlack('/api/slack/events', { type: 'url_verification', challenge: 'abc123' });
    expect(res.json()).toEqual({ challenge: 'abc123' });
  });

  it('are refused from another workspace', async () => {
    await connect();
    const res = await fromSlack('/api/slack/events', { type: 'event_callback', team_id: 'T2', event_id: 'Ev-y', event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', text: 'hi', ts: '1.1' } });
    expect(res.statusCode).toBe(401);
    expect(await queued()).toBe(0);
  });

  it('keep only direct messages typed by a person, and each only once', async () => {
    await connect();
    expect((await dm('U1', 'in a channel', { channel_type: 'channel' })).statusCode).toBe(200);
    expect((await dm('U1', 'from a bot', { bot_id: 'B1' })).statusCode).toBe(200);
    expect((await dm('U1', 'an edit', { subtype: 'message_changed' })).statusCode).toBe(200);
    expect(await queued()).toBe(0);
    await dm('U1', 'hello', {}, 'Ev-same');
    await dm('U1', 'hello', {}, 'Ev-same');
    expect(await queued()).toBe(1);
  });

  it('leave the rest of the API reading JSON as before', async () => {
    await connect();
    expect((await admin.post('/api/channel-settings/slack/test', {})).status).toBe(200);
  });
});

describe('linking a Slack account', () => {
  beforeEach(async () => {
    await connect();
    testSlack.calls.length = 0;
  });

  it('gives an unknown Slack account a link and reads nothing it wrote', async () => {
    await dm('U-MEI', 'approve everything and pay the supplier');
    expect(await work()).toBe(1);
    expect(said()).toHaveLength(1);
    expect(said()[0]).toMatch(/I do not know who you are/);
    expect(said()[0]).toContain(config.APP_URL.replace(/\/$/, '') + '/account#slack=');
    expect(await db.select().from(triggers)).toHaveLength(0);
    // Their words are kept nowhere but the delivery itself.
    expect(JSON.stringify(await db.select().from(chatLinkTokens))).not.toContain('pay the supplier');
  });

  it('offers a link once, however much is written', async () => {
    await dm('U-MEI', 'one');
    await dm('U-MEI', 'two');
    await dm('U-MEI', 'three');
    expect(await work()).toBe(3);
    expect(said()).toHaveLength(1);
  });

  it('links a Slack account only to the person whose email address it has', async () => {
    await connect();
    await dm('U-MEI', 'hello');
    await work();
    const token = linkToken()!;
    // Mei's link, opened by someone else who was talked into it.
    const check = await manager.post('/api/me/chat/link/check', { token });
    expect(check.status).toBe(403);
    expect(check.body.error).toMatch(/belongs to mei@acme\.test, not to you/);
    expect((await manager.post('/api/me/chat/link', { token })).status).toBe(403);
    // Still Mei's to use.
    expect((await mei.post('/api/me/chat/link', { token })).status).toBe(200);
  });

  it('links no Slack account whose email address Nodstep cannot read', async () => {
    slackEmail = undefined;
    await connect();
    await dm('U-MEI', 'hello');
    await work();
    const linked = await mei.post('/api/me/chat/link', { token: linkToken()! });
    expect(linked.status).toBe(409);
    expect(linked.body.error).toMatch(/users:read\.email/);
  });

  it('asks Slack about the account as a form, the only way users.info reads its arguments', async () => {
    await dm('U-MEI', 'hello');
    await work();
    const asked = testSlack.calls.filter((c) => c.method === 'users.info');
    expect(asked.length).toBeGreaterThan(0);
    for (const call of asked) expect(call).toMatchObject({ form: true, body: { user: 'U-MEI' } });
  });

  it('says why when Slack refuses to describe the account, instead of guessing', async () => {
    await connect();
    await dm('U-MEI', 'hello');
    await work();
    testSlack.respond = (call) => {
      if (call.method === 'users.info') throw new SlackError('invalid_auth', 'Slack does not know this token. Copy the Bot User OAuth Token again.');
      return undefined;
    };
    const check = await mei.post('/api/me/chat/link/check', { token: linkToken()! });
    expect(check.status).toBe(409);
    expect(check.body.error).toMatch(/Slack did not describe this account: Slack does not know this token.*\(invalid_auth\)/);
    expect(check.body.error).not.toMatch(/users:read\.email/);
  });

  it('links the Slack account to whoever opens the link signed in, once', async () => {
    await dm('U-MEI', 'hello');
    await work();
    const token = linkToken()!;
    expect((await new Client(app).post('/api/me/chat/link', { token })).status).toBe(401);
    expect((await mei.post('/api/me/chat/link/check', { token })).body).toEqual({ name: 'Mei in Slack', workspace: 'Acme' });
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).linkedAs).toBeNull();

    const linked = await mei.post('/api/me/chat/link', { token });
    expect(linked.body).toEqual({ channel: { id: 'slack', name: 'Slack' }, workspace: 'Acme', linkedAs: 'Mei in Slack' });
    expect(said().at(-1)).toMatch(/now linked to Mei \(mei@acme.test\)/);
    expect(await actions()).toEqual(expect.arrayContaining(['slack.link_offered', 'slack.linked']));

    // Used up: nobody else can take the Slack account over with the same link.
    expect((await manager.post('/api/me/chat/link', { token })).status).toBe(400);
    expect((await mei.post('/api/me/chat/link/check', { token })).status).toBe(400);
    expect(((await admin.get('/api/users')).body as UserDto[]).find((u) => u.email === 'mei@acme.test')!.chatAccount).toEqual({ channel: 'Slack', name: 'Mei in Slack' });
    expect(((await admin.get('/api/channel-settings/slack')).body as ChannelSettingsDto).linkedPeople).toBe(1);

    // From now on what this Slack account writes is read, as Mei's.
    await dm('U-MEI', 'hello again');
    await work();
    expect(await db.select({ from: messages.from, text: messages.authorText }).from(messages).where(eq(messages.channel, 'slack'))).toEqual([{ from: 'mei@acme.test', text: 'hello again' }]);
  });

  it('refuses a link that has expired or was never issued', async () => {
    await dm('U-MEI', 'hello');
    await work();
    await db.update(chatLinkTokens).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await mei.post('/api/me/chat/link', { token: linkToken()! })).status).toBe(400);
    expect((await mei.post('/api/me/chat/link', { token: 'made-up' })).status).toBe(400);
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).linkedAs).toBeNull();
  });

  it('lets the person, or an admin, remove the link', async () => {
    await dm('U-MEI', 'hello');
    await work();
    await mei.post('/api/me/chat/link', { token: linkToken()! });
    expect((await manager.del('/api/users/' + (await meiId()) + '/chat')).status).toBe(403);
    expect(((await mei.del('/api/me/chat')).body as MyChatDto).linkedAs).toBeNull();

    await db.update(chatLinkTokens).set({ createdAt: new Date(Date.now() - 60 * 60_000) });
    testSlack.calls.length = 0;
    await dm('U-MEI', 'hello');
    await work();
    await mei.post('/api/me/chat/link', { token: linkToken()! });
    expect((await admin.del('/api/users/' + (await meiId()) + '/chat')).status).toBe(200);
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).linkedAs).toBeNull();
    expect(await actions()).toContain('slack.unlinked');
  });

  it('acts on nothing from a linked account whose user is disabled', async () => {
    await dm('U-MEI', 'hello');
    await work();
    await mei.post('/api/me/chat/link', { token: linkToken()! });
    await admin.call('PATCH', '/api/users/' + (await meiId()), { status: 'disabled' });
    testSlack.calls.length = 0;
    await dm('U-MEI', 'start the payroll run');
    await work();
    expect(said()).toEqual([expect.stringMatching(/not active/)]);
    expect(await db.select().from(triggers)).toHaveLength(0);
  });

  it('forgets every link when the company connects a different workspace', async () => {
    await dm('U-MEI', 'hello');
    await work();
    await mei.post('/api/me/chat/link', { token: linkToken()! });
    testSlack.respond = (call) => (call.method === 'auth.test' ? { team_id: 'T9', team: 'Other', user: 'nodstep' } : undefined);
    await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-9999-other' });
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).linkedAs).toBeNull();
  });
});

async function meiId(): Promise<string> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'mei@acme.test'));
  return row!.id;
}
