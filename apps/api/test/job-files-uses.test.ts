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
import { messageAttachments, messages } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { MockAdapter } from '../src/model';
import { filesKeptInside } from '../src/services/job-files';
import { deliverEvent } from '../src/services/jobs';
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

describe('using the files that came with a reply', () => {
  const receipt = Buffer.from('%PDF-1.7\n' + 'receipt '.repeat(40) + '\n%%EOF\n');
  const quote = Buffer.from('%PDF-1.7\n' + 'quote '.repeat(40) + '\n%%EOF\n');
  const wait = { id: 'receipt', type: 'wait', name: 'Wait for the receipt', event: 'reply' };
  const ai = (extra: object) => ({
    id: 'check',
    type: 'ai',
    name: 'Check the receipt',
    instruction: 'Say what the receipt is for.',
    input: { request: '{{trigger.text}}' },
    outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
    ...extra,
  });
  const definition = (nodes: object[]) => ({
    schemaVersion: 1,
    start: (nodes[0] as { id: string }).id,
    nodes,
    edges: nodes.slice(1).map((n, i) => ({ from: (nodes[i] as { id: string }).id, to: (n as { id: string }).id, ...((nodes[i] as { type: string }).type === 'wait' ? { when: 'event' } : {}) })),
  });
  let counter = 0;

  /** A message in the job's thread with its files, as the mail gateway stores one. */
  async function mail(jobId: string, from: string, files: [string, string, Buffer][]): Promise<string> {
    const [message] = await db.insert(messages).values({ direction: 'inbound', messageId: '<reply-' + ++counter + '@mail.acme.test>', from, jobId }).returning();
    await db.insert(messageAttachments).values(files.map(([filename, contentType, content]) => ({ messageId: message!.id, filename, contentType, size: content.length, content })));
    return message!.id;
  }

  /** Mei starts the job with a quote attached; it waits; she replies with the receipt; the job runs on. */
  async function runWithReply(nodes: object[], replyFiles: [string, string, Buffer][] = [['receipt.pdf', 'application/pdf', receipt]]): Promise<JobDto> {
    const saved = await admin.post('/api/workflows', { name: 'W ' + Math.random().toString(36).slice(2, 7), definition: definition(nodes) });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text: 'RC-42', files: [sentFile('quote.pdf', 'application/pdf', quote)] })).body as JobSummaryDto;
    await engine.runUntilIdle();
    // Someone else's mail in the same thread: never delivered to the wait step.
    await mail(started.id, 'stranger@elsewhere.test', [['other.pdf', 'application/pdf', pdf]]);
    const reply = await mail(started.id, 'mei@acme.test', replyFiles);
    expect(await deliverEvent(started.id, 'reply', { messageId: reply, text: 'Here it is.', attachments: [] })).toBe(true);
    await engine.runUntilIdle();
    return (await mei.get('/api/jobs/' + started.id)).body as JobDto;
  }

  it('gives them to an AI step only when the step names the wait step', async () => {
    const names = () => (model.calls.at(-1)!.files ?? []).map((f) => f.filename);

    // The request's files only, as before.
    expect((await runWithReply([wait, ai({ includeAttachments: true })])).status).toBe('completed');
    expect(names()).toEqual(['quote.pdf']);

    expect((await runWithReply([wait, ai({ includeReplyFiles: ['receipt'] })])).status).toBe('completed');
    expect(names()).toEqual(['receipt.pdf']);
    expect(Buffer.from(model.calls.at(-1)!.files![0]!.data).equals(receipt)).toBe(true);

    expect((await runWithReply([wait, ai({ includeAttachments: true, includeReplyFiles: ['receipt'] })])).status).toBe('completed');
    expect(names()).toEqual(['quote.pdf', 'receipt.pdf']);
  });

  it('is refused when saved unless it names a wait step for a reply that comes first', async () => {
    const save = (nodes: object[]) => admin.post('/api/workflows', { name: 'W ' + Math.random().toString(36).slice(2, 7), definition: definition(nodes) });
    const nowhere = await save([wait, ai({ includeReplyFiles: ['nope'] })]);
    expect(nowhere.status).toBe(400);
    expect(JSON.stringify(nowhere.body)).toContain('is not a step of this workflow');
    expect(JSON.stringify((await save([labels, ai({ includeReplyFiles: ['labels'] })])).body)).toContain('is not a wait step for a reply');
    expect(JSON.stringify((await save([ai({ includeReplyFiles: ['receipt'] }), wait])).body)).toContain('does not come before this step');
  });

  it('attaches them to a message and reads them with a read action, by the wait step', async () => {
    const tell = { id: 'tell', type: 'action', name: 'Tell accounts', action: 'notify_internal', params: { to: 'boss@acme.test', subject: 'Receipt', body: 'Attached.', attachments: [{ type: 'received', reply: 'receipt' }] } };
    const told = await runWithReply([wait, tell]);
    expect(told.status, told.error ?? '').toBe('completed');
    expect((told.steps.find((s) => s.nodeId === 'tell')!.output as { attached: string[] }).attached).toEqual(['receipt.pdf']);

    const read = { id: 'read', type: 'action', name: 'Read the note', action: 'read_attachment', params: { reply: 'receipt' } };
    const done = await runWithReply([wait, read], [['note.txt', 'text/plain', Buffer.from('Paid in cash.')]]);
    expect(done.steps.find((s) => s.nodeId === 'read')!.output).toMatchObject({ filename: 'note.txt', text: 'Paid in cash.' });

    // Only a wait step that had a reply can be named.
    const wrong = await runWithReply([wait, { ...read, params: { reply: 'nope' } }]);
    expect(wrong.status).toBe('failed');
    expect(wrong.error).toMatch(/No step "nope" of this job has had a reply/);
  });

  it('sends them to another system under the same rules as the request\'s files', async () => {
    await addErp();
    await admin.call('PATCH', '/api/actions/' + (await actionId('erp.store_base64')), { fileParams: ['document'] });
    const erp = (await list()).find((c) => c.name === 'erp')!;
    const store = (document: unknown) => ({ id: 'store', type: 'action', name: 'Store', action: 'erp.store_base64', params: { document } });

    // The connector's setting is needed.
    expect((await runWithReply([wait, store({ type: 'received', reply: 'receipt' })])).error).toMatch(/Files that came with a request may not be sent to erp/);
    await admin.call('PATCH', '/api/connectors/' + erp.id, { takesRequestFiles: true });

    // Which reply is written in the workflow, never filled in while the job runs.
    const filled = await runWithReply([wait, store({ type: 'received', reply: '{{nodes.receipt.output.event}}ceipt' })]);
    expect(filled.status).toBe('failed');
    expect(filled.error).toMatch(/names the reply whose files it sends through an earlier step/);
    expect(uploads).toHaveLength(0);

    // The file is checked like any other.
    const program = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from([0x90, 0xff, 0xfe])]);
    expect((await runWithReply([wait, store({ type: 'received', reply: 'receipt' })], [['receipt.pdf', 'application/pdf', program]])).error).toMatch(/receipt.pdf" was not sent/);

    const done = await runWithReply([wait, store({ type: 'received', reply: 'receipt' })]);
    expect(done.status, done.error ?? '').toBe('completed');
    // The requester's reply only: not the request's file, not the stranger's.
    expect(uploads).toEqual([{ document: receipt.toString('base64') }]);
    const sent = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'request_file.sent')!;
    expect(sent.detail).toMatchObject({ action: 'erp.store_base64', files: [{ filename: 'receipt.pdf' }] });
  });
});

describe('keeping a file the job made', () => {
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const make = (params: object, id = 'make') => ({ id, type: 'action', name: 'Make the quotation', action: 'make_file', params });
  const quotation = { type: 'document', filename: 'quotation', title: 'Quotation for {{trigger.text}}', content: [{ rows: [{ item: 'Cups', qty: 2 }] }] };

  it('keeps it with the job, and hands it to any system, as the job\'s own data', async () => {
    await addErp();
    await admin.call('PATCH', '/api/actions/' + (await actionId('erp.store_base64')), { fileParams: ['document'] });
    const store = { id: 'store', type: 'action', name: 'Store', action: 'erp.store_base64', params: { document: '{{nodes.make.output.files.0.id}}' } };
    const done = await run([make(quotation), store]);
    expect(done.status, done.error ?? '').toBe('completed');

    // The step gives a handle, never the contents; the system gets the file itself.
    const made = done.steps.find((s) => s.nodeId === 'make')!.output as { files: { id: string; filename: string; contentType: string; size: number }[] };
    expect(made.files).toEqual([{ id: expect.any(String), filename: 'quotation.docx', contentType: DOCX, size: expect.any(Number) }]);
    const sent = Buffer.from((uploads[0] as { document: string }).document, 'base64');
    expect(sent.subarray(0, 2).toString()).toBe('PK');
    expect(sent.length).toBe(made.files[0]!.size);

    // On the job page it is listed as made by the job, and may go where the job's messages go.
    expect(done.files.filter((f) => f.from !== 'request')).toMatchObject([{ id: made.files[0]!.id, from: 'made', filename: 'quotation.docx', mayLeave: true }]);
    expect(await filesKeptInside(done.id, [{ type: 'file', file: made.files[0]!.id }])).toBeNull();
    const kept = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).find((e) => e.action === 'job_file.kept')!;
    expect(kept.detail).toMatchObject({ node: 'make', source: 'made', files: [{ filename: 'quotation.docx', contentType: DOCX }] });
  });

  it('makes each kind of file, checked like any other file of a job', async () => {
    const rows = [{ item: 'Cups', qty: 2 }];
    const done = await run([
      make({ type: 'spreadsheet', filename: 'order.xlsx', rows }, 'xlsx'),
      make({ type: 'spreadsheet', filename: 'order.csv', rows }, 'csv'),
      make({ type: 'calendar', title: 'Delivery', start: '2026-12-10' }, 'ics'),
      make({ type: 'text', filename: 'note.txt', text: 'Deliver to gate 2.' }, 'txt'),
    ]);
    expect(done.status, done.error ?? '').toBe('completed');
    expect(done.files.filter((f) => f.from === 'made').map((f) => [f.filename, f.contentType])).toEqual([
      ['order.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['order.csv', 'text/csv'],
      ['invite.ics', 'text/calendar'],
      ['note.txt', 'text/plain'],
    ]);
  });

  it('makes a file only from the job\'s data, never from a file that already exists', async () => {
    await addErp();
    // A file from a system that may not leave it cannot be turned into a made file, which may.
    for (const params of [{ type: 'file', file: '{{nodes.labels.output.files.0.id}}' }, { type: 'received' }, { type: 'document', title: 'x', file: '{{nodes.labels.output.files.0.id}}' }]) {
      const refused = await run([labels, make(params)]);
      expect(refused.status).toBe('failed');
      expect(refused.error).toMatch(/Invalid parameters for make_file/);
      expect(refused.files.some((f) => f.from === 'made')).toBe(false);
    }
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
