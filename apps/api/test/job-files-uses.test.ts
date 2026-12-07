/**
 * More uses of files from other systems:
 * AI steps read them, connector actions receive them as uploads, and their
 * contents are removed after the days a system admin set.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntryDto, ConnectorDto, JobDto, JobSummaryDto, InboxItemDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { Engine } from '../src/engine/engine';
import { MockAdapter } from '../src/model';
import { runMaintenance } from '../src/services/maintenance';
import { Client, company, resetDb } from './helpers';

const TOKEN = 'Bearer s3cret-erp-token';
const pdf = Buffer.from('%PDF-1.7\n' + 'label '.repeat(50) + '\n%%EOF\n');

let app: FastifyInstance;
let model: MockAdapter;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;
let mcp: Server;
let mcpUrl: string;
/** What the upload actions received. */
let uploads: Record<string, unknown>[] = [];

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : undefined;
};

function erpServer(): McpServer {
  const server = new McpServer({ name: 'test-erp', version: '1.0.0' });
  server.registerTool('labels_pdf', { description: 'QC labels as a PDF.', inputSchema: { reception: z.string() }, annotations: { readOnlyHint: true } }, async ({ reception }) => ({
    content: [{ type: 'resource', resource: { uri: 'erp://r/labels-' + reception + '.pdf', mimeType: 'application/pdf', blob: pdf.toString('base64') } }],
  }));
  server.registerTool(
    'attach_document',
    {
      description: 'Attach a document to a reception.',
      inputSchema: { reception: z.string(), file: z.object({ filename: z.string(), contentType: z.string(), data: z.string() }), pages: z.number().optional() },
      annotations: { readOnlyHint: false },
    },
    async (args) => {
      uploads.push(args);
      return { content: [{ type: 'text', text: JSON.stringify({ attached: true }) }] };
    },
  );
  server.registerTool(
    'store_base64',
    { description: 'Store a file given as base64.', inputSchema: { document: z.string() }, annotations: { readOnlyHint: true } },
    async (args) => {
      uploads.push(args);
      return { content: [{ type: 'text', text: JSON.stringify({ stored: true }) }] };
    },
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
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  mcpUrl = 'http://127.0.0.1:' + (mcp.address() as AddressInfo).port + '/mcp';
});

afterAll(async () => {
  mcp.close();
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
  model = new MockAdapter();
  engine = new Engine({ model });
  uploads = [];
});

const list = async () => (await admin.get('/api/connectors')).body as ConnectorDto[];
const actionId = async (name: string) => (await list()).flatMap((c) => c.actions).find((a) => a.name === name)!.id;

async function addErp() {
  expect((await admin.post('/api/connectors', { type: 'mcp', name: 'erp', settings: { url: mcpUrl }, secrets: { headers: { Authorization: TOKEN } } })).status).toBe(201);
  await admin.call('PATCH', '/api/actions/' + (await actionId('erp.labels_pdf')), { class: 'read' });
  await admin.call('PATCH', '/api/actions/' + (await actionId('erp.attach_document')), { class: 'write' });
  await admin.call('PATCH', '/api/actions/' + (await actionId('erp.store_base64')), { class: 'read' });
}

const labels = { id: 'labels', type: 'action', name: 'Make the labels', action: 'erp.labels_pdf', params: { reception: '{{trigger.text}}' } };

type Sent = { filename: string; contentType: string; data: string };
const sentFile = (filename: string, contentType: string, content: Buffer): Sent => ({ filename, contentType, data: content.toString('base64') });

async function run(nodes: object[], approve = false, text = 'RC-42', files: Sent[] = []): Promise<JobDto> {
  const edges = nodes.slice(1).map((n, i) => {
    const from = (nodes[i] as { id: string; type: string }).id;
    return { from, to: (n as { id: string }).id, ...((nodes[i] as { type: string }).type === 'approval' ? { when: 'approved' } : {}) };
  });
  const saved = await admin.post('/api/workflows', { name: 'W ' + Math.random().toString(36).slice(2, 7), definition: { schemaVersion: 1, start: (nodes[0] as { id: string }).id, nodes, edges } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const start = await mei.post('/api/jobs', { workflowId: saved.body.id, text, files });
  expect(start.status, JSON.stringify(start.body)).toBeLessThan(300);
  const started = start.body as JobSummaryDto;
  await engine.runUntilIdle();
  if (approve) {
    const item = ((await mei.get('/api/inbox')).body as InboxItemDto[]).find((i) => i.kind === 'approval')!;
    await mei.post('/api/approvals/' + item.id + '/decide', { decision: 'approved' });
    await engine.runUntilIdle();
  }
  return (await mei.get('/api/jobs/' + started.id)).body as JobDto;
}

describe('an AI step reading files from other systems', () => {
  it('gets them only when the step asks for them', async () => {
    await addErp();
    const read = (includeFiles?: boolean) => ({
      id: 'check',
      type: 'ai',
      name: 'Check the labels',
      instruction: 'Say how many labels there are.',
      input: { reception: '{{trigger.text}}' },
      outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
      ...(includeFiles === undefined ? {} : { includeFiles }),
    });
    const withFiles = await run([labels, read(true)]);
    expect(withFiles.status, withFiles.error ?? '').toBe('completed');
    const given = model.calls.at(-1)!;
    expect(given.files?.map((f) => [f.filename, f.mediaType])).toEqual([['labels-RC-42.pdf', 'application/pdf']]);
    expect(Buffer.from(given.files![0]!.data).equals(pdf)).toBe(true);

    await run([labels, read()]);
    expect(model.calls.at(-1)!.files ?? []).toEqual([]);
  });
});

describe('uploading a file to another system', () => {
  it('sends the file\'s contents only to a parameter a system admin marked, and records only its id', async () => {
    await addErp();
    const attach = { id: 'attach', type: 'action', name: 'Attach to the reception', action: 'erp.attach_document', params: { reception: '{{trigger.text}}', file: '{{nodes.labels.output.files.0.id}}' } };
    const ok = { id: 'ok', type: 'approval', name: 'Check', approver: { requester: true }, mode: 'approve', title: 'Attach the labels?' };

    // Not marked: the id is all the action would get, and its schema wants a file object, so the step stops.
    const unmarked = await run([labels, ok, attach], true);
    expect(unmarked.status).toBe('failed');
    expect(unmarked.error).toMatch(/Invalid parameters for erp.attach_document/);
    expect(uploads).toHaveLength(0);

    // Only a system admin marks parameters, and only ones that can carry a file.
    const id = await actionId('erp.attach_document');
    expect((await mei.call('PATCH', '/api/actions/' + id, { fileParams: ['file'] })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/actions/' + id, { fileParams: ['nope'] })).status).toBe(400);
    expect((await admin.call('PATCH', '/api/actions/' + id, { fileParams: ['pages'] })).status).toBe(400);
    expect((await admin.call('PATCH', '/api/actions/' + id, { fileParams: ['file'] })).status).toBe(200);
    expect((await list()).flatMap((c) => c.actions).find((a) => a.name === 'erp.attach_document')!.fileParams).toEqual(['file']);

    const done = await run([labels, ok, attach], true);
    expect(done.status, done.error ?? '').toBe('completed');
    expect(uploads[0]).toEqual({ reception: 'RC-42', file: { filename: 'labels-RC-42.pdf', contentType: 'application/pdf', data: pdf.toString('base64') } });

    // The job and the audit log keep the id, never the contents.
    const fileId = done.files.find((f) => f.from === 'system')!.id;
    expect(done.steps.find((s) => s.nodeId === 'attach')!.input).toEqual({ reception: 'RC-42', file: fileId });
    const all = JSON.stringify(done) + JSON.stringify((await admin.get('/api/audit-log')).body as AuditEntryDto[]);
    expect(all).not.toContain(pdf.toString('base64').slice(0, 40));
    expect((await admin.get('/api/audit-log')).body.some((e: AuditEntryDto) => e.action === 'action.file_params_changed')).toBe(true);
  });

  it('gives a text parameter the file in base64, and refuses a file of another job', async () => {
    await addErp();
    await admin.call('PATCH', '/api/actions/' + (await actionId('erp.store_base64')), { fileParams: ['document'] });
    const store = { id: 'store', type: 'action', name: 'Store', action: 'erp.store_base64', params: { document: '{{nodes.labels.output.files.0}}' } };
    const done = await run([labels, store]);
    expect(done.status, done.error ?? '').toBe('completed');
    expect(uploads[0]).toEqual({ document: pdf.toString('base64') });

    const other = done.files.find((f) => f.from === 'system')!.id;
    const borrowed = await run([{ ...store, params: { document: other } }]);
    expect(borrowed.status).toBe('failed');
    expect(borrowed.error).toMatch(/This job has no file with the id/);
    expect(uploads).toHaveLength(1);
  });
});

describe('uploading a file to a different system', () => {
  it('follows the setting of the system the file came from', async () => {
    await addErp();
    // A second system: the same server, connected as a document store.
    expect((await admin.post('/api/connectors', { type: 'mcp', name: 'dms', settings: { url: mcpUrl }, secrets: { headers: { Authorization: TOKEN } } })).status).toBe(201);
    await admin.call('PATCH', '/api/actions/' + (await actionId('dms.store_base64')), { class: 'read' });
    await admin.call('PATCH', '/api/actions/' + (await actionId('dms.store_base64')), { fileParams: ['document'] });
    const store = { id: 'store', type: 'action', name: 'Store in the DMS', action: 'dms.store_base64', params: { document: '{{nodes.labels.output.files.0.id}}' } };

    const blocked = await run([labels, store]);
    expect(blocked.status).toBe('failed');
    expect(blocked.error).toMatch(/Files from erp may not go to another system: labels-RC-42.pdf/);
    expect(uploads).toHaveLength(0);

    const erp = (await list()).find((c) => c.name === 'erp')!;
    await admin.call('PATCH', '/api/connectors/' + erp.id, { filesMayLeave: true });
    const allowed = await run([labels, store]);
    expect(allowed.status, allowed.error ?? '').toBe('completed');
    expect(uploads).toEqual([{ document: pdf.toString('base64') }]);
  });
});

describe('sending the files that came with a request to another system', () => {
  const invoice = Buffer.from('%PDF-1.7\n' + 'invoice '.repeat(40) + '\n%%EOF\n');
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a photo of the delivery note')]);
  const ok = { id: 'ok', type: 'approval', name: 'Check', approver: { requester: true }, mode: 'approve', title: 'File the invoice?' };
  const attach = (file: unknown) => ({ id: 'attach', type: 'action', name: 'File it', action: 'erp.attach_document', params: { reception: '{{trigger.text}}', file } });
  const store = (document: unknown) => ({ id: 'store', type: 'action', name: 'Store', action: 'erp.store_base64', params: { document } });
  const audit = async () => (await admin.get('/api/audit-log')).body as AuditEntryDto[];

  async function addErpTakingFiles() {
    await addErp();
    await admin.call('PATCH', '/api/actions/' + (await actionId('erp.attach_document')), { fileParams: ['file'] });
    await admin.call('PATCH', '/api/actions/' + (await actionId('erp.store_base64')), { fileParams: ['document'] });
    return (await list()).find((c) => c.name === 'erp')!;
  }

  it('is refused until a system admin allows it for that system, then sends, and records the file without its contents', async () => {
    const erp = await addErpTakingFiles();
    expect(erp.takesRequestFiles).toBe(false);
    const files = [sentFile('invoice.pdf', 'application/pdf', invoice)];

    // Off: nothing is sent, by a read or by an approved write, and the refusal is in the audit log.
    const read = await run([store({ type: 'received' })], false, 'RC-42', files);
    expect(read.status).toBe('failed');
    expect(read.error).toMatch(/Files that came with a request may not be sent to erp\. A system admin can allow it on the Connectors page/);
    expect((await run([ok, attach({ type: 'received' })], true, 'RC-42', files)).status).toBe('failed');
    expect(uploads).toHaveLength(0);
    expect((await audit()).some((e) => e.action === 'action.denied' && JSON.stringify(e.detail).includes('may not be sent to erp'))).toBe(true);

    // Only a system admin turns it on.
    expect((await mei.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true })).status).toBe(200);
    expect((await list())[0]!.takesRequestFiles).toBe(true);
    expect((await audit()).some((e) => e.action === 'connector.updated' && JSON.stringify(e.detail).includes('"takesRequestFiles":true'))).toBe(true);

    const done = await run([ok, attach({ type: 'received' })], true, 'RC-42', files);
    expect(done.status, done.error ?? '').toBe('completed');
    expect(uploads).toEqual([{ reception: 'RC-42', file: { filename: 'invoice.pdf', contentType: 'application/pdf', data: invoice.toString('base64') } }]);

    // The job keeps what the workflow wrote; the audit log names the file by its fingerprint. Neither has the contents.
    expect(done.steps.find((s) => s.nodeId === 'attach')!.input).toEqual({ reception: 'RC-42', file: { type: 'received' } });
    const sent = (await audit()).find((e) => e.action === 'request_file.sent')!;
    expect(sent.detail).toMatchObject({ action: 'erp.attach_document', node: 'attach', system: 'erp', files: [{ param: 'file', filename: 'invoice.pdf', contentType: 'application/pdf', size: invoice.length }] });
    expect((sent.detail as { files: { sha256: string }[] }).files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(done.steps) + JSON.stringify(await audit())).not.toContain(invoice.toString('base64').slice(0, 40));
  });

  it('tells the approver in words which files the step will send', async () => {
    const erp = await addErpTakingFiles();
    await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true });
    await run([ok, attach({ type: 'received', filename: 'invoice.pdf' })], false, 'RC-42', [sentFile('invoice.pdf', 'application/pdf', invoice)]);
    const item = ((await mei.get('/api/inbox')).body as InboxItemDto[]).find((i) => i.kind === 'approval')!;
    expect(JSON.stringify(item)).toContain('The file \\"invoice.pdf\\" that came with the request');
  });

  it('must be written in the workflow, not filled in while the job runs', async () => {
    const erp = await addErpTakingFiles();
    await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true });
    // The request's own text turns the value into the files of the request: refused.
    const filled = await run([store({ type: '{{trigger.text}}' })], false, 'received', [sentFile('invoice.pdf', 'application/pdf', invoice)]);
    expect(filled.status).toBe('failed');
    expect(filled.error).toMatch(/the workflow does not say so as written/);
    expect(uploads).toHaveLength(0);
  });

  it('sends only documents, pictures and text, whatever the file says it is', async () => {
    const erp = await addErpTakingFiles();
    await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true });
    const program = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from([0x90, 0xff, 0xfe])]);
    const archive = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)]);
    const oldWord = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(40)]);
    for (const [file, why] of [
      [sentFile('invoice.pdf', 'application/pdf', program), /invoice.pdf" was not sent/],
      [sentFile('setup.exe', 'application/octet-stream', program), /setup.exe" was not sent/],
      [sentFile('invoices.zip', 'application/zip', archive), /archive \(zip\), and only documents, pictures and text are sent/],
      [sentFile('order.doc', 'application/msword', oldWord), /old Office file/],
      [sentFile('page.html', 'text/html', Buffer.from('<html><script>1</script></html>')), /text\/html are not sent/],
    ] as const) {
      const refused = await run([store({ type: 'received' })], false, 'RC-42', [file]);
      expect(refused.status).toBe('failed');
      expect(refused.error).toMatch(why);
    }
    // One refused file stops the step, even beside a good one.
    const mixed = await run([{ ...store({ type: 'received' }), action: 'erp.store_base64' }], false, 'RC-42', [sentFile('invoice.pdf', 'application/pdf', invoice), sentFile('setup.exe', '', program)]);
    expect(mixed.status).toBe('failed');
    expect(uploads).toHaveLength(0);
    expect((await audit()).some((e) => e.action === 'request_file.sent')).toBe(false);
  });

  it('sends one file by name or position, and refuses several where the action takes one', async () => {
    const erp = await addErpTakingFiles();
    await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true });
    const files = [sentFile('invoice.pdf', 'application/pdf', invoice), sentFile('note.jpg', 'image/jpeg', photo)];

    const both = await run([store({ type: 'received' })], false, 'RC-42', files);
    expect(both.status).toBe('failed');
    expect(both.error).toMatch(/"document" takes one file, and the request came with 2/);

    expect((await run([store({ type: 'received', filename: 'NOTE.jpg' })], false, 'RC-42', files)).status).toBe('completed');
    expect((await run([store({ type: 'received', index: 0 })], false, 'RC-42', files)).status).toBe('completed');
    expect(uploads).toEqual([{ document: photo.toString('base64') }, { document: invoice.toString('base64') }]);

    expect((await run([store({ type: 'received', filename: 'other.pdf' })], false, 'RC-42', files)).error).toMatch(/The request came with no such file. It came with: invoice.pdf, note.jpg/);
    expect((await run([store({ type: 'received', index: 5 })], false, 'RC-42', files)).error).toMatch(/no such file/);
    expect((await run([store({ type: 'received', message: 'x' })], false, 'RC-42', files)).error).toMatch(/Not: message/);
    expect((await run([store({ type: 'received' })])).error).toMatch(/The request came with no files/);
    expect(uploads).toHaveLength(2);
  });
});

describe('removing old file contents', () => {
  it('removes them from finished jobs after the days a system admin set, and keeps the record', async () => {
    await addErp();
    const kept = await run([labels]);
    expect(kept.status).toBe('completed');
    // Ten days old.
    await db.execute(sql`update job_files set created_at = now() - interval '10 days'`);

    // Not set: kept.
    await runMaintenance();
    expect((await mei.download('/api/jobs/' + kept.id + '/files/' + kept.files[0]!.id)).status).toBe(200);

    expect((await admin.call('PUT', '/api/settings/files', { maxFileMb: 25, maxJobMb: 100, keepDays: 30 })).status).toBe(200);
    await runMaintenance();
    expect((await mei.download('/api/jobs/' + kept.id + '/files/' + kept.files[0]!.id)).status).toBe(200);

    expect((await admin.call('PUT', '/api/settings/files', { maxFileMb: 25, maxJobMb: 100, keepDays: 7 })).status).toBe(200);
    await runMaintenance();
    const after = (await mei.get('/api/jobs/' + kept.id)).body as JobDto;
    expect(after.files[0]).toMatchObject({ filename: 'labels-RC-42.pdf', removed: true, size: pdf.length });
    expect((await mei.download('/api/jobs/' + kept.id + '/files/' + kept.files[0]!.id)).status).toBe(410);
    expect(((await admin.get('/api/audit-log')).body as AuditEntryDto[]).some((e) => e.action === 'job_file.contents_removed')).toBe(true);
  });

  it('leaves the files of a job still in progress', async () => {
    await addErp();
    const waiting = await run([labels, { id: 'ok', type: 'approval', name: 'Check', approver: { requester: true }, mode: 'approve', title: 'Go on?' }]);
    expect(waiting.status).toBe('waiting');
    await db.execute(sql`update job_files set created_at = now() - interval '10 days'`);
    await admin.call('PUT', '/api/settings/files', { maxFileMb: 25, maxJobMb: 100, keepDays: 7 });
    await runMaintenance();
    expect(((await mei.get('/api/jobs/' + waiting.id)).body as JobDto).files[0]!.removed).toBeUndefined();
  });
});
