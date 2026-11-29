/**
 * Files a job gets from other systems:
 * kept from MCP and REST answers, checked, attached to emails by id, shown on
 * the job and approval pages, and kept inside the company unless a system
 * admin allows a system's files out.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import writeXlsxFile from 'write-excel-file/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntryDto, ConnectorDto, InboxItemDto, JobDto, JobFileHandle, JobSummaryDto, SettingsDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { pool } from '../src/db/client';
import { Engine } from '../src/engine/engine';
import { testOutbox } from '../src/mailer';
import { MockAdapter } from '../src/model';
import { checkFile } from '../src/services/job-files';
import { Client, company, resetDb } from './helpers';

const TOKEN = 'Bearer s3cret-erp-token';
/** A tiny but real PDF header and body: enough for the check, which reads the signature. */
const pdf = (size = 400) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(size, 0x20), Buffer.from('\n%%EOF\n')]);

let app: FastifyInstance;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;
let mcp: Server;
let api: Server;
let mcpUrl: string;
let apiUrl: string;
/** What the MCP action returns next: a file block, an image, or a PDF too large. */
let labelSize = 400;
/** How many times the ERP really created a reception. */
let created = 0;

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
};

function erpServer(): McpServer {
  const server = new McpServer({ name: 'test-erp', version: '1.0.0' });
  server.registerTool(
    'labels_pdf',
    { description: 'Make the QC labels of a reception as a PDF.', inputSchema: { reception: z.string() }, annotations: { readOnlyHint: true } },
    async ({ reception }) => ({
      content: [
        { type: 'text', text: JSON.stringify({ reception, labels: 3 }) },
        { type: 'resource', resource: { uri: 'erp://receptions/' + reception + '/labels-' + reception + '.pdf', mimeType: 'application/pdf', blob: pdf(labelSize).toString('base64') } },
      ],
    }),
  );
  server.registerTool(
    'create_reception',
    { description: 'Create a reception; returns its labels.', inputSchema: { supplier: z.string() }, annotations: { readOnlyHint: false } },
    async () => {
      created++;
      return {
        content: [
          { type: 'text', text: JSON.stringify({ reception: 'RC-' + created }) },
          { type: 'resource', resource: { uri: 'erp://x/labels.pdf', mimeType: 'application/pdf', blob: Buffer.from('<html>not a pdf</html>').toString('base64') } },
        ],
      };
    },
  );
  server.registerTool(
    'stock_csv',
    { description: 'Stock as CSV.', inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ({ content: [{ type: 'resource', resource: { uri: 'erp://x/stock.csv', mimeType: 'text/csv', blob: Buffer.from('sku,qty\nSECRET-SKU-1,5\n').toString('base64') } }] }),
  );
  server.registerTool(
    'disguised',
    { description: 'Returns a web page that says it is a PDF.', inputSchema: {}, annotations: { readOnlyHint: true } },
    async () => ({
      content: [{ type: 'resource', resource: { uri: 'erp://x/report.pdf', mimeType: 'application/pdf', blob: Buffer.from('<html><script>alert(1)</script></html>').toString('base64') } }],
    }),
  );
  return server;
}

beforeAll(async () => {
  app = await buildApp();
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
  // A REST API whose invoice action answers with the PDF itself.
  api = createServer((req, res) => {
    if (req.url === '/xml') return void res.writeHead(200, { 'content-type': 'application/xml' }).end('<order><id>7</id></order>');
    if (req.url === '/jsonapi') return void res.writeHead(200, { 'content-type': 'application/vnd.api+json' }).end('{"data":{"id":"7"}}');
    if (req.url === '/empty') return void res.writeHead(201, { 'content-type': 'application/octet-stream' }).end();
    if (req.url?.startsWith('/invoices/')) {
      const body = pdf(800);
      return void res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="INV-7.pdf"', 'content-length': body.length }).end(body);
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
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
  ({ admin, manager, mei } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  labelSize = 400;
  created = 0;
});

/* ---------- Helpers ---------- */

const list = async () => (await admin.get('/api/connectors')).body as ConnectorDto[];

async function addErp(): Promise<ConnectorDto> {
  expect((await admin.post('/api/connectors', { type: 'mcp', name: 'erp', settings: { url: mcpUrl }, secrets: { headers: { Authorization: TOKEN } } })).status).toBe(201);
  for (const action of (await list()).flatMap((c) => c.actions)) {
    expect((await admin.call('PATCH', '/api/actions/' + action.id, { class: 'read' })).status).toBe(200);
  }
  return (await list()).find((c) => c.name === 'erp')!;
}

const labelStep = { id: 'labels', type: 'action', name: 'Make the labels', action: 'erp.labels_pdf', params: { reception: '{{trigger.text}}' } };
const emailStep = (action: 'notify_internal' | 'send_email', to: string, file = '{{nodes.labels.output.files.0.id}}') => ({
  id: 'mail',
  type: 'action',
  name: 'Email the labels',
  action,
  params: { to, subject: 'QC labels', body: 'The labels are attached.', attachments: [{ type: 'file', file }] },
});

/** Labels, then an email; an approval before it when the email is a write. */
function labelsWorkflow(email: object, approval = false) {
  return {
    name: 'Labels ' + Math.random().toString(36).slice(2, 7),
    definition: {
      schemaVersion: 1,
      start: 'labels',
      nodes: [labelStep, ...(approval ? [{ id: 'ok', type: 'approval', name: 'Check the labels', approver: { requester: true }, mode: 'approve', title: 'Send the labels?' }] : []), email],
      edges: approval
        ? [
            { from: 'labels', to: 'ok' },
            { from: 'ok', to: 'mail', when: 'approved' },
          ]
        : [{ from: 'labels', to: 'mail' }],
    },
  };
}

async function start(definition: object, text = 'RC2611-0042'): Promise<string> {
  const saved = await manager.post('/api/workflows', definition);
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text })).body as JobSummaryDto;
  await engine.runUntilIdle();
  return started.id;
}

const job = async (id: string) => (await mei.get('/api/jobs/' + id)).body as JobDto;

async function approve(): Promise<InboxItemDto> {
  const item = ((await mei.get('/api/inbox')).body as InboxItemDto[]).find((i) => i.kind === 'approval');
  await mei.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' });
  await engine.runUntilIdle();
  return item!;
}

/* ---------- Tests ---------- */

describe('checking a file before it is kept', () => {
  it('keeps documents, pictures and text, named for what they really are', async () => {
    expect(checkFile({ filename: 'labels.pdf', contentType: 'application/pdf', content: pdf() })).toEqual({ filename: 'labels.pdf', contentType: 'application/pdf' });
    // The system gave no type: the contents decide.
    expect(checkFile({ filename: 'labels', contentType: 'application/octet-stream', content: pdf() })).toEqual({ filename: 'labels.pdf', contentType: 'application/pdf' });
    // A PDF named as a web page is renamed, so a mail program opens it as a PDF.
    expect(checkFile({ filename: 'labels.html', contentType: '', content: pdf() }).filename).toBe('labels.html.pdf');
    expect(checkFile({ filename: 'photo.jpg', contentType: 'image/jpg', content: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]) }).contentType).toBe('image/jpeg');
    expect(checkFile({ filename: 'rows.csv', contentType: 'text/csv; charset=utf-8', content: Buffer.from('a,b\n1,2\n') })).toEqual({ filename: 'rows.csv', contentType: 'text/csv' });
    const xlsx = await writeXlsxFile([[{ value: 'a' }]]).toBuffer();
    expect(checkFile({ filename: 'stock.xlsx', contentType: '', content: xlsx }).contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // Folders and odd characters leave the name.
    expect(checkFile({ filename: '../../etc/a:b.pdf', contentType: 'application/pdf', content: pdf() }).filename).toBe('a-b.pdf');
  });

  it('refuses what is not a document, picture or text, and contents that are not what the system said', async () => {
    const refused = (file: Parameters<typeof checkFile>[0]) => () => checkFile(file);
    expect(refused({ filename: 'report.pdf', contentType: 'application/pdf', content: Buffer.from('<html></html>') })).toThrow(/not kept/);
    expect(refused({ filename: 'page.html', contentType: 'text/html', content: Buffer.from('<html></html>') })).toThrow(/text\/html are not kept/);
    expect(refused({ filename: 'tool.exe', contentType: 'application/octet-stream', content: Buffer.from([0x4d, 0x5a, 0x90, 0, 3, 0, 0, 0, 0xff, 0xfe]) })).toThrow(/not a document/);
    expect(refused({ filename: 'old.doc', contentType: 'application/msword', content: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0]) })).toThrow(/macros/);
    // An xlsx is a zip; any other zip is an archive.
    const zip = await writeXlsxFile([[{ value: 'a' }]]).toBuffer();
    expect(refused({ filename: 'bundle.zip', contentType: 'application/zip', content: zip })).toThrow(/archive/);
    expect(refused({ filename: 'png.png', contentType: 'image/png', content: pdf() })).toThrow(/image\/png, but its contents are application\/pdf/);
  });
});

describe('files a connector action returns', () => {
  it('are kept with the job, given to later steps by id, and attached to an email', async () => {
    await addErp();
    const id = await start(labelsWorkflow(emailStep('notify_internal', '{{requester.email}}')));
    const done = await job(id);
    expect(done.status, done.error ?? '').toBe('completed');

    // The step's output has the system's answer and a handle, never the contents.
    const output = done.steps[0]!.output as { reception: string; files: JobFileHandle[] };
    expect(output).toMatchObject({ reception: 'RC2611-0042', labels: 3, files: [{ filename: 'labels-RC2611-0042.pdf', contentType: 'application/pdf' }] });
    expect(JSON.stringify(done.steps)).not.toContain(pdf(labelSize).toString('base64').slice(0, 40));

    // The email carried the PDF itself.
    const mail = testOutbox.find((m) => m.subject.includes('QC labels'))!;
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments![0]).toMatchObject({ filename: 'labels-RC2611-0042.pdf', contentType: 'application/pdf' });
    expect(Buffer.from(mail.attachments![0]!.content as Buffer).equals(pdf(labelSize))).toBe(true);

    // The job page lists it with where it came from, and it can be downloaded as a file.
    const file = done.files.find((f) => f.from === 'system')!;
    expect(file).toMatchObject({ filename: 'labels-RC2611-0042.pdf', origin: 'erp.labels_pdf', mayLeave: false });
    const download = await mei.download('/api/jobs/' + id + '/files/' + file.id);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/^attachment/);
    expect(Buffer.from(download.body).equals(pdf(labelSize))).toBe(true);

    // Recorded, with a fingerprint of the contents.
    const kept = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'job_file.kept')!;
    expect(JSON.stringify(kept.detail)).toMatch(/"sha256":"[0-9a-f]{64}"/);
  });

  it('attach all the files a step got, and keep the handles when only some fields are selected', async () => {
    await addErp();
    const def = labelsWorkflow(emailStep('notify_internal', '{{requester.email}}', '{{nodes.labels.output.files}}'));
    (def.definition.nodes[0] as { outputFields?: string[] }).outputFields = ['labels'];
    const done = await job(await start(def));
    expect(done.status, done.error ?? '').toBe('completed');
    expect(done.steps[0]!.output).toMatchObject({ labels: 3, files: [{ filename: 'labels-RC2611-0042.pdf' }] });
    expect(done.steps[0]!.output).not.toHaveProperty('reception');
    expect(testOutbox.find((m) => m.subject.includes('QC labels'))!.attachments).toHaveLength(1);
  });

  it('are kept from a REST answer that is a file', async () => {
    const created = await admin.post('/api/connectors', {
      type: 'http',
      name: 'billing',
      settings: { baseUrl: apiUrl, actions: [{ name: 'invoice_pdf', method: 'GET', path: '/invoices/{number}', paramSchema: { type: 'object', properties: { number: { type: 'string' } }, required: ['number'] } }] },
    });
    expect(created.status).toBe(201);
    const action = (await list()).flatMap((c) => c.actions)[0]!;
    await admin.call('PATCH', '/api/actions/' + action.id, { class: 'read' });
    const id = await start({
      name: 'Invoice',
      definition: { schemaVersion: 1, start: 'get', nodes: [{ id: 'get', type: 'action', name: 'Get the invoice', action: 'billing.invoice_pdf', params: { number: '{{trigger.text}}' } }], edges: [] },
    }, 'INV-7');
    const done = await job(id);
    expect(done.status, done.error ?? '').toBe('completed');
    expect(done.steps[0]!.output).toEqual({ files: [expect.objectContaining({ filename: 'INV-7.pdf', contentType: 'application/pdf', size: pdf(800).length })] });
  });

  it('stop the step when a file is not what it claims, or is larger than the setting allows', async () => {
    await addErp();
    const disguised = await job(
      await start({
        name: 'Disguised',
        definition: { schemaVersion: 1, start: 'x', nodes: [{ id: 'x', type: 'action', name: 'Get the report', action: 'erp.disguised', params: {} }], edges: [] },
      }),
    );
    expect(disguised.status).toBe('failed');
    expect(disguised.error).toMatch(/report.pdf" was not kept/);

    // A system admin sets the limit on the Settings page.
    expect(((await admin.get('/api/settings')).body as SettingsDto).files).toMatchObject({ maxFileMb: 25, maxJobMb: 100, source: 'environment' });
    expect((await admin.call('PUT', '/api/settings/files', { maxFileMb: 30, maxJobMb: 10 })).status).toBe(400);
    expect((await mei.call('PUT', '/api/settings/files', { maxFileMb: 1, maxJobMb: 10 })).status).toBe(403);
    expect((await admin.call('PUT', '/api/settings/files', { maxFileMb: 1, maxJobMb: 10 })).status).toBe(200);
    labelSize = 1_100_000;
    const large = await job(await start(labelsWorkflow(emailStep('notify_internal', '{{requester.email}}'))));
    expect(large.status).toBe('failed');
    expect(large.error).toMatch(/larger than the 1 MB a job may keep/);
  });
});

describe('where a file may go', () => {
  it('stays inside the company until a system admin allows that system\'s files out', async () => {
    const erp = await addErp();
    const id = await start(labelsWorkflow(emailStep('send_email', 'buyer@customer.example'), true));

    // The approver sees the file, where it came from, and that it may not leave.
    const item = await approve();
    expect(item.files).toEqual([expect.objectContaining({ from: 'system', filename: 'labels-RC2611-0042.pdf', origin: 'erp.labels_pdf', mayLeave: false })]);

    const blocked = await job(id);
    expect(blocked.status).toBe('failed');
    expect(blocked.error).toMatch(/Files from erp may not be emailed outside the company: labels-RC2611-0042.pdf/);
    expect(blocked.error).toMatch(/Connectors page/);
    expect(testOutbox.some((m) => m.subject.includes('QC labels'))).toBe(false);

    // Only a system admin can allow it.
    expect((await mei.call('PATCH', '/api/connectors/' + erp.id, { filesMayLeave: true })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/connectors/' + erp.id, { filesMayLeave: true })).status).toBe(200);
    expect((await list())[0]!.filesMayLeave).toBe(true);
    expect(((await admin.get('/api/audit-log')).body as AuditEntryDto[]).some((e) => e.action === 'connector.updated' && JSON.stringify(e.detail).includes('"filesMayLeave":true'))).toBe(true);

    const allowed = await start(labelsWorkflow(emailStep('send_email', 'buyer@customer.example'), true));
    await approve();
    expect((await job(allowed)).status).toBe('completed');
    expect(testOutbox.find((m) => m.subject.includes('QC labels'))!.attachments![0]!.filename).toBe('labels-RC2611-0042.pdf');
  });

  it('belongs to its own job: another job cannot attach it', async () => {
    await addErp();
    const first = await job(await start(labelsWorkflow(emailStep('notify_internal', '{{requester.email}}'))));
    const fileId = first.files.find((f) => f.from === 'system')!.id;

    const other = await job(
      await start({
        name: 'Borrow',
        definition: {
          schemaVersion: 1,
          start: 'mail',
          nodes: [{ id: 'mail', type: 'action', name: 'Email', action: 'notify_internal', params: { to: '{{requester.email}}', subject: 'Borrowed', body: 'x', attachments: [{ type: 'file', file: fileId }] } }],
          edges: [],
        },
      }),
    );
    expect(other.status).toBe('failed');
    expect(other.error).toMatch(/This job has no file with the id/);
    // Nor can it be downloaded through another job.
    expect((await mei.download('/api/jobs/' + other.id + '/files/' + fileId)).status).toBe(404);
  });
});

describe('problems the review found', () => {
  it('never repeats a write whose returned file was refused', async () => {
    await addErp();
    const id = (await list()).flatMap((c) => c.actions).find((a) => a.name === 'erp.create_reception')!.id;
    await admin.call('PATCH', '/api/actions/' + id, { class: 'write' });
    const started = await start({
      name: 'Reception',
      definition: {
        schemaVersion: 1,
        start: 'ok',
        nodes: [
          { id: 'ok', type: 'approval', name: 'Confirm', approver: { requester: true }, mode: 'approve', title: 'Create it?' },
          { id: 'make', type: 'action', name: 'Create the reception', action: 'erp.create_reception', params: { supplier: 'Acme' } },
        ],
        edges: [{ from: 'ok', to: 'make', when: 'approved' }],
      },
    });
    await approve();
    const failed = await job(started);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/was carried out, but the file it returned was not kept/);
    expect(created).toBe(1);

    // Trying again carries on without the file, and the reception is not created a second time.
    expect((await mei.post('/api/jobs/' + started + '/retry')).status).toBe(200);
    await engine.runUntilIdle();
    const after = await job(started);
    expect(after.status, after.error ?? '').toBe('completed');
    expect(created).toBe(1);
  });

  it('keeps XML and vendor JSON answers as data, and an empty answer as no file', async () => {
    const created = await admin.post('/api/connectors', {
      type: 'http',
      name: 'legacy',
      settings: {
        baseUrl: apiUrl,
        actions: [
          { name: 'xml', method: 'GET', path: '/xml', paramSchema: { type: 'object', properties: {} } },
          { name: 'jsonapi', method: 'GET', path: '/jsonapi', paramSchema: { type: 'object', properties: {} } },
          { name: 'empty', method: 'GET', path: '/empty', paramSchema: { type: 'object', properties: {} } },
        ],
      },
    });
    expect(created.status).toBe(201);
    for (const a of (await list()).flatMap((c) => c.actions)) await admin.call('PATCH', '/api/actions/' + a.id, { class: 'read' });
    const one = (action: string) => ({
      name: action,
      definition: { schemaVersion: 1, start: 'x', nodes: [{ id: 'x', type: 'action', name: 'Ask', action: 'legacy.' + action, params: {} }], edges: [] },
    });
    expect((await job(await start(one('xml')))).steps[0]!.output).toEqual({ text: '<order><id>7</id></order>' });
    expect((await job(await start(one('jsonapi')))).steps[0]!.output).toEqual({ data: { id: '7' } });
    const empty = await job(await start(one('empty')));
    expect(empty.steps[0]!.output).toEqual({});
    expect(empty.files).toEqual([]);
  });

  it('gives an AI step the text of a file from another system, without keeping that text in the trace', async () => {
    await addErp();
    const id = (await list()).flatMap((c) => c.actions).find((a) => a.name === 'erp.stock_csv')!.id;
    await admin.call('PATCH', '/api/actions/' + id, { class: 'read' });
    const model = new MockAdapter();
    engine = new Engine({ model });
    const done = await job(
      await start({
        name: 'Stock',
        definition: {
          schemaVersion: 1,
          start: 'stock',
          nodes: [
            { id: 'stock', type: 'action', name: 'Get stock', action: 'erp.stock_csv', params: {} },
            { id: 'read', type: 'ai', name: 'Read stock', instruction: 'Count the lines.', input: {}, includeFiles: true, outputSchema: { type: 'object', properties: { lines: { type: 'number' } }, required: ['lines'], additionalProperties: false } },
          ],
          edges: [{ from: 'stock', to: 'read' }],
        },
      }),
    );
    expect(done.status, done.error ?? '').toBe('completed');
    expect(JSON.stringify(model.calls.at(-1)!.messages)).toContain('SECRET-SKU-1');
    const step = done.steps.find((s) => s.nodeId === 'read')!;
    expect(JSON.stringify(step)).not.toContain('SECRET-SKU-1');
    expect(JSON.stringify(step)).toContain('is not kept in the trace');
  });
});
