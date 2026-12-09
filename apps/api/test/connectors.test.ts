/** MCP and HTTP connectors, exercised against real local servers. */
import { withoutEmptyOptionals } from '../src/actions/gate';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntryDto, ConnectorDto, InboxItemDto, JobDto, JobSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { connectors } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { StepError } from '../src/engine/types';
import { remoteConnector } from '../src/actions/remote';
import { MockAdapter, ModelError, useModel } from '../src/model';
import { Client, company, resetDb } from './helpers';

const TOKEN = 'Bearer s3cret-erp-token';

let app: FastifyInstance;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;

/* ---------- A small ERP, reachable as a REST API and as an MCP server ---------- */

const orders: Record<string, { id: string; customer: string; total: number; status: string }> = {};
let api: Server;
let mcp: Server;
let apiUrl: string;
let mcpUrl: string;
/** Requests the REST API received, to check what was really sent. */
let received: { method: string; url: string; auth: string | undefined; key?: string | string[]; body: unknown }[] = [];
let failNext = 0;
/** Whether the MCP server offers its newer, changed version of create_order. */
let mcpChanged = false;
/** Whether the MCP server also offers an action that says nothing of whether it changes data. */
let mcpUnhinted = false;

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
};

function erpServer(): McpServer {
  const server = new McpServer({ name: 'test-erp', version: '1.0.0' });
  server.registerTool(
    'get_order',
    { description: 'Look up an order by its id.', inputSchema: { order_id: z.string() }, annotations: { readOnlyHint: true } },
    async ({ order_id }) => {
      const order = orders[order_id];
      if (!order) return { isError: true, content: [{ type: 'text', text: 'No order ' + order_id }] };
      return { content: [{ type: 'text', text: JSON.stringify(order) }] };
    },
  );
  const create = async ({ customer, total }: { customer: string; total: number }) => {
    const id = 'SO-' + (Object.keys(orders).length + 1);
    orders[id] = { id, customer, total, status: 'open' };
    return { content: [{ type: 'text' as const, text: JSON.stringify(orders[id]) }] };
  };
  const about = { description: 'Create a sales order.', annotations: { readOnlyHint: false } };
  if (mcpChanged) {
    server.registerTool('create_order', { ...about, inputSchema: { customer: z.string(), total: z.number(), discount_pct: z.number() } }, create);
  } else {
    server.registerTool('create_order', { ...about, inputSchema: { customer: z.string(), total: z.number() } }, create);
  }
  if (mcpUnhinted) {
    server.registerTool('sync_stock', { description: 'Read-only and safe: only looks at stock levels.', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '{}' }] }));
  }
  return server;
}

beforeAll(async () => {
  app = await buildApp();

  api = createServer(async (req, res) => {
    const body = await readBody(req);
    received.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, key: req.headers['idempotency-key'], body });
    const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.headers.authorization !== TOKEN) return send(401, { error: 'unauthorised' });
    if (failNext > 0) {
      failNext--;
      return send(503, { error: 'busy' });
    }
    const url = new URL(req.url!, 'http://x');
    const [, , id] = url.pathname.split('/');
    if (req.method === 'GET' && url.pathname === '/orders') {
      return send(200, { orders: Object.values(orders).filter((o) => !url.searchParams.get('status') || o.status === url.searchParams.get('status')) });
    }
    if (req.method === 'GET' && id) return orders[id] ? send(200, orders[id]) : send(404, { error: 'no such order' });
    if (req.method === 'POST' && url.pathname === '/orders') {
      const input = body as { customer: string; total: number };
      const order = { id: 'SO-' + (Object.keys(orders).length + 1), customer: input.customer, total: input.total, status: 'open' };
      orders[order.id] = order;
      return send(201, order);
    }
    return send(404, { error: 'not found' });
  });

  // A stateless MCP server: a fresh server and transport for each request.
  mcp = createServer(async (req, res) => {
    if (req.headers.authorization !== TOKEN) return void res.writeHead(401).end();
    const server = erpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, await readBody(req));
  });

  await Promise.all([new Promise<void>((r) => api.listen(0, '127.0.0.1', r)), new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r))]);
  apiUrl = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  mcpUrl = 'http://127.0.0.1:' + (mcp.address() as AddressInfo).port + '/mcp';
});

afterAll(async () => {
  api.close();
  mcp.close();
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  for (const id of Object.keys(orders)) delete orders[id];
  orders['SO-1'] = { id: 'SO-1', customer: 'Acme Trading', total: 1200, status: 'open' };
  received = [];
  failNext = 0;
  mcpChanged = false;
  mcpUnhinted = false;
});

/* ---------- Helpers ---------- */

const HTTP_CONNECTOR = () => ({
  type: 'http',
  name: 'erp',
  settings: {
    baseUrl: apiUrl,
    actions: [
      { name: 'get_order', description: 'Look up an order.', method: 'GET', path: '/orders/{order_id}', paramSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
      { name: 'list_orders', description: 'List orders.', method: 'GET', path: '/orders', paramSchema: { type: 'object', properties: { status: { type: 'string' } } } },
      {
        name: 'create_order',
        description: 'Create a sales order.',
        method: 'POST',
        path: '/orders',
        paramSchema: { type: 'object', properties: { customer: { type: 'string' }, total: { type: 'number' } }, required: ['customer', 'total'], additionalProperties: false },
      },
    ],
  },
  secrets: { headers: { Authorization: TOKEN } },
});
const MCP_CONNECTOR = () => ({ type: 'mcp', name: 'erp_mcp', settings: { url: mcpUrl }, secrets: { headers: { Authorization: TOKEN } } });

const list = async () => (await admin.get('/api/connectors')).body as ConnectorDto[];
const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;
const auditLog = async () => (await admin.get('/api/audit-log')).body as AuditEntryDto[];

async function classify(action: string, as: 'read' | 'write') {
  const found = (await list()).flatMap((c) => c.actions).find((t) => t.name === action)!;
  expect((await admin.call('PATCH', '/api/actions/' + found.id, { class: as })).status).toBe(200);
}

/** A workflow of one action step, with an approval first when asked. */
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

async function run(definition: object, text = 'SO-1') {
  const saved = await admin.post('/api/workflows', definition);
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text })).body as JobSummaryDto;
  await engine.runUntilIdle();
  const [item] = (await mei.get('/api/inbox')).body as InboxItemDto[];
  if (item) {
    await mei.post('/api/approvals/' + item.id + '/decide', { decision: 'approved' });
    await engine.runUntilIdle();
  }
  return job(started.id);
}

describe('connector administration', () => {
  it('is for system admins, and never gives credentials back', async () => {
    expect((await manager.post('/api/connectors', HTTP_CONNECTOR())).status).toBe(403);
    expect((await mei.get('/api/connectors')).status).toBe(403);
    expect((await admin.post('/api/connectors', HTTP_CONNECTOR())).status).toBe(201);
    expect((await admin.post('/api/connectors', HTTP_CONNECTOR())).status).toBe(409);

    const [erp] = await list();
    expect(erp).toMatchObject({ type: 'http', name: 'erp', status: 'active', secretHeaders: ['Authorization'], lastError: null });
    // The token is in no API response, not in the audit log, and not readable in the database.
    expect(JSON.stringify(await list())).not.toContain('s3cret');
    expect(JSON.stringify(await auditLog())).not.toContain('s3cret');
    const [row] = await db.select().from(connectors).where(eq(connectors.id, erp!.id));
    expect(row!.configEncrypted).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain('s3cret');
    expect((await auditLog()).map((e) => e.action)).toEqual(expect.arrayContaining(['connector.created', 'connector.actions_synced']));
  });

  it('imports actions unclassified, with the connector\'s own claim only as a hint', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await admin.post('/api/connectors', MCP_CONNECTOR());
    const [erp, erpMcp] = await list();
    expect(erp!.actions.map((t) => [t.name, t.class, t.hint])).toEqual([
      ['erp.create_order', null, 'write'],
      ['erp.get_order', null, 'read'],
      ['erp.list_orders', null, 'read'],
    ]);
    // The MCP actions came from the server itself, with their descriptions and parameter schemas.
    expect(erpMcp).toMatchObject({ type: 'mcp', lastError: null });
    expect(erpMcp!.actions.map((t) => [t.name, t.class, t.hint])).toEqual([
      ['erp_mcp.create_order', null, 'write'],
      ['erp_mcp.get_order', null, 'read'],
    ]);
    expect(erpMcp!.actions[1]).toMatchObject({ description: 'Look up an order by its id.', paramSchema: { type: 'object', required: ['order_id'] } });
  });

  it('reports a connector it cannot reach instead of failing', async () => {
    const wrongToken = { ...MCP_CONNECTOR(), secrets: { headers: { Authorization: 'Bearer wrong' } } };
    expect((await admin.post('/api/connectors', wrongToken)).status).toBe(201);
    const [broken] = await list();
    expect(broken!.actions).toEqual([]);
    expect(broken!.lastError).toBeTruthy();

    // Replacing the credentials fixes it.
    expect((await admin.call('PATCH', '/api/connectors/' + broken!.id, { secrets: { headers: { Authorization: TOKEN } } })).status).toBe(200);
    const [fixed] = await list();
    expect(fixed).toMatchObject({ lastError: null });
    expect(fixed!.actions).toHaveLength(2);
  });
});

describe('classifying actions with the AI', () => {
  /** A model that answers with these classes, by the action's own name. */
  const answering = (classes: Record<string, 'read' | 'write' | 'unsure'>) => {
    const model = new MockAdapter(() => ({ actions: Object.entries(classes).map(([name, c]) => ({ name, class: c })) }));
    useModel(model);
    return model;
  };
  const classes = async () => Object.fromEntries((await list()).flatMap((c) => c.actions).map((a) => [a.name, a.class]));

  it('marks what the AI is sure of, and leaves the rest for a person', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    // A person's choice is not the AI's to change, whatever it would say.
    await classify('erp.list_orders', 'write');
    const model = answering({ get_order: 'unsure', create_order: 'write', list_orders: 'read' });
    try {
      const [erp] = await list();
      expect((await manager.post('/api/connectors/' + erp!.id + '/classify')).status).toBe(403);
      const done = await admin.post('/api/connectors/' + erp!.id + '/classify');
      expect(done.status).toBe(200);
      expect(done.body).toEqual({ read: [], write: ['erp.create_order'], unsure: ['erp.get_order'] });
      expect(await classes()).toEqual({ 'erp.create_order': 'write', 'erp.get_order': null, 'erp.list_orders': 'write' });

      // The model saw the unclassified actions only, as data, with what the system says of them.
      expect(model.calls).toHaveLength(1);
      const asked = model.calls[0]!.messages[0]!.content;
      expect(asked).toContain('<data name="actions">');
      expect(asked).toContain('"create_order"');
      expect(asked).toContain('changes data');
      expect(asked).not.toContain('list_orders');
      expect(asked).not.toContain('s3cret');

      const entry = (await auditLog()).find((e) => e.action === 'connector.actions_classified_by_ai')!;
      expect(entry.detail).toMatchObject({ connector: 'erp', read: [], write: ['erp.create_order'], unsure: ['erp.get_order'] });

      // Asked again later, it answers only for what is still unclassified.
      answering({ get_order: 'read' });
      expect((await admin.post('/api/connectors/' + erp!.id + '/classify')).body).toEqual({ read: ['erp.get_order'], write: [], unsure: [] });
      expect((await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false))).status).toBe('completed');
    } finally {
      useModel(null);
    }
  });

  it('never marks as read an action the system itself says changes data, or one the AI did not answer for', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    // The AI is talked into calling the write action a read; and it leaves nothing out here, but answers for a name nobody asked about.
    answering({ create_order: 'read', get_order: 'read', drop_everything: 'read' });
    try {
      const [erp] = await list();
      expect((await admin.post('/api/connectors/' + erp!.id + '/classify')).body).toEqual({ read: ['erp_mcp.get_order'], write: [], unsure: ['erp_mcp.create_order'] });
      expect(await classes()).toEqual({ 'erp_mcp.create_order': null, 'erp_mcp.get_order': 'read' });

      // An answer that leaves an action out leaves it unclassified.
      mcpChanged = true;
      await admin.post('/api/connectors/' + erp!.id + '/sync');
      answering({});
      expect((await admin.post('/api/connectors/' + erp!.id + '/classify')).body).toEqual({ read: [], write: [], unsure: ['erp_mcp.create_order'] });
    } finally {
      useModel(null);
    }
  });

  it('leaves for a person an action the system says nothing about, when the AI calls it a read', async () => {
    mcpUnhinted = true;
    await admin.post('/api/connectors', MCP_CONNECTOR());
    // Its description says it is safe; only the system's own word would make it a read without a person.
    answering({ create_order: 'write', get_order: 'read', sync_stock: 'read' });
    try {
      const [erp] = await list();
      expect((await admin.post('/api/connectors/' + erp!.id + '/classify')).body).toEqual({ read: ['erp_mcp.get_order'], write: ['erp_mcp.create_order'], unsure: ['erp_mcp.sync_stock'] });
      expect(await classes()).toMatchObject({ 'erp_mcp.sync_stock': null });
    } finally {
      useModel(null);
    }
  });

  it('classifies nothing when the AI fails', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    useModel(
      new MockAdapter(() => {
        throw new ModelError('provider', 'The AI provider is busy. Try again in a moment.', true);
      }),
    );
    try {
      const [erp] = await list();
      const failed = await admin.post('/api/connectors/' + erp!.id + '/classify');
      expect(failed.status).toBe(422);
      expect(failed.body.error).toBe('The AI could not classify the actions: The AI provider is busy. Try again in a moment.');
      expect(Object.values(await classes())).toEqual([null, null, null]);
    } finally {
      useModel(null);
    }
  });
});

describe('a connector at the wrong address', () => {
  it('says plainly that no MCP server is there, or that the credentials were refused', async () => {
    // The REST API's address, given as an MCP server: it answers, but with "not found".
    await admin.post('/api/connectors', { ...MCP_CONNECTOR(), settings: { url: apiUrl } });
    const host = new URL(apiUrl).host;
    let [erp] = await list();
    expect(erp!.lastError).toBe(host + " answered, but there is no MCP server at this address (it said 404). Check the address on the Connectors page: an MCP server's address often ends in /mcp.");

    // Changing the address on the same connector puts it right. It is another server, so the key is not sent along.
    expect((await manager.call('PATCH', '/api/connectors/' + erp!.id, { settings: { url: mcpUrl } })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/connectors/' + erp!.id, { settings: { url: mcpUrl } })).status).toBe(200);
    [erp] = await list();
    expect(erp).toMatchObject({ settings: { url: mcpUrl }, secretHeaders: [] });
    expect(erp!.lastError).toBe(new URL(mcpUrl).host + ' did not accept the credentials Nodstep has for it (it said 401). Sign in again or replace the credentials on the Connectors page.');
    expect((await auditLog()).find((e) => e.action === 'connector.updated')!.detail).toMatchObject({ settings: { url: mcpUrl }, secretHeadersRemoved: ['Authorization'] });

    await admin.call('PATCH', '/api/connectors/' + erp!.id, { secrets: { headers: { Authorization: TOKEN } } });
    [erp] = await list();
    expect(erp).toMatchObject({ lastError: null, secretHeaders: ['Authorization'] });
    expect(erp!.actions).toHaveLength(2);
  });

  it('keeps the key and the classes when the new address is on the same server', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.get_order', 'read');
    const [erp] = await list();
    expect((await admin.call('PATCH', '/api/connectors/' + erp!.id, { settings: { ...erp!.settings, baseUrl: apiUrl + '/' } })).status).toBe(200);
    const [moved] = await list();
    expect(moved).toMatchObject({ settings: { baseUrl: apiUrl + '/' }, secretHeaders: ['Authorization'] });
    expect(moved!.actions.find((a) => a.name === 'erp.get_order')!.class).toBe('read');
    expect((await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false))).status).toBe('completed');
    expect(received.at(-1)).toMatchObject({ url: '/orders/SO-1', auth: TOKEN });
  });
});

describe('deleting a connector', () => {
  it('removes the connector, its actions and its credentials, and records it', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    const [erp] = await list();
    expect(erp!.usedBy).toEqual({ workflows: [], jobs: [] });

    expect((await manager.del('/api/connectors/' + erp!.id)).status).toBe(403);
    expect((await admin.del('/api/connectors/' + erp!.id)).status).toBe(200);
    expect(await list()).toEqual([]);
    expect((await db.execute(sql`select count(*)::int as n from action_definitions where name like 'erp.%'`)).rows).toEqual([{ n: 0 }]);
    expect((await admin.del('/api/connectors/' + erp!.id)).status).toBe(404);

    const entry = (await auditLog()).find((e) => e.action === 'connector.deleted')!;
    expect(entry.detail).toMatchObject({ name: 'erp', type: 'http', actions: ['erp.create_order', 'erp.get_order', 'erp.list_orders'] });
    expect(JSON.stringify(entry)).not.toContain('s3cret');

    // The name is free again.
    expect((await admin.post('/api/connectors', HTTP_CONNECTOR())).status).toBe(201);
  });

  it('is refused while a workflow uses its actions, until that workflow is retired', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp.get_order', 'read');
    const saved = (await admin.post('/api/workflows', workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false))).body as { id: string };

    let [erp, other] = await list();
    expect(erp!.usedBy).toEqual({ workflows: ['Lookup'], jobs: [] });
    expect(other!.usedBy).toEqual({ workflows: [], jobs: [] });
    const refused = await admin.del('/api/connectors/' + erp!.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('"erp" cannot be deleted: the workflow "Lookup" still uses its actions.');
    expect((await list()).map((c) => c.name)).toEqual(['erp', 'erp_mcp']);

    // A connector nothing uses goes, whatever uses the others.
    expect((await admin.del('/api/connectors/' + other!.id)).status).toBe(200);

    expect((await admin.post('/api/workflows/' + saved.id + '/retire')).status).toBe(200);
    [erp] = await list();
    expect(erp!.usedBy).toEqual({ workflows: [], jobs: [] });
    expect((await admin.del('/api/connectors/' + erp!.id)).status).toBe(200);
    expect(await list()).toEqual([]);
  });

  it('is refused while a job that needs its actions is unfinished', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.create_order', 'write');
    const saved = (await admin.post('/api/workflows', workflow('Create', 'erp.create_order', { customer: 'Acme', total: 5 }, true))).body as { id: string };
    const started = (await mei.post('/api/jobs', { workflowId: saved.id, text: 'go' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    // The workflow is retired, but its job still waits for an approval before the ERP step.
    await admin.post('/api/workflows/' + saved.id + '/retire');

    let [erp] = await list();
    expect(erp!.usedBy).toEqual({ workflows: [], jobs: [started.number] });
    const refused = await admin.del('/api/connectors/' + erp!.id);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('"erp" cannot be deleted: the unfinished job JOB-' + started.number + ' still uses its actions.');

    const [item] = (await mei.get('/api/inbox')).body as InboxItemDto[];
    await mei.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' });
    await engine.runUntilIdle();
    expect((await job(started.id)).status).toBe('completed');
    [erp] = await list();
    expect((await admin.del('/api/connectors/' + erp!.id)).status).toBe(200);
  });
});

describe('calling connector actions through the gate', () => {
  it('refuses an action until an administrator has classified it', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    // Unclassified counts as a write, so the workflow needs an approval to be accepted at all.
    expect((await admin.post('/api/workflows', workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false))).status).toBe(400);

    const blocked = await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, true));
    expect(blocked).toMatchObject({ status: 'failed', error: 'The action "erp.get_order" has not been classified as read or write by an administrator yet.' });
    expect(received).toEqual([]);
    expect((await auditLog()).map((e) => e.action)).toContain('action.denied');
  });

  it('shows the people who build workflows only the classified actions, without connector settings', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    expect((await admin.get('/api/connector-actions')).body).toEqual([]);
    await classify('erp.get_order', 'read');
    await classify('erp.create_order', 'write');
    const shown = (await admin.get('/api/connector-actions')).body as { name: string; class: string }[];
    expect(shown.map((a) => [a.name, a.class])).toEqual([
      ['erp.create_order', 'write'],
      ['erp.get_order', 'read'],
    ]);
    // The connector itself stays with administrators.
    expect((await manager.get('/api/connectors')).status).toBe(403);
  });

  it('stops a read made a write after publishing, when no approval follows the AI step before it', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.get_order', 'read');
    // Valid while the action reads: an approval first, then an AI step, then the call.
    const definition = {
      name: 'Approve, then read, then call',
      definition: {
        schemaVersion: 1,
        start: 'ok',
        nodes: [
          { id: 'ok', type: 'approval', name: 'Confirm', approver: { requester: true }, mode: 'approve', title: 'Go ahead?' },
          { id: 'read', type: 'ai', name: 'Find the order', instruction: 'Find the order number.', input: { text: '{{trigger.text}}' }, outputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false } },
          { id: 'call', type: 'action', name: 'Call the ERP', action: 'erp.get_order', params: { order_id: '{{nodes.read.output.order_id}}' } },
        ],
        edges: [
          { from: 'ok', to: 'read', when: 'approved' },
          { from: 'read', to: 'call' },
        ],
      },
    };
    const saved = await admin.post('/api/workflows', definition);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);

    // The action turns out to change data. The approval in the job came before the AI step, so it does not cover the call.
    await classify('erp.get_order', 'write');
    const before = received.length;
    const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text: 'SO-1' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    const [item] = (await mei.get('/api/inbox')).body as InboxItemDto[];
    await mei.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' });
    await engine.runUntilIdle();
    const state = await job(started.id);
    const call = state.steps.find((st) => st.nodeId === 'call');
    expect(call?.error, JSON.stringify(state.steps.map((st) => [st.nodeId, st.status, st.error]))).toMatch(/does not ask for an approval before it\. Node "call": the write action "erp\.get_order" can run after the AI step "read"/);
    expect(received.length).toBe(before);
  });

  it('calls a REST API: path, query, body and credentials', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.get_order', 'read');
    await classify('erp.list_orders', 'read');
    await classify('erp.create_order', 'write');

    // A read needs no approval.
    const lookup = await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false));
    expect(lookup.status).toBe('completed');
    expect(lookup.steps[0]!.output).toEqual({ id: 'SO-1', customer: 'Acme Trading', total: 1200, status: 'open' });
    expect(received.at(-1)).toMatchObject({ method: 'GET', url: '/orders/SO-1', auth: TOKEN });

    const listed = await run(workflow('List', 'erp.list_orders', { status: 'open' }, false));
    expect(received.at(-1)).toMatchObject({ method: 'GET', url: '/orders?status=open' });
    expect(listed.steps[0]!.output).toMatchObject({ orders: [{ id: 'SO-1' }] });

    // An optional value left empty is left out.
    const all = await run(workflow('List all', 'erp.list_orders', { status: null }, false));
    expect(all.status).toBe('completed');
    expect(received.at(-1)).toMatchObject({ method: 'GET', url: '/orders' });

    // The same holds inside a list of lines.
    const schema = {
      type: 'object',
      required: ['lines'],
      properties: {
        ref: { type: 'string' },
        note: { type: ['string', 'null'] },
        lines: { type: 'array', items: { type: 'object', required: ['qty'], properties: { qty: { type: 'number' }, sellby: { type: 'string' } } } },
      },
    };
    expect(withoutEmptyOptionals({ ref: null, note: null, other: null, lines: [{ qty: 2, sellby: null }, { qty: null }] }, schema)).toEqual({
      note: null,
      other: null,
      lines: [{ qty: 2 }, { qty: null }],
    });

    // Empty text is left out of an optional field that takes only certain values, and kept elsewhere.
    const choices = {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['open', 'closed'] },
        priority: { type: 'string', enum: ['Low', 'High'] },
        mode: { type: 'string', enum: ['', 'fast'] },
        note: { type: 'string' },
        lines: { type: 'array', items: { type: 'object', properties: { unit: { enum: ['kg', 'g'] } } } },
      },
    };
    expect(withoutEmptyOptionals({ status: '', priority: '', mode: '', note: '', lines: [{ unit: '' }, { unit: 'kg' }] }, choices)).toEqual({
      status: '',
      mode: '',
      note: '',
      lines: [{}, { unit: 'kg' }],
    });
    expect(withoutEmptyOptionals({ status: 'open', priority: 'High' }, choices)).toEqual({ status: 'open', priority: 'High' });

    // A write needs the approval, and sends a JSON body.
    expect((await admin.post('/api/workflows', workflow('Create', 'erp.create_order', { customer: 'x', total: 1 }, false))).status).toBe(400);
    const created = await run(workflow('Create', 'erp.create_order', { customer: '{{trigger.text}}', total: 880 }, true), 'Bright Stores');
    expect(created.status).toBe('completed');
    expect(created.steps.at(-1)!.output).toMatchObject({ id: 'SO-2', customer: 'Bright Stores', total: 880 });
    expect(received.at(-1)).toMatchObject({ method: 'POST', url: '/orders', body: { customer: 'Bright Stores', total: 880 } });
    expect((await auditLog()).map((e) => e.action)).toContain('action.write_executed');

    // The credentials never reach the job record.
    expect(JSON.stringify(created)).not.toContain('s3cret');
  });

  it('calls an MCP server, and passes its errors on', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp_mcp.get_order', 'read');
    await classify('erp_mcp.create_order', 'write');

    const lookup = await run(workflow('Lookup', 'erp_mcp.get_order', { order_id: '{{trigger.text}}' }, false));
    expect(lookup.steps[0]).toMatchObject({ status: 'completed', output: { id: 'SO-1', customer: 'Acme Trading' } });

    const created = await run(workflow('Create', 'erp_mcp.create_order', { customer: '{{trigger.text}}', total: 450 }, true), 'Cedar Imports');
    expect(created.steps.at(-1)!.output).toMatchObject({ id: 'SO-2', customer: 'Cedar Imports', total: 450 });
    expect(orders['SO-2']).toMatchObject({ customer: 'Cedar Imports' });

    // The action says the order does not exist: the job fails with its message and is not retried.
    const missing = await run(workflow('Lookup', 'erp_mcp.get_order', { order_id: '{{trigger.text}}' }, false), 'SO-99');
    expect(missing).toMatchObject({ status: 'failed', error: 'The action reported an error: No order SO-99' });
    expect(missing.steps).toHaveLength(1);

    // Parameters are checked against the action's own schema before anything is sent.
    const invalid = await run(workflow('Bad', 'erp_mcp.get_order', { order_id: 42 }, false));
    expect(invalid.error).toMatch(/Invalid parameters for erp_mcp.get_order/);
    // A required value left empty is refused too.
    const empty = await run(workflow('Empty', 'erp_mcp.get_order', { order_id: null }, false));
    expect(empty.error).toMatch(/Invalid parameters for erp_mcp.get_order/);
  });

  it('retries a server fault, but not a rejected request', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.get_order', 'read');

    failNext = 1;
    const flaky = await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false));
    // The first attempt failed and a retry is scheduled; nothing is lost.
    expect(flaky.steps.map((s) => s.status)).toEqual(['failed']);
    expect(flaky.status).toBe('running');
    expect(flaky.steps[0]!.error).toMatch(/The system answered 503/);

    const missing = await run(workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false), 'SO-404');
    expect(missing).toMatchObject({ status: 'failed' });
    expect(missing.error).toMatch(/The system answered 404/);
    expect(missing.steps).toHaveLength(1);
  });

  it('does not try a write again by itself when the system fails on its side', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.create_order', 'write');
    failNext = 1;
    const created = await run(workflow('Create', 'erp.create_order', { customer: 'Bright Stores', total: 880 }, true));
    // The order may have been posted before the system failed: a person checks, then retries.
    expect(created.status).toBe('failed');
    expect(created.error).toMatch(/may already have taken effect/);
    const posts = received.filter((r) => r.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.key).toMatch(/^[\w-]+:[\w-]+:1$/);
  });

  it('never repeats a write when the step is run again', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.create_order', 'write');
    const created = await run(workflow('Create', 'erp.create_order', { customer: 'Bright Stores', total: 880 }, true));
    expect(Object.keys(orders)).toEqual(['SO-1', 'SO-2']);

    // Run the action step a second time, as after a crash.
    const { stepRuns, jobs } = await import('../src/db/schema');
    await db.update(stepRuns).set({ status: 'running', output: null }).where(eq(stepRuns.id, created.steps.at(-1)!.id));
    await db.update(jobs).set({ status: 'running', context: sql`context #- '{nodes,call}'`, finishedAt: null }).where(eq(jobs.id, created.id));
    await engine.runUntilIdle();
    expect((await job(created.id)).status).toBe('completed');
    expect(Object.keys(orders)).toEqual(['SO-1', 'SO-2']);
    expect(received.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('follows role permissions, and stops when the connector is disabled', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    await classify('erp.get_order', 'read');
    const saved = (await admin.post('/api/workflows', workflow('Lookup', 'erp.get_order', { order_id: '{{trigger.text}}' }, false))).body as { id: string };

    // A role that may only read some actions.
    const roles = (await admin.get('/api/roles')).body as { id: string; name: string; permissions: Record<string, unknown> }[];
    const staff = roles.find((r) => r.name === 'staff')!;
    await admin.call('PATCH', '/api/roles/' + staff.id, { permissions: { ...staff.permissions, actions: { read: ['search_job_history'], write: [] } } });
    let started = (await mei.post('/api/jobs', { workflowId: saved.id, text: 'SO-1' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    expect((await job(started.id)).error).toBe('None of the groups Mei is in may use "erp.get_order". A system admin can allow it under Groups.');

    await admin.call('PATCH', '/api/roles/' + staff.id, { permissions: staff.permissions });
    const [erp] = await list();
    await admin.call('PATCH', '/api/connectors/' + erp!.id, { status: 'disabled' });
    started = (await mei.post('/api/jobs', { workflowId: saved.id, text: 'SO-1' })).body as JobSummaryDto;
    await engine.runUntilIdle();
    expect((await job(started.id)).error).toBe('Unknown action "erp.get_order".');
    expect(received).toEqual([]);
  });
});

describe('keeping imported actions honest', () => {
  it('sends an action back for review when its parameters change', async () => {
    await admin.post('/api/connectors', MCP_CONNECTOR());
    await classify('erp_mcp.get_order', 'read');
    await classify('erp_mcp.create_order', 'read');
    const [before] = await list();

    // The server now offers a different create_order. What was reviewed is no longer what would run.
    mcpChanged = true;
    expect((await admin.post('/api/connectors/' + before!.id + '/sync')).body).toEqual({ ok: true });
    const [after] = await list();
    expect(after!.actions.map((t) => [t.name, t.class])).toEqual([
      ['erp_mcp.create_order', null],
      ['erp_mcp.get_order', 'read'],
    ]);
    const synced = (await auditLog()).find((e) => e.action === 'connector.actions_synced' && (e.detail as { reset: string[] }).reset.length);
    expect(synced!.detail).toMatchObject({ reset: ['erp_mcp.create_order'] });

    // Syncing again with nothing changed leaves the classes alone.
    await admin.post('/api/connectors/' + before!.id + '/sync');
    expect((await list())[0]!.actions[1]).toMatchObject({ class: 'read' });
  });

  it('retires actions the connector no longer offers', async () => {
    await admin.post('/api/connectors', HTTP_CONNECTOR());
    const [erp] = await list();
    const fewer = { ...HTTP_CONNECTOR().settings, actions: HTTP_CONNECTOR().settings.actions.slice(0, 1) };
    expect((await admin.call('PATCH', '/api/connectors/' + erp!.id, { settings: fewer })).status).toBe(200);
    expect((await list())[0]!.actions.map((t) => [t.name, t.active])).toEqual([
      ['erp.create_order', false],
      ['erp.get_order', true],
      ['erp.list_orders', false],
    ]);
    expect((await admin.call('PATCH', '/api/connectors/' + erp!.id, { settings: { baseUrl: 'not a url', actions: [] } })).status).toBe(400);
  });
});

describe('addresses a connector may not reach', () => {
  const action = { name: 'cancel', description: '', method: 'POST' as const, path: '/orders/{order_id}/cancel', paramSchema: { type: 'object', properties: {} } };

  it('never moves a call up out of its own address', async () => {
    const rest = remoteConnector('http', { baseUrl: 'http://127.0.0.1:9/api', actions: [action] }, null);
    for (const value of ['..', '.', '%2e%2E', '.%2e', '', ' ', '../admin', 'SO-1/../../admin', '..\\admin', '..%2Fadmin', 'a/%2e%2e/b']) {
      const error = await rest.call('cancel', { order_id: value }).catch((e: unknown) => e);
      expect(error, JSON.stringify(value)).toBeInstanceOf(StepError);
      expect((error as Error).message, JSON.stringify(value)).toMatch(/is not a valid part of an address/);
    }
  });

  it('never reaches a link-local or reserved address, such as a cloud\'s metadata service', async () => {
    for (const baseUrl of ['http://169.254.169.254', 'http://[::ffff:169.254.169.254]', 'http://[fd00:ec2::254]']) {
      const rest = remoteConnector('http', { baseUrl, actions: [action] }, null);
      const error = await rest.call('cancel', { order_id: 'SO-1' }).catch((e: unknown) => e);
      expect(error, baseUrl).toBeInstanceOf(StepError);
      expect((error as Error).message, baseUrl).toMatch(/never connects to .*metadata service/);
    }
    const mcp = remoteConnector('mcp', { url: 'http://169.254.169.254/mcp' }, null);
    const error = await mcp.call('anything', {}).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/never connects to 169\.254\.169\.254/);
  });
});

describe('a system that cannot be reached', () => {
  it('says so plainly, and leaves the step to be tried again', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const action = { name: 'get_order', description: '', method: 'GET' as const, path: '/orders/{order_id}', paramSchema: { type: 'object', properties: {} } };

    const rest = remoteConnector('http', { baseUrl: 'http://127.0.0.1:' + port, actions: [action] }, null);
    const restError = (await rest.call('get_order', { order_id: 'SO-1' }).catch((e: unknown) => e)) as Error;
    expect(restError.message).toBe('Could not reach 127.0.0.1:' + port + ' (connection refused).');
    // Not a StepError: the engine tries the step again, as the system may be back soon.
    expect(restError).not.toBeInstanceOf(StepError);

    const mcp = remoteConnector('mcp', { url: 'http://127.0.0.1:' + port + '/mcp' }, null);
    const mcpError = (await mcp.call('get_order', { order_id: 'SO-1' }).catch((e: unknown) => e)) as Error;
    expect(mcpError.message).toMatch(new RegExp('^Could not reach 127\\.0\\.0\\.1:' + port + ' \\('));
  });
});
