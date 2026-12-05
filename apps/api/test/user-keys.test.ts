/**
 * People's own keys for a connector: a job calls the other system with its
 * requester's own key where a system admin gave one, so that system records
 * them as the one who acted. Exercised against real local servers.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntryDto, ConnectorDto, InboxItemDto, JobDto, JobSummaryDto, UserDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { connectors, connectorUserCredentials } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { MockAdapter } from '../src/model';
import { signInHeaders } from '../src/services/connector-oauth';
import { testOutbox } from '../src/mailer';
import { Client, company, resetDb } from './helpers';

const SHARED = 'Bearer shared-service-account';
const MEI_KEY = 'Bearer mei-own-key';
const BOSS_KEY = 'Bearer boss-own-key';
/** Who the ERP says a key belongs to. Any other key is refused. */
const OWNERS: Record<string, string> = { [SHARED]: 'nodstep-service', [MEI_KEY]: 'mei', [BOSS_KEY]: 'bo' };

let app: FastifyInstance;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;
let sam: Client;

/* ---------- A small ERP that records who created each order ---------- */

const orders: Record<string, { id: string; customer: string; createdBy: string }> = {};
/** The key each request came with. */
let seen: string[] = [];
let mcp: Server;
let api: Server;
let mcpUrl: string;
let apiUrl: string;

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
};

function erpServer(createdBy: string): McpServer {
  const server = new McpServer({ name: 'test-erp', version: '1.0.0' });
  server.registerTool(
    'whoami',
    { description: 'Who the key belongs to.', inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ({ content: [{ type: 'text', text: JSON.stringify({ user: createdBy }) }] }),
  );
  server.registerTool(
    'create_order',
    { description: 'Create a sales order.', inputSchema: { customer: z.string() }, annotations: { readOnlyHint: false } },
    async ({ customer }) => {
      const id = 'SO-' + (Object.keys(orders).length + 1);
      orders[id] = { id, customer, createdBy };
      return { content: [{ type: 'text', text: JSON.stringify(orders[id]) }] };
    },
  );
  return server;
}

beforeAll(async () => {
  app = await buildApp();
  mcp = createServer(async (req, res) => {
    const key = req.headers.authorization ?? '';
    seen.push(key);
    const owner = OWNERS[key];
    if (!owner) return void res.writeHead(401).end();
    const server = erpServer(owner);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, await readBody(req));
  });
  api = createServer(async (req, res) => {
    const key = req.headers.authorization ?? '';
    seen.push(key);
    await readBody(req);
    const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const owner = OWNERS[key];
    if (!owner) return send(401, { error: 'unauthorised' });
    return send(200, { user: owner });
  });
  await Promise.all([new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r)), new Promise<void>((r) => api.listen(0, '127.0.0.1', r))]);
  mcpUrl = 'http://127.0.0.1:' + (mcp.address() as AddressInfo).port + '/mcp';
  apiUrl = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
});

afterAll(async () => {
  mcp.close();
  api.close();
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei, sam } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  for (const id of Object.keys(orders)) delete orders[id];
  seen = [];
});

/* ---------- Helpers ---------- */

const MCP_CONNECTOR = () => ({ type: 'mcp', name: 'erp', settings: { url: mcpUrl }, secrets: { headers: { Authorization: SHARED } } });
const HTTP_CONNECTOR = () => ({
  type: 'http',
  name: 'books',
  settings: { baseUrl: apiUrl, actions: [{ name: 'whoami', description: 'Who the key belongs to.', method: 'GET', path: '/whoami', paramSchema: { type: 'object', properties: {} } }] },
  secrets: { headers: { Authorization: SHARED } },
});

const list = async () => (await admin.get('/api/connectors')).body as ConnectorDto[];
const connector = async (name: string) => (await list()).find((c) => c.name === name)!;
const auditLog = async () => (await admin.get('/api/audit-log')).body as AuditEntryDto[];
const userId = async (email: string) => ((await admin.get('/api/users')).body as UserDto[]).find((u) => u.email === email)!.id;
const giveKey = async (name: string, email: string, key: string) =>
  admin.call('PUT', '/api/connectors/' + (await connector(name)).id + '/user-keys/' + (await userId(email)), { headers: { Authorization: key } });

async function classify(action: string, as: 'read' | 'write') {
  const found = (await list()).flatMap((c) => c.actions).find((t) => t.name === action)!;
  expect((await admin.call('PATCH', '/api/actions/' + found.id, { class: as })).status).toBe(200);
}

const workflow = (name: string, action: string, params: object, approval: boolean) => ({
  name,
  definition: {
    schemaVersion: 1,
    start: approval ? 'ok' : 'call',
    nodes: [
      ...(approval ? [{ id: 'ok', type: 'approval', name: 'Confirm', approver: { requester: true }, mode: 'approve', title: 'Go ahead?' }] : []),
      { id: 'call', type: 'action', name: 'Call the ERP', action, params },
    ],
    edges: approval ? [{ from: 'ok', to: 'call', when: 'approved' }] : [],
  },
});

/** Publish the workflow, and have `who` start a job of it and approve it where asked. */
async function save(definition: object): Promise<string> {
  const saved = await admin.post('/api/workflows', definition);
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  return saved.body.id as string;
}
async function runAs(who: Client, workflowId: string, text = 'Acme Trading'): Promise<JobDto> {
  const started = (await who.post('/api/jobs', { workflowId, text })).body as JobSummaryDto;
  await engine.runUntilIdle();
  const [item] = (await who.get('/api/inbox')).body as InboxItemDto[];
  if (item) {
    await who.post('/api/approvals/' + item.id + '/decide', { decision: 'approved' });
    await engine.runUntilIdle();
  }
  return (await who.get('/api/jobs/' + started.id)).body as JobDto;
}

/* ---------- Tests ---------- */

describe("people's own keys: administration", () => {
  it('is for system admins, and never gives a key back', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    const erp = await connector('erp');
    const meiId = await userId('mei@acme.test');
    expect((await manager.call('PUT', '/api/connectors/' + erp.id + '/user-keys/' + meiId, { headers: { Authorization: MEI_KEY } })).status).toBe(403);
    expect((await mei.call('PUT', '/api/connectors/' + erp.id + '/user-keys/' + meiId, { headers: { Authorization: MEI_KEY } })).status).toBe(403);
    expect((await admin.call('PUT', '/api/connectors/' + erp.id + '/user-keys/' + meiId, { headers: {} })).status).toBe(400);
    expect((await giveKey('erp', 'mei@acme.test', MEI_KEY)).status).toBe(200);

    expect((await connector('erp')).userKeys).toEqual([
      { userId: meiId, name: 'Mei', email: 'mei@acme.test', headerNames: ['Authorization'], signIn: null, setBy: 'admin@acme.test', setAt: expect.any(String) },
    ]);
    expect((await connector('erp')).userCredentials).toBe('fallback');
    const people = (await admin.get('/api/users')).body as UserDto[];
    expect(people.find((u) => u.email === 'mei@acme.test')!.connectors).toEqual([{ name: 'erp', state: 'key', renewsItself: false }]);
    expect(people.find((u) => u.email === 'sam@acme.test')!.connectors).toEqual([]);

    // The key is in no API response, not in the audit log, and not readable in the database.
    expect(JSON.stringify(await list())).not.toContain('mei-own-key');
    expect(JSON.stringify(await auditLog())).not.toContain('mei-own-key');
    const [row] = await db.select().from(connectorUserCredentials).where(eq(connectorUserCredentials.userId, meiId));
    expect(row!.configEncrypted).toMatch(/^v1:/);
    expect((await auditLog()).find((e) => e.action === 'connector.user_key_set')!.detail).toEqual({ name: 'erp', user: 'mei@acme.test', headers: ['Authorization'], replaced: false });

    // Replacing it is recorded as such; removing it twice is refused the second time.
    await giveKey('erp', 'mei@acme.test', 'Bearer another');
    expect((await auditLog()).find((e) => e.action === 'connector.user_key_set')!.detail).toMatchObject({ replaced: true });
    expect((await admin.call('DELETE', '/api/connectors/' + erp.id + '/user-keys/' + meiId)).status).toBe(200);
    expect((await admin.call('DELETE', '/api/connectors/' + erp.id + '/user-keys/' + meiId)).status).toBe(404);
    expect((await connector('erp')).userKeys).toEqual([]);
    expect((await auditLog()).find((e) => e.action === 'connector.user_key_removed')!.detail).toEqual({ name: 'erp', user: 'mei@acme.test' });
  });

  it("forgets people's keys when the connector moves to another server, and keeps them on the same one", async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await giveKey('erp', 'mei@acme.test', MEI_KEY);
    const erp = await connector('erp');
    await admin.call('PATCH', '/api/connectors/' + erp.id, { settings: { url: mcpUrl + '/' } });
    expect((await connector('erp')).userKeys).toHaveLength(1);

    await admin.call('PATCH', '/api/connectors/' + erp.id, { settings: { url: apiUrl + '/mcp' } });
    expect((await connector('erp')).userKeys).toEqual([]);
    expect((await auditLog()).find((e) => e.action === 'connector.updated')!.detail).toMatchObject({ userKeysRemoved: ['mei@acme.test'] });
  });

  it('goes with the connector when it is deleted', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await giveKey('erp', 'mei@acme.test', MEI_KEY);
    await admin.call('DELETE', '/api/connectors/' + (await connector('erp')).id);
    expect(await db.select().from(connectorUserCredentials)).toEqual([]);
  });
});

describe("people's own keys: calls", () => {
  it("acts as the requester with their own key, and with the shared credentials for anyone else", async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp.create_order', 'write');
    await giveKey('erp', 'mei@acme.test', MEI_KEY);
    const create = await save(workflow('Create', 'erp.create_order', { customer: '{{trigger.text}}' }, true));

    seen = [];
    const mine = await runAs(mei, create, 'Bright Stores');
    expect(mine.status).toBe('completed');
    expect(mine.steps.at(-1)!.output).toMatchObject({ customer: 'Bright Stores', createdBy: 'mei' });
    expect(mine.steps.at(-1)!.trace).toMatchObject({ actedAs: 'requester' });
    // Only her key was sent: the shared one was not added to it.
    expect(new Set(seen)).toEqual(new Set([MEI_KEY]));
    expect((await auditLog()).find((e) => e.action === 'action.write_executed')!.detail).toMatchObject({ action: 'erp.create_order', actedAs: 'requester' });

    seen = [];
    const his = await runAs(sam, create, 'Cedar Imports');
    expect(his.steps.at(-1)!.output).toMatchObject({ customer: 'Cedar Imports', createdBy: 'nodstep-service' });
    expect(his.steps.at(-1)!.trace).toMatchObject({ actedAs: 'shared' });
    expect(new Set(seen)).toEqual(new Set([SHARED]));
    // Neither key reaches the job record.
    expect(JSON.stringify([mine, his])).not.toMatch(/mei-own-key|shared-service-account/);
  });

  it('stops the step for a requester with no key, when the connector asks for each person\'s own', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp.whoami', 'read');
    await giveKey('erp', 'mei@acme.test', MEI_KEY);
    const erp = await connector('erp');
    expect((await manager.call('PATCH', '/api/connectors/' + erp.id, { userCredentials: 'required' })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/connectors/' + erp.id, { userCredentials: 'required' })).status).toBe(200);
    expect((await auditLog()).find((e) => e.action === 'connector.updated')!.detail).toMatchObject({ userCredentials: 'required' });
    const whoami = await save(workflow('Who', 'erp.whoami', {}, false));

    seen = [];
    const his = await runAs(sam, whoami);
    expect(his).toMatchObject({ status: 'failed' });
    expect(his.error).toBe(
      'Sam has no key of their own for "erp", and this system acts only with each person\'s own key. A system admin can add one under People\'s own keys on the Connectors page.',
    );
    // Nothing was sent: not even the shared credentials.
    expect(seen).toEqual([]);

    expect((await runAs(mei, whoami)).steps[0]!.output).toEqual({ user: 'mei' });
  });

  it('says whose key was refused, and never tries the shared credentials instead', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.whoami', 'read');
    await classify('books.whoami', 'read');
    await giveKey('erp', 'mei@acme.test', 'Bearer revoked');
    await giveKey('books', 'mei@acme.test', 'Bearer revoked');

    seen = [];
    const mcpJob = await runAs(mei, await save(workflow('Who', 'erp.whoami', {}, false)));
    // Failed for good: trying again would not help.
    expect(mcpJob).toMatchObject({ status: 'failed' });
    expect(mcpJob.error).toBe(new URL(mcpUrl).host + " did not accept Mei's own key (it said 401). A system admin can replace it under People's own keys on the Connectors page.");
    expect(seen).not.toContain(SHARED);

    seen = [];
    const httpJob = await runAs(mei, await save(workflow('Books', 'books.whoami', {}, false)));
    expect(httpJob).toMatchObject({ status: 'failed' });
    expect(httpJob.error).toBe(new URL(apiUrl).host + " did not accept Mei's own key (it said 401). A system admin can replace it under People's own keys on the Connectors page.");
    expect(seen).toEqual(['Bearer revoked']);
  });

  it('uses the shared credentials again once the key is removed', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('books.whoami', 'read');
    await giveKey('books', 'mei@acme.test', MEI_KEY);
    const whoami = await save(workflow('Books', 'books.whoami', {}, false));
    expect((await runAs(mei, whoami)).steps[0]!.output).toEqual({ user: 'mei' });

    await admin.call('DELETE', '/api/connectors/' + (await connector('books')).id + '/user-keys/' + (await userId('mei@acme.test')));
    const after = await runAs(mei, whoami);
    expect(after.steps[0]!.output).toEqual({ user: 'nodstep-service' });
    expect(after.steps[0]!.trace).toMatchObject({ actedAs: 'shared' });
  });

  it('signs a download in with the requester\'s own key', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await giveKey('books', 'mei@acme.test', MEI_KEY);
    const [row] = await db.select().from(connectors).where(eq(connectors.name, 'books'));
    expect(await signInHeaders(row!, { userId: await userId('mei@acme.test'), name: 'Mei' })).toEqual({ Authorization: MEI_KEY });
    expect(await signInHeaders(row!, { userId: await userId('sam@acme.test'), name: 'Sam' })).toEqual({ Authorization: SHARED });
    await db.update(connectors).set({ userCredentials: 'required' }).where(eq(connectors.id, row!.id));
    await expect(signInHeaders({ ...row!, userCredentials: 'required' }, { userId: await userId('sam@acme.test'), name: 'Sam' })).rejects.toThrow(/Sam has no key of their own/);
  });
});

describe('acting as the approver', () => {
  /** Mei asks; a business manager approves; the next step creates the order in the ERP. */
  const validated = (actAs: boolean) => ({
    name: 'Validate',
    definition: {
      schemaVersion: 1,
      start: 'ok',
      nodes: [
        { id: 'ok', type: 'approval', name: 'Manager approval', approver: { role: 'business_manager' }, mode: 'approve', title: 'Validate it?' },
        { id: 'call', type: 'action', name: 'Validate the order', action: 'erp.create_order', params: { customer: '{{trigger.text}}' }, ...(actAs ? { actAs: { approverOf: 'ok' } } : {}) },
      ],
      edges: [{ from: 'ok', to: 'call', when: 'approved' }],
    },
  });

  async function askAndApprove(workflowId: string): Promise<{ item: InboxItemDto; job: JobDto }> {
    const started = (await mei.post('/api/jobs', { workflowId, text: 'Bright Stores' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    const [item] = (await manager.get('/api/inbox')).body as InboxItemDto[];
    expect((await manager.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' })).status).toBe(200);
    await engine.runUntilIdle();
    return { item: item!, job: (await mei.get('/api/jobs/' + started.id)).body as JobDto };
  }

  beforeEach(async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp.create_order', 'write');
    await giveKey('erp', 'mei@acme.test', MEI_KEY);
  });

  it('acts as the person who approved, with only their key, and tells them before they decide', async () => {
    await giveKey('erp', 'boss@acme.test', BOSS_KEY);
    const id = await save(validated(true));
    seen = [];
    const { item, job } = await askAndApprove(id);

    expect(item.actsAsYou).toEqual([{ step: 'Validate the order', system: 'erp' }]);
    const asked = testOutbox.find((m) => [m.to].flat().includes('boss@acme.test') && m.text.includes('Validate it?'));
    expect(asked?.text).toContain('If you approve, the step "Validate the order" will act in erp as you, with your own key.');

    expect(job.status).toBe('completed');
    expect(job.steps.at(-1)!.output).toMatchObject({ customer: 'Bright Stores', createdBy: 'bo' });
    expect(job.steps.at(-1)!.trace).toMatchObject({ actedAs: 'approver', actingFor: { name: 'Bo Boss', email: 'boss@acme.test', approverOf: 'Manager approval' } });
    expect(new Set(seen)).toEqual(new Set([BOSS_KEY]));
    expect((await auditLog()).find((e) => e.action === 'action.write_executed')!.detail).toMatchObject({
      actedAs: 'approver',
      approver: { name: 'Bo Boss', email: 'boss@acme.test' },
      approverOf: 'Manager approval',
    });
    // The requester is still the one who asked.
    expect((await auditLog()).find((e) => e.action === 'action.write_executed')!.actor).toBe('mei@acme.test');

    // Without "actAs" the same approval changes nothing: the step acts as the requester.
    const plain = await save(validated(false));
    expect((await askAndApprove(plain)).job.steps.at(-1)!.output).toMatchObject({ createdBy: 'mei' });
  });

  it('stops when the approver has no key, and never uses the shared credentials in their place', async () => {
    const id = await save(validated(true));
    seen = [];
    const { job } = await askAndApprove(id);
    expect(job.status).toBe('failed');
    expect(job.error).toBe(
      'This step acts as Bo Boss, who approved "Manager approval", but they have no key of their own for "erp". The shared account is not used in their place. A system admin can add one under People\'s own keys on the Connectors page; then try the job again.',
    );
    expect(seen).toEqual([]);
    expect(Object.keys(orders)).toEqual([]);
  });

  it('acts as the same approver when the job is tried again, and stops if they were disabled', async () => {
    const id = await save(validated(true));
    const { job } = await askAndApprove(id);
    expect(job.status).toBe('failed');

    await giveKey('erp', 'boss@acme.test', BOSS_KEY);
    const boss = await userId('boss@acme.test');
    await admin.call('PATCH', '/api/users/' + boss, { status: 'disabled' });
    expect((await mei.post('/api/jobs/' + job.id + '/retry', {})).status).toBe(200);
    await engine.runUntilIdle();
    const stopped = (await mei.get('/api/jobs/' + job.id)).body as JobDto;
    expect(stopped.status).toBe('failed');
    expect(stopped.error).toMatch(/^This step acts as Bo Boss, who approved "Manager approval", but their account is disabled now/);

    await admin.call('PATCH', '/api/users/' + boss, { status: 'active' });
    await mei.post('/api/jobs/' + job.id + '/retry', {});
    await engine.runUntilIdle();
    const done = (await mei.get('/api/jobs/' + job.id)).body as JobDto;
    expect(done.status).toBe('completed');
    expect(done.steps.at(-1)!.output).toMatchObject({ createdBy: 'bo' });
  });

  it('is refused when saved for an action that uses nobody\'s key', async () => {
    const file = validated(true);
    const tell = { id: 'call', type: 'action', name: 'Tell', action: 'notify_internal', params: { to: 'mei@acme.test', subject: 'Done', body: 'Done' }, actAs: { approverOf: 'ok' } };
    const saved = await admin.post('/api/workflows', { ...file, definition: { ...file.definition, nodes: [file.definition.nodes[0], tell] } });
    expect(saved.status).not.toBe(201);
    expect(JSON.stringify(saved.body)).toContain('uses nobody\'s key, so it cannot act as an approver');
  });
});
