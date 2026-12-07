/** Hosting several companies: each on its own database, reached by its own address. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobDto, JobSummaryDto, UserDto, WorkflowSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { baseConfig, buildTenants, config } from '../src/config';
import { closeDatabases, db, pool } from '../src/db/client';
import { users } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { testOutbox } from '../src/mailer';
import { MockAdapter } from '../src/model';
import { setupCode } from '../src/services/setup-code';
import { saveWorkflow } from '../src/services/workflows';
import { fetchModels } from '../src/model/catalog';
import { guardedFetch } from '../src/services/guarded-fetch';
import { allTenants, eachTenant, runInTenant, setTenants, tenantForHost, type Tenant } from '../src/tenancy';
import { lastLinkToken, resetDb } from './helpers';

let app: FastifyInstance;
let acme: Tenant;
let bolt: Tenant;

/** A database next to the test database, for one company. */
const databaseUrl = (suffix: string) => {
  const url = new URL(baseConfig.DATABASE_URL);
  url.pathname += '_' + suffix;
  return url.href;
};

const FILE = () => ({
  tenants: [
    {
      id: 'acme',
      name: 'Acme Trading',
      settings: { DATABASE_URL: databaseUrl('acme'), APP_URL: 'https://acme.nodstep.test', MAIL_FROM: 'Acme AI <ai@acme.test>', COMPANY_EMAIL_DOMAINS: 'acme.test' },
    },
    {
      id: 'bolt',
      name: 'Bolt Supplies',
      hosts: ['bolt.internal:8080'],
      settings: { DATABASE_URL: databaseUrl('bolt'), APP_URL: 'https://bolt.nodstep.test', MAIL_FROM: 'Bolt AI <ai@bolt.test>', COMPANY_EMAIL_DOMAINS: 'bolt.test', INSIDE_HOSTS: 'ollama.internal, 127.0.0.1' },
    },
  ],
});

beforeAll(async () => {
  // The two company databases are created from the ordinary test database.
  for (const suffix of ['acme', 'bolt']) {
    const name = new URL(databaseUrl(suffix)).pathname.slice(1);
    const found = await pool.query('select 1 from pg_database where datname = $1', [name]);
    if (found.rowCount === 0) await pool.query('create database "' + name + '"');
  }
  setTenants(buildTenants(FILE(), { NODE_ENV: 'test', MODEL_PROVIDER: 'mock', CONNECTOR_SECRET_KEY: 'test-only-connector-secret-key' }));
  [acme, bolt] = allTenants() as [Tenant, Tenant];
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  setTenants(null);
  await closeDatabases();
});

beforeEach(async () => {
  await eachTenant(resetDb, {
    onError: (err) => {
      throw err;
    },
  });
  testOutbox.length = 0;
});

/** A browser that talks to one company's address and keeps its cookies. */
class Browser {
  cookies: Record<string, string> = {};
  constructor(private readonly host: string) {}

  async call(method: 'GET' | 'POST', url: string, body?: object) {
    const res = await app.inject({ method, url, headers: { host: this.host }, cookies: this.cookies, ...(body ? { payload: body } : {}) });
    for (const cookie of res.cookies) if (cookie.value) this.cookies[cookie.name] = cookie.value;
    return { status: res.statusCode, body: res.json() as unknown };
  }
  get = (url: string) => this.call('GET', url);
  post = (url: string, body: object = {}) => this.call('POST', url, body);
}

/** Set a company up: its first admin, and a business manager who is signed in. */
async function setUp(host: string, domain: string) {
  const admin = new Browser(host);
  // Each company has its own setup code, written to the server log for whoever installs it.
  const code = runInTenant(tenantForHost(host)!, setupCode);
  expect((await admin.post('/api/setup', { password: 'test-password-123', email: 'admin@' + domain, name: 'Admin', code })).status).toBe(200);
  expect((await admin.post('/api/setup/finish')).status).toBe(200);
  const roles = (await admin.get('/api/roles')).body as { id: string; name: string }[];
  const email = 'boss@' + domain;
  expect((await admin.post('/api/users', { email, name: 'Boss', roleIds: [roles.find((r) => r.name === 'business_manager')!.id] })).status).toBe(201);
  const manager = new Browser(host);
  expect((await manager.post('/api/auth/verify', { token: lastLinkToken(email), password: 'test-password-123' })).status).toBe(200);
  return { admin, manager };
}

const NOTE = (name: string) => ({
  name,
  definition: {
    schemaVersion: 1,
    start: 'tell',
    nodes: [{ id: 'tell', type: 'action', name: 'Tell the requester', action: 'notify_internal', params: { to: '{{requester.email}}', subject: 'Done', body: 'Done for ' + name + '.' } }],
    edges: [],
  },
});

describe('the tenants file', () => {
  const env = { NODE_ENV: 'test', MODEL_PROVIDER: 'mock' };
  const one = (id: string, settings: Record<string, string | number>) => ({ id, name: id, settings });
  const a = { DATABASE_URL: 'postgres://db.test/a', APP_URL: 'https://a.nodstep.test' };
  const b = { DATABASE_URL: 'postgres://db.test/b', APP_URL: 'https://b.nodstep.test' };
  const problem = (tenants: object[], shared: Record<string, string> = env) => {
    try {
      buildTenants({ tenants }, shared);
    } catch (err) {
      return (err as Error).message;
    }
    return '';
  };

  it('refuses two companies that would share anything', () => {
    expect(problem([one('a', a), one('b', b)])).toBe('');
    // The same database, even with another user name or password in the URL.
    expect(problem([one('a', a), one('b', { ...b, DATABASE_URL: 'postgres://other:pw@db.test:5432/a' })])).toMatch(/"a" and "b" have the same DATABASE_URL/);
    expect(problem([one('a', a), one('b', { ...b, APP_URL: 'https://A.nodstep.test/' })])).toMatch(/same web address/);
    expect(problem([one('a', a), one('a', b)])).toMatch(/listed twice/);
  });

  it('needs a database and an address for every company, and knows which settings are whose', () => {
    expect(problem([one('a', { APP_URL: a.APP_URL })])).toMatch(/DATABASE_URL is required/);
    expect(problem([one('a', { DATABASE_URL: a.DATABASE_URL })])).toMatch(/APP_URL is required/);
    expect(problem([one('a', { ...a, PORT: 4000 })])).toMatch(/PORT belongs to the whole deployment/);
    expect(problem([one('a', { ...a, COLOUR: 'blue' })])).toMatch(/COLOUR is not a setting/);
    expect(problem([one('Not An Id', a)])).toMatch(/lower-case/);
  });

  it('refuses a setup code of its own that is easier to guess than a made one', () => {
    expect(problem([one('a', { ...a, SETUP_CODE: 'abc' })])).toMatch(/at least 16 characters.*SETUP_CODE/s);
    // Spaces and hyphens do not count: they are dropped when the code is typed.
    expect(problem([one('a', { ...a, SETUP_CODE: 'AB-CD-EF-GH-JK-LM-NP-Q' })])).toMatch(/at least 16 characters/);
    expect(problem([one('a', { ...a, SETUP_CODE: 'ABCD-EFGH-JKLM-NPQR' })])).toBe('');
    expect(problem([one('a', { ...a, SETUP_CODE: 'off' })])).toBe('');
  });

  it('never hands one company the shared mailbox or domains', () => {
    const shared = {
      ...env,
      // Set for the whole deployment, as someone moving from one company to several might leave them.
      IMAP_HOST: 'imap.first-company.test',
      IMAP_USER: 'ai@first-company.test',
      IMAP_PASSWORD: 'secret',
      COMPANY_EMAIL_DOMAINS: 'first-company.test',
      TRUSTED_AUTHSERV_ID: 'mx.first-company.test',
      MAIL_FROM: 'First <ai@first-company.test>',
      DATABASE_URL: 'postgres://db.test/first',
      // These may be shared.
      ANTHROPIC_API_KEY: 'host-key',
      TIMEZONE: 'Asia/Hong_Kong',
      SMTP_URL: 'smtp://relay.test',
    };
    const [tenant] = buildTenants({ tenants: [one('a', { ...a, TIMEZONE: 'Europe/London' })] }, shared);
    expect(tenant!.settings).toMatchObject({
      DATABASE_URL: a.DATABASE_URL,
      COMPANY_EMAIL_DOMAINS: [],
      MAIL_FROM: 'Nodstep <ai@localhost>',
      ANTHROPIC_API_KEY: 'host-key',
      SMTP_URL: 'smtp://relay.test',
      // The company's own value wins over the shared one.
      TIMEZONE: 'Europe/London',
    });
    for (const key of ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD', 'TRUSTED_AUTHSERV_ID']) {
      expect(tenant!.settings[key], key).toBeUndefined();
    }
  });

  it('finds a company by any of its addresses', () => {
    expect(tenantForHost('acme.nodstep.test')?.id).toBe('acme');
    expect(tenantForHost('ACME.nodstep.test:443')?.id).toBe('acme');
    expect(tenantForHost('bolt.internal:8080')?.id).toBe('bolt');
    expect(tenantForHost('bolt.internal:9090')).toBeNull();
    expect(tenantForHost('acme.nodstep.test.evil.test')).toBeNull();
    expect(tenantForHost(undefined)).toBeNull();
  });
});

describe('several companies in one deployment', () => {
  it('serves each company at its own address and nothing anywhere else', async () => {
    const stranger = new Browser('unknown.nodstep.test');
    expect(await stranger.get('/api/setup/status')).toEqual({ status: 404, body: { error: 'No company is hosted at this address.' } });
    expect((await stranger.post('/api/setup', { password: 'test-password-123', email: 'x@x.test', name: 'X' })).status).toBe(404);
    // The health check answers whatever the address.
    expect((await stranger.get('/api/health')).status).toBe(200);

    // Each company is set up on its own.
    expect((await new Browser('acme.nodstep.test').get('/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: true, adminCreated: false });
    // One company's setup code does not open another company.
    const boltCode = runInTenant(bolt, setupCode);
    expect(boltCode).not.toBe(runInTenant(acme, setupCode));
    expect((await new Browser('acme.nodstep.test').post('/api/setup', { password: 'test-password-123', email: 'x@acme.test', name: 'X', code: boltCode })).status).toBe(403);
    const acmePeople = await setUp('acme.nodstep.test', 'acme.test');
    expect((await new Browser('acme.nodstep.test').get('/api/setup/status')).body).toEqual({ needsSetup: false, codeRequired: false, adminCreated: false });
    expect((await new Browser('bolt.nodstep.test').get('/api/setup/status')).body).toEqual({ needsSetup: true, codeRequired: true, adminCreated: false });
    const boltPeople = await setUp('bolt.nodstep.test', 'bolt.test');

    // Each sees only its own people.
    const emails = async (browser: Browser) => ((await browser.get('/api/users')).body as UserDto[]).map((u) => u.email).sort();
    expect(await emails(acmePeople.admin)).toEqual(['admin@acme.test', 'boss@acme.test']);
    expect(await emails(boltPeople.admin)).toEqual(['admin@bolt.test', 'boss@bolt.test']);
  });

  it('does not accept one company\'s session at another company\'s address', async () => {
    const { admin } = await setUp('acme.nodstep.test', 'acme.test');
    await setUp('bolt.nodstep.test', 'bolt.test');
    expect((await admin.get('/api/me')).status).toBe(200);

    const moved = new Browser('bolt.nodstep.test');
    moved.cookies = { ...admin.cookies };
    expect((await moved.get('/api/me')).status).toBe(401);
    expect((await moved.get('/api/users')).status).toBe(401);
    // A sign-in link for one company does nothing at the other.
    await admin.post('/api/auth/forgot-password', { email: 'boss@acme.test' });
    const token = lastLinkToken('boss@acme.test');
    expect((await new Browser('bolt.nodstep.test').post('/api/auth/verify', { token, password: 'test-password-123' })).status).toBe(400);
    expect((await new Browser('acme.nodstep.test').post('/api/auth/verify', { token, password: 'test-password-123' })).status).toBe(200);
  });

  it('keeps workflows, jobs and email links apart, and the worker serves both', async () => {
    const acmePeople = await setUp('acme.nodstep.test', 'acme.test');
    const boltPeople = await setUp('bolt.nodstep.test', 'bolt.test');
    // Invitations point to the company's own address.
    expect(testOutbox.find((m) => m.to === 'boss@acme.test')!.text).toContain('https://acme.nodstep.test/auth/verify#token=');
    expect(testOutbox.find((m) => m.to === 'boss@bolt.test')!.text).toContain('https://bolt.nodstep.test/auth/verify#token=');

    const acmeFlow = await runInTenant(acme, () => saveWorkflow(NOTE('Acme note'), null));
    const boltFlow = await runInTenant(bolt, () => saveWorkflow(NOTE('Bolt note'), null));
    const names = async (browser: Browser) => ((await browser.get('/api/workflows')).body as WorkflowSummaryDto[]).map((w) => w.name);
    expect(await names(acmePeople.manager)).toEqual(['Acme note']);
    expect(await names(boltPeople.manager)).toEqual(['Bolt note']);

    // One company cannot start, or even see, the other's workflow.
    expect((await boltPeople.manager.post('/api/jobs', { workflowId: acmeFlow.id, text: 'Go' })).status).toBeGreaterThanOrEqual(400);
    const acmeJob = (await acmePeople.manager.post('/api/jobs', { workflowId: acmeFlow.id, text: 'Go' })).body as JobSummaryDto;
    const boltJob = (await boltPeople.manager.post('/api/jobs', { workflowId: boltFlow.id, text: 'Go' })).body as JobSummaryDto;
    expect((await boltPeople.manager.get('/api/jobs/' + acmeJob.id)).status).toBe(404);

    // The worker: one engine per company, each given a turn.
    testOutbox.length = 0;
    const engines = new Map<string, Engine>();
    await eachTenant(async () => {
      const engine = new Engine({ model: new MockAdapter() });
      engines.set(config.APP_URL, engine);
      await engine.runUntilIdle();
    });
    expect([...engines.keys()]).toEqual(['https://acme.nodstep.test', 'https://bolt.nodstep.test']);

    expect(((await acmePeople.manager.get('/api/jobs/' + acmeJob.id)).body as JobDto).status).toBe('completed');
    expect(((await boltPeople.manager.get('/api/jobs/' + boltJob.id)).body as JobDto).status).toBe('completed');
    expect(((await acmePeople.manager.get('/api/jobs')).body as JobSummaryDto[]).map((j) => j.id)).toEqual([acmeJob.id]);
    // Each requester heard only about their own job.
    const told = (address: string) => testOutbox.filter((m) => [m.to].flat().includes(address)).map((m) => m.text);
    expect(told('boss@acme.test')).toContain('Done for Acme note.');
    expect(told('boss@acme.test').join('\n')).not.toContain('Bolt');
    expect(told('boss@bolt.test')).toContain('Done for Bolt note.');
  });

  it('refuses to touch data or company settings without knowing whose they are', async () => {
    expect(() => db.select().from(users)).toThrow(/outside any company's context/);
    expect(() => config.APP_URL).toThrow(/outside any company's context/);
    expect(() => config.COMPANY_EMAIL_DOMAINS).toThrow(/outside any company's context/);
    // Settings of the process itself can still be read.
    expect(config.NODE_ENV).toBe('test');
    expect(runInTenant(bolt, () => config.COMPANY_EMAIL_DOMAINS)).toEqual(['bolt.test']);
    expect(await runInTenant(acme, async () => (await db.select().from(users)).length)).toBe(0);
  });

  it('keeps a company away from the network inside the server, unless whoever runs the server allowed the host', async () => {
    const inside = createServer((_req, res) => res.end(JSON.stringify({ data: [{ id: 'secret-model' }] })));
    await new Promise<void>((r) => inside.listen(0, '127.0.0.1', r));
    const port = (inside.address() as AddressInfo).port;
    const url = 'http://127.0.0.1:' + port + '/v1';
    try {
      // A company's system admin is not the person who runs the server: an address next to the server is not theirs to reach.
      const refused = /inside the network of the server Nodstep runs on.*INSIDE_HOSTS/;
      await expect(runInTenant(acme, () => guardedFetch(url))).rejects.toThrow(refused);
      await expect(runInTenant(acme, () => guardedFetch('http://localhost:' + port + '/v1'))).rejects.toThrow(refused);
      await expect(runInTenant(acme, () => guardedFetch('http://[::ffff:127.0.0.1]:' + port + '/v1'))).rejects.toThrow(refused);
      // The address of an AI server goes through the same check.
      const listed = await runInTenant(acme, () => fetchModels({ compatible: { baseUrl: url } }));
      expect(listed).toMatchObject({ models: [], errors: [{ provider: 'compatible', error: expect.stringMatching(refused) }] });

      // Bolt was allowed this host in the tenants file.
      expect(runInTenant(bolt, () => config.INSIDE_HOSTS)).toEqual(['ollama.internal', '127.0.0.1']);
      expect(await (await runInTenant(bolt, () => guardedFetch(url))).text()).toContain('secret-model');
      expect((await runInTenant(bolt, () => fetchModels({ compatible: { baseUrl: url } }))).models).toMatchObject([{ id: 'compatible/secret-model' }]);
      // The connection Bolt opened is not there for Acme to use.
      await expect(runInTenant(acme, () => guardedFetch(url))).rejects.toThrow(refused);
      // What is never reached stays so for everyone.
      await expect(runInTenant(bolt, () => guardedFetch('http://169.254.169.254/latest/meta-data'))).rejects.toThrow(/Nodstep never connects to 169\.254\.169\.254/);
    } finally {
      inside.closeAllConnections();
      await new Promise((r) => inside.close(r));
    }
  });

  it('carries on with the other companies when one fails', async () => {
    const reached: string[] = [];
    const failed: string[] = [];
    await eachTenant(
      async () => {
        reached.push(config.APP_URL);
        if (config.APP_URL.includes('acme')) throw new Error('mail server down');
      },
      { onError: (_err, tenant) => failed.push(tenant!.id) },
    );
    expect(reached).toEqual(['https://acme.nodstep.test', 'https://bolt.nodstep.test']);
    expect(failed).toEqual(['acme']);
  });
});
