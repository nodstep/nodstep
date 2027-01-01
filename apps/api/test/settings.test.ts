/** Installing and configuring in the web UI: the setup code, and the Settings page. */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MODELS, type AiModelsDto, type AuditEntryDto, type SettingsDto, type SignInMethodsDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { db, pool } from '../src/db/client';
import { settings, users } from '../src/db/schema';
import { testOutbox } from '../src/mailer';
import { keyRefused, modelSettingsKey, sharedModel } from '../src/model';
import { noteKeyRefused, noteKeyWorks } from '../src/model/key-check';
import { refreshModelListIfDue } from '../src/services/model-list';
import { refreshSettings } from '../src/services/settings';
import { saveWorkflow } from '../src/services/workflows';
import { setupCode } from '../src/services/setup-code';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
// A developer's own .env may hold a real provider key. These tests start without one.
const ownKey = config.ANTHROPIC_API_KEY;
const ownOpenAIKey = config.OPENAI_API_KEY;
const ownOpenAIEnv = process.env.OPENAI_API_KEY;
afterAll(() => {
  config.ANTHROPIC_API_KEY = ownKey;
  config.OPENAI_API_KEY = ownOpenAIKey;
  if (ownOpenAIEnv !== undefined) process.env.OPENAI_API_KEY = ownOpenAIEnv;
});
beforeEach(async () => {
  config.SETUP_CODE = 'off';
  config.ANTHROPIC_API_KEY = undefined;
  config.OPENAI_API_KEY = undefined;
  config.GEMINI_API_KEY = undefined;
  config.XAI_API_KEY = undefined;
  config.OPENAI_COMPATIBLE_API_KEY = undefined;
  config.OPENAI_COMPATIBLE_BASE_URL = undefined;
  delete process.env.OPENAI_COMPATIBLE_BASE_URL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.XAI_API_KEY;
  await resetDb();
  await refreshSettings();
});

/** A browser at one address: it sends that address as its Origin, as real browsers do. */
class Browser {
  cookie = '';
  cookieName = 'nodstep_session';
  constructor(private readonly origin = 'http://localhost:3000') {}
  async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: object) {
    const res = await app.inject({
      method,
      url,
      // As a browser sends them: the page's origin, and the host it reached.
      headers: { origin: this.origin, host: new URL(this.origin).host },
      ...(this.cookie ? { cookies: { [this.cookieName]: this.cookie } } : {}),
      ...(body ? { payload: body } : {}),
    });
    const set = res.cookies.find((c) => c.name === 'nodstep_session' || c.name === '__Host-nodstep_session');
    if (set?.value) [this.cookieName, this.cookie] = [set.name, set.value];
    return { status: res.statusCode, body: res.json() as unknown, secure: Boolean(set?.secure) };
  }
}
const errorOf = (res: { body: unknown }) => (res.body as { error: string }).error;

describe('first-run setup', () => {
  it('asks for the setup code from the server log, until setup is finished', async () => {
    config.SETUP_CODE = undefined;
    const anyone = new Browser();
    expect((await anyone.call('GET', '/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: true, adminCreated: false });
    const who = { email: 'admin@acme.test', name: 'Ada Admin', password: 'test-password-123' };

    // Reaching a new installation first is not enough.
    expect((await anyone.call('POST', '/api/setup', who)).status).toBe(403);
    const wrong = await anyone.call('POST', '/api/setup', { ...who, code: 'AAAA-BBBB-CCCC-DDDD' });
    expect(wrong.status).toBe(403);
    expect(errorOf(wrong)).toContain('server log');
    expect((await anyone.call('GET', '/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: true, adminCreated: false });

    // The code as a person would type it: lower case, spaces instead of hyphens.
    const code = setupCode();
    expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    const admin = new Browser();
    expect((await admin.call('POST', '/api/setup', { ...who, code: ' ' + code.toLowerCase().replace(/-/g, ' ') + ' ' })).status).toBe(200);
    expect((await admin.call('GET', '/api/me')).status).toBe(200);

    // Not finished: carrying on still needs the code, and works only as the same admin.
    expect((await anyone.call('GET', '/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: true, adminCreated: true });
    expect((await anyone.call('POST', '/api/setup', { email: who.email, password: 'stolen-password-1' })).status).toBe(403);
    expect((await anyone.call('POST', '/api/setup', { email: 'evil@acme.test', password: 'stolen-password-1', code })).status).toBe(400);
    // With the password chosen, the admin carries on and nothing changes.
    expect((await new Browser().call('POST', '/api/setup', { email: who.email, password: who.password, code })).status).toBe(200);
    expect((await admin.call('GET', '/api/me')).status).toBe(200);
    // A system admin added meanwhile cannot use the installer to get in: only the admin who started it.
    await db.insert(users).values({ email: 'second@acme.test', name: 'Second', isAdmin: true });
    expect((await anyone.call('POST', '/api/setup', { email: 'second@acme.test', password: 'stolen-password-1', code })).status).toBe(400);
    await db.delete(users).where(eq(users.email, 'second@acme.test'));
    // Having forgotten the password, the admin chooses a new one with the code.
    const resumed = new Browser();
    const forgotten = 'chosen-again-password-2';
    expect((await resumed.call('POST', '/api/setup', { email: who.email, password: forgotten, code })).status).toBe(200);
    expect(setupCode()).toBe(code);
    // A new password ends the admin's other sessions.
    expect((await admin.call('GET', '/api/me')).status).toBe(401);

    // A day later the code from the log no longer signs the admin in: they sign in like everyone else.
    await db.update(users).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(users.email, who.email));
    const late = await anyone.call('POST', '/api/setup', { email: who.email, password: 'stolen-password-1', code });
    expect(late.status).toBe(409);
    expect(errorOf(late)).toMatch(/more than 24 hours ago/);
    // The password still carries on, however long ago setup was started.
    expect((await new Browser().call('POST', '/api/setup', { email: who.email, password: forgotten, code })).status).toBe(200);
    expect((await resumed.call('GET', '/api/me')).status).toBe(200);
    expect((await resumed.call('POST', '/api/setup/finish')).status).toBe(200);

    // Done: the code is gone and setup is closed, code or no code.
    expect((await anyone.call('GET', '/api/setup/status')).body).toEqual({ needsSetup: false, codeRequired: false, adminCreated: false });
    expect((await anyone.call('POST', '/api/setup', { password: 'test-password-123', email: 'evil@acme.test', name: 'Eve', code })).status).toBe(409);
    expect(setupCode()).not.toBe(code);
    const log = (await resumed.call('GET', '/api/audit-log')).body as AuditEntryDto[];
    expect(log.filter((e) => e.action === 'setup.code_refused')).toHaveLength(3);
  });

  it('accepts a code chosen by whoever runs the server', async () => {
    config.SETUP_CODE = 'correct horse battery';
    expect((await new Browser().call('POST', '/api/setup', { password: 'test-password-123', email: 'a@acme.test', name: 'A', code: 'wrong' })).status).toBe(403);
    expect((await new Browser().call('POST', '/api/setup', { password: 'test-password-123', email: 'a@acme.test', name: 'A', code: 'correct horse battery' })).status).toBe(200);
  });

  it('takes the web address and time zone from the browser, so nobody types them', async () => {
    const admin = new Browser('https://nodstep.acme.test');
    const res = await admin.call('POST', '/api/setup', { password: 'test-password-123', email: 'admin@acme.test', name: 'Ada', timezone: 'Asia/Hong_Kong' });
    expect(res.status).toBe(200);
    // An https address gets a cookie that is only sent over https, and only to this exact host.
    expect(res.secure).toBe(true);
    expect(admin.cookieName).toBe('__Host-nodstep_session');
    // A cookie without the prefix, as a page on another address of the site could set, is not a session.
    const tossed = await app.inject({ method: 'GET', url: '/api/me', headers: { host: 'nodstep.acme.test' }, cookies: { nodstep_session: admin.cookie } });
    expect(tossed.statusCode).toBe(401);
    const all = (await admin.call('GET', '/api/settings')).body as SettingsDto;
    expect(all.general).toEqual({ source: 'saved', appUrl: 'https://nodstep.acme.test', timezone: 'Asia/Hong_Kong', addressFixed: false });
    expect(config.APP_URL).toBe('https://nodstep.acme.test');

    // Emailed links now point there.
    const roles = (await admin.call('GET', '/api/roles')).body as { id: string; name: string }[];
    await admin.call('POST', '/api/users', { email: 'mei@acme.test', name: 'Mei', roleIds: [roles.find((r) => r.name === 'staff')!.id] });
    expect(testOutbox.find((m) => m.to === 'mei@acme.test')!.text).toContain('https://nodstep.acme.test/auth/verify#token=');
  });
});

describe('the Settings page', () => {
  let admin: Browser;
  let manager: Client;
  const get = async () => (await admin.call('GET', '/api/settings')).body as SettingsDto;

  beforeEach(async () => {
    ({ manager } = await company(app));
    // The admin, in a browser that reports where it is.
    admin = new Browser();
    await admin.call('POST', '/api/auth/forgot-password', { email: 'admin@acme.test' });
    const token = testOutbox.at(-1)!.text.match(/#token=([\w-]+)/)![1]!;
    expect((await admin.call('POST', '/api/auth/verify', { token, password: 'test-password-123' })).status).toBe(200);
    testOutbox.length = 0;
  });

  it('is for system admins, shows the server\'s own values first and says what is still to do', async () => {
    expect((await manager.get('/api/settings')).status).toBe(403);
    expect((await manager.call('PUT', '/api/settings/model', { defaultModel: 'x' })).status).toBe(403);
    const all = await get();
    expect(all.general).toEqual({ source: 'environment', appUrl: 'http://localhost:3000', timezone: 'UTC', addressFixed: false });
    expect(all.model).toMatchObject({ source: 'environment', provider: 'mock', hasKey: false });
    // The tests run on their own fixed model, which is not a missing key.
    expect(all.todo).toEqual(['sending', 'reading']);
    expect(all.canStoreSecrets).toBe(true);
  });

  it('changes the time zone, and the address only from the new address itself', async () => {
    expect((await admin.call('PUT', '/api/settings/general', { appUrl: 'http://localhost:3000', timezone: 'Europe/London' })).status).toBe(200);
    expect(config.TIMEZONE).toBe('Europe/London');
    const bad = await admin.call('PUT', '/api/settings/general', { appUrl: 'http://localhost:3000', timezone: 'Mars/Olympus' });
    expect(bad.status).toBe(400);
    expect(errorOf(bad)).toContain('not a time zone');
    expect((await admin.call('PUT', '/api/settings/general', { appUrl: 'https://nodstep.acme.test/some/page', timezone: 'UTC' })).status).toBe(400);

    // A typing mistake, or an address that does not lead here, would break every link.
    const elsewhere = await admin.call('PUT', '/api/settings/general', { appUrl: 'https://nodstep.acme.test', timezone: 'UTC' });
    expect(elsewhere.status).toBe(400);
    expect(errorOf(elsewhere)).toContain('open Nodstep at the new address');
    expect(config.APP_URL).toBe('http://localhost:3000');

    // The same admin, now reaching the server at the new address.
    const moved = new Browser('https://nodstep.acme.test');
    moved.cookie = admin.cookie;
    expect((await moved.call('PUT', '/api/settings/general', { appUrl: 'https://nodstep.acme.test/', timezone: 'UTC' })).status).toBe(200);
    expect(config.APP_URL).toBe('https://nodstep.acme.test');
  });

  it('stores the AI provider key encrypted and switches the model without a restart', async () => {
    const before = modelSettingsKey();
    expect(sharedModel().provider).toBe('mock');
    const noKey = await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5' });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('API key');

    const saved = await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-sonnet-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' }, refusalFallback: false });
    expect(saved.status).toBe(200);
    expect((saved.body as SettingsDto).model).toEqual({
      source: 'saved',
      provider: 'anthropic',
      defaultModel: 'claude-sonnet-5-5',
      hasKey: true,
      keys: { anthropic: true, openai: false, gemini: false, xai: false, compatible: false },
      ready: { anthropic: true, openai: false, gemini: false, xai: false, compatible: false },
      addresses: {},
      keyRefused: false,
      refused: { anthropic: false, openai: false, gemini: false, xai: false, compatible: false },
      refusalFallback: false,
      allocatorModel: '',
      builderModel: '',
      tierModels: ['', '', '', '', ''],
      models: MODELS,
      modelsFetchedAt: null,
      defaultModelSet: true,
      retired: [],
    });
    expect((saved.body as SettingsDto).todo).toEqual(['sending', 'reading']);

    // A key the provider refuses is not taken as connected: the AI model is still to set up.
    noteKeyRefused('sk-ant-test-0123456789');
    expect(keyRefused('sk-ant-test-0123456789')).toBe(true);
    const refused = await get();
    expect(refused.model.keyRefused).toBe(true);
    expect(refused.todo).toEqual(['model', 'sending', 'reading']);
    noteKeyWorks('sk-ant-test-0123456789');
    expect((await get()).model.keyRefused).toBe(false);
    expect(config.ANTHROPIC_API_KEY).toBe('sk-ant-test-0123456789');
    // The next model call uses the new settings.
    expect(modelSettingsKey()).not.toBe(before);
    expect(sharedModel().provider).toBe('anthropic');

    // The key is never shown again, never stored in the clear, never in the audit log.
    const [row] = await db.select().from(settings).where(eq(settings.key, 'model'));
    const log = (await admin.call('GET', '/api/audit-log')).body as AuditEntryDto[];
    expect(JSON.stringify([saved.body, row, log])).not.toContain('sk-ant-test');
    expect(log.find((e) => e.action === 'settings.model_changed')).toMatchObject({ actor: 'admin@acme.test', detail: { provider: 'anthropic', keysChanged: ['anthropic'] } });

    // Changing the model keeps the key; the trial provider needs none.
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5' })).status).toBe(200);
    expect(config.ANTHROPIC_API_KEY).toBe('sk-ant-test-0123456789');
    // There is no demo mode to choose any more.
    expect((await admin.call('POST', '/api/settings/model/test', { defaultModel: 'mock' })).status).toBe(400);
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'mock' })).status).toBe(400);
    expect((await admin.call('DELETE', '/api/settings/model')).status).toBe(200);
    expect(sharedModel().provider).toBe('mock');
    expect(config.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('keeps a key for each provider, so switching back needs none typed again', async () => {
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } });
    // The Anthropic key is not sent to OpenAI: the first switch needs an OpenAI key.
    const noKey = await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6.2-astra' });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('API key');

    const saved = await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6.2-sol', apiKeys: { openai: 'sk-proj-test-0123456789' } });
    expect(saved.status).toBe(200);
    expect((saved.body as SettingsDto).model).toMatchObject({ source: 'saved', provider: 'openai', defaultModel: 'gpt-6.2-sol', hasKey: true, keys: { anthropic: true, openai: true }, keyRefused: false });
    expect(config.MODEL_PROVIDER).toBe('openai');
    expect(config.OPENAI_API_KEY).toBe('sk-proj-test-0123456789');
    expect(sharedModel().provider).toBe('openai');
    const [row] = await db.select().from(settings).where(eq(settings.key, 'model'));
    expect(JSON.stringify([saved.body, row])).not.toContain('sk-proj-test');
    expect(JSON.stringify(row)).not.toContain('sk-ant-test');

    // Back to Claude, and to GPT again, without typing a key.
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-sonnet-5-5' })).status).toBe(200);
    expect(sharedModel().provider).toBe('anthropic');
    expect(config.ANTHROPIC_API_KEY).toBe('sk-ant-test-0123456789');
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6-luna' })).status).toBe(200);
    expect(sharedModel().provider).toBe('openai');
    expect(config.OPENAI_API_KEY).toBe('sk-proj-test-0123456789');

    // A new key replaces only that provider's.
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6-luna', apiKeys: { openai: 'sk-proj-test-9876543210' } });
    expect(config.OPENAI_API_KEY).toBe('sk-proj-test-9876543210');
    expect(config.ANTHROPIC_API_KEY).toBe('sk-ant-test-0123456789');

    expect((await admin.call('DELETE', '/api/settings/model')).status).toBe(200);
    expect(config.OPENAI_API_KEY).toBeUndefined();
    expect(config.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('sets a model of its own for the allocator, from any provider with a key', async () => {
    const claude = { defaultModel: 'claude-opus-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } };
    expect((await admin.call('PUT', '/api/settings/model', { ...claude, allocatorModel: 'claude-haiku-5-5' })).status).toBe(200);
    expect(config.ALLOCATOR_MODEL).toBe('claude-haiku-5-5');
    expect((await get()).model.allocatorModel).toBe('claude-haiku-5-5');

    // A GPT model needs an OpenAI key first.
    const noKey = await admin.call('PUT', '/api/settings/model', { ...claude, allocatorModel: 'gpt-6-luna' });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('Allocator model');
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6.2-astra', apiKeys: { openai: 'sk-proj-test-0123456789' } });
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', allocatorModel: 'gpt-6-luna' })).status).toBe(200);
    expect(config.ALLOCATOR_MODEL).toBe('gpt-6-luna');
    expect(config.MODEL_PROVIDER).toBe('anthropic');

    // Empty: the default model again.
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', allocatorModel: '' })).status).toBe(200);
    expect(config.ALLOCATOR_MODEL).toBe('');
    const log = (await admin.call('GET', '/api/audit-log')).body as AuditEntryDto[];
    expect(log.some((e) => e.action === 'settings.model_changed' && (e.detail as { allocatorModel?: string }).allocatorModel === 'gpt-6-luna')).toBe(true);
  });

  it('sets a model of its own for the workflow builder, from any provider with a key', async () => {
    const claude = { defaultModel: 'claude-haiku-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } };
    expect((await admin.call('PUT', '/api/settings/model', { ...claude, builderModel: 'claude-opus-5-5' })).status).toBe(200);
    expect(config.BUILDER_MODEL).toBe('claude-opus-5-5');
    expect((await get()).model.builderModel).toBe('claude-opus-5-5');

    // A GPT model needs an OpenAI key first.
    const noKey = await admin.call('PUT', '/api/settings/model', { ...claude, builderModel: 'gpt-6.2-astra' });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('Workflow builder model');

    // Empty: the default model again.
    expect((await admin.call('PUT', '/api/settings/model', { ...claude, builderModel: '' })).status).toBe(200);
    expect(config.BUILDER_MODEL).toBe('');
    const log = (await admin.call('GET', '/api/audit-log')).body as AuditEntryDto[];
    expect(log.some((e) => e.action === 'settings.model_changed' && (e.detail as { builderModel?: string }).builderModel === 'claude-opus-5-5')).toBe(true);
  });

  it('tells anyone signed in which models a step can use, without any key', async () => {
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-sonnet-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } });
    const res = await admin.call('GET', '/api/ai-models');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ defaultModel: 'claude-sonnet-5-5', defaultLabel: 'Claude Sonnet 5.5', available: ['anthropic'] });
    // Each tier left on the default model says so.
    expect((res.body as AiModelsDto).tiers[0]).toEqual({ tier: 1, model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' });
    expect((await new Browser('http://localhost:5173').call('GET', '/api/ai-models')).status).toBe(401);
  });

  it('sets the model of each tier', async () => {
    const both = { apiKeys: { anthropic: 'sk-ant-test-0123456789', openai: 'sk-proj-test-0123456789' } };
    const tierModels = ['claude-opus-5-5', 'gpt-6.2-sol', '', 'claude-haiku-5-5', 'gpt-6-luna'];
    // Both keys at once, with the provider in use the default model's.
    const saved = await admin.call('PUT', '/api/settings/model', { ...both, defaultModel: 'gpt-6.2-astra', tierModels });
    expect(saved.status).toBe(200);
    expect((saved.body as SettingsDto).model).toMatchObject({ provider: 'openai', keys: { anthropic: true, openai: true }, tierModels, defaultModelSet: true, retired: [] });
    expect(config.MODEL_TIERS).toBe(tierModels.join(','));
    const tiers = ((await admin.call('GET', '/api/ai-models')).body as AiModelsDto).tiers;
    expect(tiers.map((t) => t.model)).toEqual(['claude-opus-5-5', 'gpt-6.2-sol', 'gpt-6.2-astra', 'claude-haiku-5-5', 'gpt-6-luna']);
    expect(tiers[1]!.label).toBe('GPT-6.2 Sol');

    // A tier's model needs a key for its provider.
    await admin.call('DELETE', '/api/settings/model');
    const noKey = await admin.call('PUT', '/api/settings/model', { apiKeys: { anthropic: 'sk-ant-test-0123456789' }, defaultModel: 'claude-opus-5-5', tierModels });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('Tier 2 model');
    // A default model of no provider Nodstep knows cannot be saved.
    expect(errorOf(await admin.call('PUT', '/api/settings/model', { ...both, defaultModel: 'llama-4' }))).toContain('Default model');
    // Fetching the list needs a key.
    expect((await admin.call('POST', '/api/settings/model/fetch', {})).status).toBe(400);
  });

  it('keeps the list of models up to date, and names the models in use that are retired', async () => {
    const claude = (id: string, name: string, at: string) => ({ id, display_name: name, created_at: at });
    let listed = [claude('claude-opus-5-5', 'Claude Opus 5.5', '2026-09-01T00:00:00Z'), claude('claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5', '2025-09-29T00:00:00Z'), claude('claude-haiku-5-5', 'Claude Haiku 5.5', '2026-08-01T00:00:00Z')];
    let calls = 0;
    const fake = (async () => (calls++, new Response(JSON.stringify({ data: listed }), { status: 200 }))) as unknown as typeof fetch;

    await admin.call('PUT', '/api/settings/model', {
      apiKeys: { anthropic: 'sk-ant-test-0123456789' },
      defaultModel: 'claude-opus-5-5',
      allocatorModel: 'claude-haiku-5-5',
      tierModels: ['', 'claude-sonnet-4-5', '', '', ''],
    });
    // A step of a workflow in use names a model of its own.
    const flow = JSON.parse(readFileSync(new URL('./fixtures/workflows/purchase-request.json', import.meta.url), 'utf8')) as { definition: { nodes: { type: string; model?: string }[] } };
    for (const node of flow.definition.nodes) if (node.type === 'ai') node.model = 'claude-haiku-5-5';
    await saveWorkflow(flow, null);

    // Nothing is known to be retired before the list is fetched.
    expect((await get()).model).toMatchObject({ models: MODELS, modelsFetchedAt: null, retired: [] });
    const day = new Date('2026-11-28T08:00:00Z');
    expect(await refreshModelListIfDue(day, fake)).toBe(true);
    let model = (await get()).model;
    expect(model.models.map((m) => m.id)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-4-5-20250929']);
    expect(model.modelsFetchedAt).toBe(day.toISOString());
    // A dated version of a model counts as that model.
    expect(model.retired).toEqual([]);
    // Not again the same day.
    expect(await refreshModelListIfDue(new Date('2026-11-28T20:00:00Z'), fake)).toBe(false);
    expect(calls).toBe(1);

    // The next day Haiku 5.5 is gone: the allocator and the step that use it are named.
    listed = listed.filter((m) => m.id !== 'claude-haiku-5-5');
    expect(await refreshModelListIfDue(new Date('2026-11-29T08:00:01Z'), fake)).toBe(true);
    model = (await get()).model;
    expect(model.models.map((m) => m.id)).not.toContain('claude-haiku-5-5');
    expect(model.retired).toHaveLength(1);
    expect(model.retired[0]!.model).toBe('claude-haiku-5-5');
    expect(model.retired[0]!.usedBy[0]).toBe('the allocator');
    expect(model.retired[0]!.usedBy[1]).toMatch(/^the step ".+" of Purchase request$/);

    // A provider that cannot be reached keeps its list, and is asked again the next day.
    const down = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch;
    expect(await refreshModelListIfDue(new Date('2026-11-30T08:00:02Z'), down)).toBe(true);
    expect((await get()).model.models.map((m) => m.id)).toEqual(model.models.map((m) => m.id));
  });

  it('uses Gemini with its own key, beside the other providers', async () => {
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } });
    const noKey = await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', tierModels: ['gemini-3.8-flash', '', '', '', ''] });
    expect(noKey.status).toBe(400);
    expect(errorOf(noKey)).toContain('Give the Google Gemini API key first');

    const saved = await admin.call('PUT', '/api/settings/model', { defaultModel: 'gemini-4-carbon', apiKeys: { gemini: 'AIza-test-0123456789' } });
    expect(saved.status).toBe(200);
    expect((saved.body as SettingsDto).model).toMatchObject({ provider: 'gemini', defaultModel: 'gemini-4-carbon', hasKey: true, keys: { anthropic: true, openai: false, gemini: true } });
    expect(config.MODEL_PROVIDER).toBe('gemini');
    expect(config.GEMINI_API_KEY).toBe('AIza-test-0123456789');
    expect(sharedModel().provider).toBe('gemini');
    const [row] = await db.select().from(settings).where(eq(settings.key, 'model'));
    expect(JSON.stringify(row)).not.toContain('AIza-test');

    const unknown = await admin.call('PUT', '/api/settings/model', { defaultModel: 'llama-4' });
    expect(errorOf(unknown)).toContain('Its name starts with claude-, gpt-, gemini-, grok- or compatible/.');
  });

  it('uses an OpenAI-compatible server, such as Ollama, by its address and with no key', async () => {
    const ollama = 'http://host.docker.internal:11434/v1';
    const noAddress = await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama3.3:70b' });
    expect(errorOf(noAddress)).toContain('Give the address of the OpenAI-compatible server first');
    const badAddress = await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama3.3:70b', addresses: { compatible: 'ftp://ollama' } });
    expect(badAddress.status).toBe(400);

    const saved = await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama3.3:70b', addresses: { compatible: ollama + '/' } });
    expect(saved.status).toBe(200);
    expect((saved.body as SettingsDto).model).toMatchObject({
      provider: 'compatible',
      hasKey: true,
      keys: { compatible: false },
      ready: { anthropic: false, compatible: true },
      addresses: { compatible: ollama },
    });
    expect(config.OPENAI_COMPATIBLE_BASE_URL).toBe(ollama);
    expect(sharedModel().provider).toBe('compatible');
    expect((await admin.call('GET', '/api/ai-models')).body).toMatchObject({ available: ['compatible'] });

    // Claude for most steps, the server's model for a tier; then the server taken away, which that tier needs.
    await admin.call('PUT', '/api/settings/model', {
      defaultModel: 'claude-opus-5-5',
      tierModels: ['', '', '', '', 'compatible/llama3.3:70b'],
      apiKeys: { anthropic: 'sk-ant-test-0123456789' },
    });
    expect((await get()).model).toMatchObject({ provider: 'anthropic', ready: { anthropic: true, compatible: true }, addresses: { compatible: ollama } });
    const removed = await admin.call('PUT', '/api/settings/model', {
      defaultModel: 'claude-opus-5-5',
      tierModels: ['', '', '', '', 'compatible/llama3.3:70b'],
      addresses: { compatible: '' },
    });
    expect(errorOf(removed)).toContain('Tier 5 model: compatible/llama3.3:70b is a model of OpenAI-compatible server');
    expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', addresses: { compatible: '' } })).status).toBe(200);
    expect((await get()).model).toMatchObject({ ready: { compatible: false }, addresses: {} });
    expect(config.OPENAI_COMPATIBLE_BASE_URL).toBe('');
  });

  it('never sends a server\'s key to another address than the one it was given for', async () => {
    // Two servers, each noting the key it is called with.
    const seen: Record<'first' | 'second', (string | undefined)[]> = { first: [], second: [] };
    const server = (name: 'first' | 'second') =>
      createServer((req, res) => {
        seen[name].push(req.headers.authorization);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'llama' }] }));
      });
    const [first, second] = [server('first'), server('second')];
    await Promise.all([first, second].map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', r))));
    const address = (s: typeof first) => 'http://127.0.0.1:' + (s.address() as AddressInfo).port + '/v1';
    try {
      const saved = await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama', addresses: { compatible: address(first) }, apiKeys: { compatible: 'sk-for-the-first-server' } });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect((await admin.call('POST', '/api/settings/model/fetch', {})).status).toBe(200);
      expect(seen.first).toEqual(['Bearer sk-for-the-first-server']);

      // Asking another address for its models, or trying it, goes without the saved key.
      expect((await admin.call('POST', '/api/settings/model/fetch', { addresses: { compatible: address(second) } })).status).toBe(200);
      await admin.call('POST', '/api/settings/model/test', { defaultModel: 'compatible/llama', addresses: { compatible: address(second) } });
      expect(seen.second.length).toBeGreaterThan(0);
      expect(seen.second.every((key) => key === undefined || key === 'Bearer none')).toBe(true);

      // Saving the new address without a key drops the old one: it is not kept for the new server.
      expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama', addresses: { compatible: address(second) } })).status).toBe(200);
      expect((await get()).model).toMatchObject({ keys: { compatible: false }, addresses: { compatible: address(second) } });
      expect(config.OPENAI_COMPATIBLE_API_KEY).toBeFalsy();
      // A key typed with an address goes to that address.
      seen.second.length = 0;
      expect((await admin.call('POST', '/api/settings/model/fetch', { addresses: { compatible: address(second) }, apiKeys: { compatible: 'sk-for-the-second' } })).status).toBe(200);
      expect(seen.second).toEqual(['Bearer sk-for-the-second']);

      // A key in the environment was given for the environment's address, and goes nowhere else.
      await db.delete(settings).where(eq(settings.key, 'model'));
      config.OPENAI_COMPATIBLE_BASE_URL = address(first);
      config.OPENAI_COMPATIBLE_API_KEY = 'sk-from-the-environment';
      await refreshSettings();
      seen.first.length = 0;
      seen.second.length = 0;
      expect((await admin.call('POST', '/api/settings/model/fetch', {})).status).toBe(200);
      expect(seen.first).toEqual(['Bearer sk-from-the-environment']);
      expect((await admin.call('POST', '/api/settings/model/fetch', { addresses: { compatible: address(second) } })).status).toBe(200);
      expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama', addresses: { compatible: address(second) } })).status).toBe(200);
      expect((await admin.call('POST', '/api/settings/model/fetch', {})).status).toBe(200);
      expect(seen.second.every((key) => key === undefined)).toBe(true);
      expect(seen.second).toHaveLength(2);
      // Back at the environment's address, its key is used again.
      expect((await admin.call('PUT', '/api/settings/model', { defaultModel: 'compatible/llama', addresses: { compatible: address(first) } })).status).toBe(200);
      seen.first.length = 0;
      expect((await admin.call('POST', '/api/settings/model/fetch', {})).status).toBe(200);
      expect(seen.first).toEqual(['Bearer sk-from-the-environment']);
    } finally {
      for (const s of [first, second]) {
        s.closeAllConnections();
        await new Promise((r) => s.close(r));
      }
    }
  });

  it('reads a key saved before each provider kept its own', async () => {
    // As saved by the previous version: one key, for the provider in use.
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'gpt-6.2-astra', apiKeys: { openai: 'sk-proj-test-0123456789' } });
    const [row] = await db.select().from(settings).where(eq(settings.key, 'model'));
    const { secrets, ...rest } = row!.value as { secrets: { openai: string } };
    await db.update(settings).set({ value: { ...rest, secret: secrets.openai } }).where(eq(settings.key, 'model'));
    await refreshSettings();
    expect(config.OPENAI_API_KEY).toBe('sk-proj-test-0123456789');
    expect((await get()).model).toMatchObject({ provider: 'openai', keys: { anthropic: false, openai: true } });

    // Adding the other provider's key keeps this one.
    await admin.call('PUT', '/api/settings/model', { defaultModel: 'claude-opus-5-5', apiKeys: { anthropic: 'sk-ant-test-0123456789' } });
    expect((await get()).model.keys).toEqual({ anthropic: true, openai: true, gemini: false, xai: false, compatible: false });
    expect(config.OPENAI_API_KEY).toBe('sk-proj-test-0123456789');
  });

  it('has no single sign-on: email and password is the way in', async () => {
    expect(Object.keys((await new Client(app).get('/api/auth/methods')).body as SignInMethodsDto)).toEqual(['delivery']);
    expect((await new Client(app).get('/api/auth/oidc/start')).status).toBe(404);
    expect((await admin.call('PUT', '/api/settings/signin', { links: false, sso: null })).status).toBe(404);
    expect((await admin.call('DELETE', '/api/settings/signin')).status).toBe(400);
    expect((await get())).not.toHaveProperty('signin');
  });
});

describe('requests from other pages', () => {
  it('refuses a change that did not come from a Nodstep page, and frames no page', async () => {
    const admin = new Browser();
    expect((await admin.call('POST', '/api/setup', { password: 'test-password-123', email: 'admin@acme.test', name: 'Ada' })).status).toBe(200);
    const change = { appUrl: 'http://localhost:3000', timezone: 'Europe/London' };

    // A page on another site, or on a sibling address of the same site, using the admin's cookie.
    for (const origin of ['https://evil.test', 'http://files.localhost:3000', 'null']) {
      const res = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: { origin, host: 'localhost:3000' }, cookies: { nodstep_session: admin.cookie }, payload: change });
      expect(res.statusCode, origin).toBe(403);
    }
    // A browser that names no origin still says where the request came from.
    const sameSite = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: { host: 'localhost:3000', 'sec-fetch-site': 'same-site' }, cookies: { nodstep_session: admin.cookie }, payload: change });
    expect(sameSite.statusCode).toBe(403);
    expect(config.TIMEZONE).not.toBe('Europe/London');

    // Nodstep's own page.
    expect((await admin.call('PUT', '/api/settings/general', change)).status).toBe(200);
    expect(config.TIMEZONE).toBe('Europe/London');

    // Other systems prove who they are without the cookie, so their calls are not held to it.
    const event = await app.inject({ method: 'POST', url: '/api/events/00000000-0000-4000-8000-000000000000', headers: { origin: 'https://erp.example.com', authorization: 'Bearer nope' }, payload: {} });
    expect(event.statusCode).not.toBe(403);

    // Every answer says it may not be framed, and limits what a page may load.
    const page = await app.inject({ method: 'GET', url: '/api/setup/status' });
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(String(page.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
  });
});
