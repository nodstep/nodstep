/**
 * Connecting a chat app in Settings, through a made-up channel besides Slack:
 * what is encrypted, what a channel may not do, and one chat app at a time.
 */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChannelModule } from '@nodstep/channel-sdk';
import type { AuditEntryDto, ChannelSettingsDto, ChannelsDto, MyChatDto, MyNotificationsDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { channelById, installChannel } from '../src/channels/registry';
import { testSlack } from '../src/channels/slack/api';
import { db, pool } from '../src/db/client';
import { chatAccounts, settings, users } from '../src/db/schema';
import { refreshSettings } from '../src/services/settings';
import { type Client, company, resetDb } from './helpers';

const SECRET = 'app-secret-0123456789';

/** A chat app that takes any app id with the right secret, and tries to save more than it should. */
const example: ChannelModule = {
  id: 'example-chat',
  name: 'Example Chat',
  version: '1.0.0',
  create: (ctx) => ({
    workspace: () => {
      const s = ctx.settings();
      return s ? { id: s.workspaceId!, name: s.workspaceName! } : null;
    },
    setup: () => ({
      about: 'Example.',
      fields: [
        { key: 'appId', label: 'App ID', secret: false, required: true },
        { key: 'appSecret', label: 'App secret', secret: true, required: true },
      ],
      steps: [{ text: 'Make an app.' }],
      needsPublicAddress: true,
    }),
    test: async (input) =>
      input.appSecret === SECRET
        ? {
            ok: true,
            workspace: { id: 'W-' + input.appId, name: 'Workspace ' + input.appId },
            detail: 'app ' + input.appId,
            // A channel's values may not replace the encrypted fields, nor a field the admin typed.
            values: { workspaceId: 'W-' + input.appId, workspaceName: 'Workspace ' + input.appId, secret: 'not-encrypted', appSecret: 'replaced' },
          }
        : { ok: false, error: 'Example Chat does not know this secret.' },
    hooks: {},
    message: () => null,
    send: async () => ({ conversation: 'C1', message: 'M1' }),
    closeButtons: async () => undefined,
    person: async (id) => ({ name: id, email: null }),
  }),
};
installChannel(example);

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
beforeEach(async () => {
  await resetDb();
  await refreshSettings();
  testSlack.calls.length = 0;
  testSlack.respond = (call) => (call.method === 'auth.test' ? { team_id: 'T1', team: 'Acme', user: 'nodstep' } : undefined);
  ({ admin, manager, mei } = await company(app));
});

const connect = (body: Record<string, string> = { appId: 'A1', appSecret: SECRET }) => admin.call('PUT', '/api/channel-settings/example-chat', body);
const stored = async () => (await db.select().from(settings).where(eq(settings.key, 'channel.example-chat')))[0]?.value as Record<string, string> | undefined;

describe('chat apps in Settings', () => {
  it('are listed for system admins only', async () => {
    expect((await manager.get('/api/channels')).status).toBe(403);
    expect((await manager.get('/api/channel-settings/example-chat')).status).toBe(403);
    expect((await manager.call('PUT', '/api/channel-settings/example-chat', { appId: 'A1', appSecret: SECRET })).status).toBe(403);
    expect(((await admin.get('/api/channels')).body as ChannelsDto).channels).toEqual([
      { id: 'slack', name: 'Slack', version: 'built-in', connected: false, package: null },
      { id: 'example-chat', name: 'Example Chat', version: '1.0.0', connected: false, package: null },
    ]);
    expect((await admin.get('/api/channel-settings/nothing')).status).toBe(404);
    expect((await admin.get('/api/channel-settings/Example')).status).toBe(400);
  });

  it('take only the fields the channel asks for, all that it needs, and only once the chat app accepts them', async () => {
    expect((await connect({ appId: 'A1', appSecret: SECRET, webhook: 'https://elsewhere.test' })).body.error).toMatch(/no setting "webhook"/);
    expect((await connect({ appId: 'A1' })).body.error).toBe('Give the App secret.');
    const wrong = await connect({ appId: 'A1', appSecret: 'wrong' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('Example Chat does not know this secret.');
    expect(await stored()).toBeUndefined();
    expect((await admin.post('/api/channel-settings/example-chat/test', { appId: 'A1', appSecret: SECRET })).body).toEqual({ ok: true, detail: 'app A1' });
    expect(await stored()).toBeUndefined();
  });

  it('keep secret fields encrypted, and let a channel add values but never replace a field or the encrypted ones', async () => {
    const res = await connect();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ connected: true, source: 'saved', workspace: 'Workspace A1' });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    const row = (await stored())!;
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(row).toMatchObject({ appId: 'A1', workspaceId: 'W-A1', workspaceName: 'Workspace A1' });
    expect(row.secret).toMatch(/^v1:/);
    expect(row.appSecret).toBeUndefined();
    expect(channelById('example-chat')!.settings()).toEqual({ appId: 'A1', appSecret: SECRET, workspaceId: 'W-A1', workspaceName: 'Workspace A1' });
    const log = (await admin.get('/api/audit-log')).body as AuditEntryDto[];
    expect(JSON.stringify(log)).not.toContain(SECRET);
    expect(log.find((e) => e.action === 'settings.example-chat_changed')?.detail).toMatchObject({ workspaceId: 'W-A1', changed: ['appId', 'appSecret'] });

    const form = ((await admin.get('/api/channel-settings/example-chat')).body as ChannelSettingsDto).setup.fields;
    expect(form.map((f) => [f.key, f.hasValue, f.value])).toEqual([['appId', true, 'A1'], ['appSecret', true, null]]);

    // Left empty: kept as it is.
    expect((await connect({ appId: 'A1' })).status).toBe(200);
    expect(channelById('example-chat')!.settings()?.appSecret).toBe(SECRET);
  });

  it('are one at a time', async () => {
    await connect();
    const slack = await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-1111-2222-abcDEF', signingSecret: '0123456789abcdef0123456789abcdef' });
    expect(slack.status).toBe(409);
    expect(slack.body.error).toMatch(/disconnect Example Chat first/);
    expect(((await admin.get('/api/channel-settings/slack')).body as ChannelSettingsDto).otherConnected).toEqual({ name: 'Example Chat', installed: true });
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).channel).toEqual({ id: 'example-chat', name: 'Example Chat' });
    expect(((await mei.get('/api/me/notifications')).body as MyNotificationsDto).chat).toEqual({ name: 'Example Chat', linked: false });

    expect((await admin.del('/api/channel-settings/example-chat')).body).toMatchObject({ connected: false, source: null });
    expect((await admin.call('PUT', '/api/channel-settings/slack', { botToken: 'xoxb-1111-2222-abcDEF', signingSecret: '0123456789abcdef0123456789abcdef' })).status).toBe(200);
    expect(((await mei.get('/api/me/chat')).body as MyChatDto).channel).toEqual({ id: 'slack', name: 'Slack' });
  });

  it('remove everyone\'s links when connected to another workspace, and keep them for the same one', async () => {
    await connect();
    const [person] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'mei@acme.test'));
    await db.insert(chatAccounts).values({ userId: person!.id, channel: 'example-chat', externalUserId: 'U-MEI', displayName: 'Mei' });
    await connect({ appId: 'A1', appSecret: SECRET });
    expect(await db.select().from(chatAccounts)).toHaveLength(1);
    await connect({ appId: 'A2', appSecret: SECRET });
    expect(await db.select().from(chatAccounts)).toHaveLength(0);
    const log = (await admin.get('/api/audit-log')).body as AuditEntryDto[];
    expect(log.find((e) => e.action === 'settings.example-chat_changed')?.detail).toMatchObject({ linksClearedFrom: 'W-A1' });
  });

  it('let an admin unlink someone in every chat app', async () => {
    const [person] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'mei@acme.test'));
    await db.insert(chatAccounts).values([
      { userId: person!.id, channel: 'example-chat', externalUserId: 'U-MEI', displayName: 'Mei' },
      { userId: person!.id, channel: 'slack', externalUserId: 'U-MEI-S', displayName: 'Mei' },
    ]);
    expect((await manager.del('/api/users/' + person!.id + '/chat')).status).toBe(403);
    expect((await admin.del('/api/users/' + person!.id + '/chat')).status).toBe(200);
    expect(await db.select().from(chatAccounts)).toHaveLength(0);
    const actions = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['example-chat.unlinked', 'slack.unlinked']));
  });
});
