/**
 * "Download a file": files fetched from
 * a link, only from the hosts a system admin allowed for the connector, with
 * its credentials only for its own server.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ConnectorDto, JobDto, JobSummaryDto, WorkflowVersionDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { sql } from 'drizzle-orm';
import { db, pool } from '../src/db/client';
import { Engine } from '../src/engine/engine';
import { testOutbox } from '../src/mailer';
import { MockAdapter } from '../src/model';
import { addressKind, allowedFor } from '../src/services/downloads';
import { Client, company, resetDb } from './helpers';

const TOKEN = 'Bearer s3cret-erp-token';
const pdf = Buffer.from('%PDF-1.7\n' + ' '.repeat(300) + '\n%%EOF\n');

let app: FastifyInstance;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;
/** The connector's own server: its API, and the files its links point to. */
let erp: Server;
/** Another host, such as a storage service the links may point to. */
let storage: Server;
let erpUrl: string;
let storagePort: number;
/** What each server was sent, to check the credentials went only where they should. */
let seen: { server: 'erp' | 'storage'; url: string; headers: IncomingHttpHeaders }[] = [];
/** Requests to the file that fails once, then works. */
let flaky = 0;

beforeAll(async () => {
  app = await buildApp();
  erp = createServer((req, res) => {
    seen.push({ server: 'erp', url: req.url!, headers: req.headers });
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/links') {
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ links: [erpUrl + '/files/steady.pdf', erpUrl + '/files/flaky.pdf'] }));
    }
    if (url.pathname.startsWith('/labels/')) {
      // The action answers with a link to the file, as many systems do.
      const where = url.searchParams.get('where') ?? 'erp';
      const link = where === 'storage' ? 'http://localhost:' + storagePort + '/files/labels.pdf' : erpUrl + '/files/labels-' + url.pathname.split('/')[2] + '.pdf';
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: link, expires_in: 1800 }));
    }
    if (url.pathname === '/files/expired.pdf') return void res.writeHead(403).end('expired');
    if (url.pathname === '/files/flaky.pdf') {
      if (++flaky === 1) return void res.writeHead(503).end('busy');
      return void res.writeHead(200, { 'content-type': 'application/pdf' }).end(Buffer.concat([pdf, Buffer.from('flaky')]));
    }
    if (url.pathname === '/files/steady.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdf);
    if (url.pathname === '/files/away.pdf') return void res.writeHead(302, { location: 'http://localhost:' + storagePort + '/files/labels.pdf' }).end();
    if (url.pathname === '/files/big.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end(Buffer.concat([pdf, Buffer.alloc(1_200_000)]));
    if (url.pathname === '/files/page.pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end('<html>not a pdf</html>');
    if (url.pathname.startsWith('/files/')) {
      if (req.headers.authorization !== TOKEN) return void res.writeHead(401).end();
      return void res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="' + url.pathname.split('/')[2] + '"' }).end(pdf);
    }
    res.writeHead(404).end();
  });
  storage = createServer((req, res) => {
    seen.push({ server: 'storage', url: req.url!, headers: req.headers });
    if (req.url === '/files/back.pdf') return void res.writeHead(302, { location: erpUrl + '/files/secret.pdf' }).end();
    res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdf);
  });
  await Promise.all([new Promise<void>((r) => erp.listen(0, '127.0.0.1', r)), new Promise<void>((r) => storage.listen(0, '127.0.0.1', r))]);
  erpUrl = 'http://127.0.0.1:' + (erp.address() as AddressInfo).port;
  storagePort = (storage.address() as AddressInfo).port;
});

afterAll(async () => {
  erp.close();
  storage.close();
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  seen = [];
  flaky = 0;
});

/* ---------- Helpers ---------- */

const list = async () => (await admin.get('/api/connectors')).body as ConnectorDto[];

async function addErp(): Promise<ConnectorDto> {
  const created = await admin.post('/api/connectors', {
    type: 'http',
    name: 'erp',
    settings: {
      baseUrl: erpUrl,
      actions: [
        { name: 'labels_link', method: 'GET', path: '/labels/{reception}', paramSchema: { type: 'object', properties: { reception: { type: 'string' }, where: { type: 'string' } }, required: ['reception'] } },
        { name: 'links', method: 'GET', path: '/links', paramSchema: { type: 'object', properties: {} } },
      ],
    },
    secrets: { headers: { Authorization: TOKEN } },
  });
  expect(created.status).toBe(201);
  for (const action of (await list())[0]!.actions) await admin.call('PATCH', '/api/actions/' + action.id, { class: 'read' });
  return (await list())[0]!;
}

/** Make the link, download it, email it to the requester. */
const labelsWorkflow = (where = 'erp', url = '{{nodes.link.output.url}}') => ({
  name: 'Labels ' + Math.random().toString(36).slice(2, 7),
  definition: {
    schemaVersion: 1,
    start: 'link',
    nodes: [
      { id: 'link', type: 'action', name: 'Make the labels', action: 'erp.labels_link', params: { reception: '{{trigger.text}}', where } },
      { id: 'get', type: 'action', name: 'Download the labels', action: 'download_file', params: { url, connector: 'erp' } },
      {
        id: 'mail',
        type: 'action',
        name: 'Email the labels',
        action: 'notify_internal',
        params: { to: '{{requester.email}}', subject: 'QC labels', body: 'Attached.', attachments: [{ type: 'file', file: '{{nodes.get.output.files}}' }] },
      },
    ],
    edges: [
      { from: 'link', to: 'get' },
      { from: 'get', to: 'mail' },
    ],
  },
});

async function run(definition: object, text = '42'): Promise<JobDto> {
  const saved = await admin.post('/api/workflows', definition);
  expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  const started = (await mei.post('/api/jobs', { workflowId: saved.body.id, text })).body as JobSummaryDto;
  await engine.runUntilIdle();
  return (await mei.get('/api/jobs/' + started.id)).body as JobDto;
}

/* ---------- Tests ---------- */

describe('which hosts and addresses a download may reach', () => {
  it('allows the connector\'s own host and the listed hosts, on their terms', () => {
    const own = 'https://erp.example.com/api';
    const listed = [
      { host: 'files.example.com', allowHttp: false },
      { host: '*.blob.example.net', allowHttp: false },
      { host: 'nas.local:8080', allowHttp: true },
    ];
    expect(allowedFor(new URL('https://erp.example.com/files/1.pdf'), own, listed)).toEqual({ http: false, exact: true, own: true });
    expect(allowedFor(new URL('http://erp.example.com/files/1.pdf'), own, listed)).toBeNull();
    expect(allowedFor(new URL('https://files.example.com/x'), own, listed)).toEqual({ http: false, exact: true, own: false });
    expect(allowedFor(new URL('https://acme.blob.example.net/x'), own, listed)).toEqual({ http: false, exact: false, own: false });
    // A wildcard covers the names under it, not the name itself or a name that only ends the same way.
    expect(allowedFor(new URL('https://blob.example.net/x'), own, listed)).toBeNull();
    expect(allowedFor(new URL('https://evilblob.example.net/x'), own, listed)).toBeNull();
    expect(allowedFor(new URL('http://nas.local:8080/x'), own, listed)).toEqual({ http: true, exact: true, own: false });
    expect(allowedFor(new URL('http://nas.local/x'), own, listed)).toBeNull();
    expect(allowedFor(new URL('https://example.com/x'), own, listed)).toBeNull();
    // A listed host with its usual port is the same host.
    expect(allowedFor(new URL('https://cdn.example.com/x'), own, [{ host: 'cdn.example.com:443', allowHttp: false }])).toEqual({ http: false, exact: true, own: false });
  });

  it('sorts addresses into never, inside the network, and public', () => {
    for (const a of ['169.254.169.254', '0.0.0.0', 'fe80::1', '::ffff:169.254.169.254', '224.0.0.1', 'fd00:ec2::254']) expect(addressKind(a), a).toBe('never');
    for (const a of ['10.1.2.3', '172.20.0.1', '192.168.1.10', '127.0.0.1', '::1', 'fd12::1', '::ffff:10.0.0.1', '100.64.0.1']) expect(addressKind(a), a).toBe('inside');
    for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700::1111', '64:ff9b::808:808']) expect(addressKind(a), a).toBe('public');
    // IPv6 forms that reach an IPv4 address are judged as that address: NAT64, 6to4, the old compatible form. Site-local is inside.
    for (const a of ['64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '2002:a9fe:a9fe::1', '::a9fe:a9fe']) expect(addressKind(a), a).toBe('never');
    for (const a of ['64:ff9b::7f00:1', '2002:0a00:0001::', 'fec0::1']) expect(addressKind(a), a).toBe('inside');
    // Reserved ranges, and IPv6 forms that hide the IPv4 address they reach.
    for (const a of ['192.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1', '2001::a9fe:a9fe', '2001:db8::1', '64:ff9b:1::169.254.169.254', '::ffff:0:169.254.169.254']) expect(addressKind(a), a).toBe('never');
    for (const a of ['198.18.0.1', '198.19.255.1', '64:ff9b:1::10.0.0.1', '::ffff:0:127.0.0.1']) expect(addressKind(a), a).toBe('inside');
  });
});

describe('downloading a file a system links to', () => {
  it('downloads from the connector\'s own server with its credentials, and attaches the file', async () => {
    await addErp();
    const done = await run(labelsWorkflow());
    expect(done.status, done.error ?? '').toBe('completed');
    expect(done.steps[1]!.output).toMatchObject({ from: '127.0.0.1:' + new URL(erpUrl).port, files: [{ filename: 'labels-42.pdf', contentType: 'application/pdf' }] });
    expect(seen.find((s) => s.url === '/files/labels-42.pdf')!.headers.authorization).toBe(TOKEN);
    const mail = testOutbox.find((m) => m.subject.includes('QC labels'))!;
    expect(Buffer.from(mail.attachments![0]!.content as Buffer).equals(pdf)).toBe(true);
    expect(done.files.find((f) => f.from === 'system')).toMatchObject({ filename: 'labels-42.pdf', origin: '127.0.0.1:' + new URL(erpUrl).port });
  });

  it('refuses another host until a system admin lists it, and never sends it the credentials', async () => {
    const erpConnector = await addErp();
    const refused = await run(labelsWorkflow('storage'));
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(new RegExp('Files are not downloaded from localhost:' + storagePort + ', which is not allowed for erp'));
    expect(seen.some((s) => s.server === 'storage')).toBe(false);

    // Listed, but plain http was not allowed for it.
    expect((await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: 'localhost:' + storagePort }] })).status).toBe(200);
    const https = await run(labelsWorkflow('storage'));
    expect(https.error).toMatch(/downloaded over https only/);

    // Only a system admin may change the list, and only to host names.
    expect((await mei.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [] })).status).toBe(403);
    expect((await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: 'https://files.example.com/x' }] })).status).toBe(400);
    expect((await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: '*.example.com', allowHttp: true }] })).status).toBe(400);

    expect((await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: 'localhost:' + storagePort, allowHttp: true }] })).status).toBe(200);
    expect((await list())[0]!.downloadHosts).toEqual([{ host: 'localhost:' + storagePort, allowHttp: true }]);
    const allowed = await run(labelsWorkflow('storage'));
    expect(allowed.status, allowed.error ?? '').toBe('completed');
    // The storage host got the request, without the ERP's credentials.
    const got = seen.find((s) => s.server === 'storage')!;
    expect(got.headers.authorization).toBeUndefined();
  });

  it('does not send the credentials to an address another host chose, even on the connector\'s own server', async () => {
    const erpConnector = await addErp();
    await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: 'localhost:' + storagePort, allowHttp: true }] });
    const back = await run(labelsWorkflow('erp', 'http://localhost:' + storagePort + '/files/back.pdf'));
    expect(back.status).toBe('failed');
    expect(back.error).toMatch(/answered 401/);
    const got = seen.find((s) => s.server === 'erp' && s.url === '/files/secret.pdf')!;
    expect(got.headers.authorization).toBeUndefined();
  });

  it('takes data for a new job only from a system admin', async () => {
    await addErp();
    const saved = await admin.post('/api/workflows', labelsWorkflow());
    expect((await mei.post('/api/jobs', { workflowId: saved.body.id, text: '42', data: { approved: true } })).status).toBe(403);
    expect((await mei.post('/api/jobs', { workflowId: saved.body.id, text: '42' })).status).toBe(201);
    expect((await admin.post('/api/jobs', { workflowId: saved.body.id, text: '42', data: { approved: true } })).status).toBe(201);
  });

  it('follows a redirect only to an allowed host', async () => {
    await addErp();
    const away = await run(labelsWorkflow('erp', erpUrl + '/files/away.pdf'));
    expect(away.status).toBe('failed');
    expect(away.error).toMatch(/The download was sent on to localhost:\d+, which is not allowed for erp/);
    expect(seen.some((s) => s.server === 'storage')).toBe(false);
  });

  it('never reaches the metadata address, even when it is listed', async () => {
    const erpConnector = await addErp();
    await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: '169.254.169.254', allowHttp: true }] });
    const done = await run(labelsWorkflow('erp', 'http://169.254.169.254/latest/meta-data/'));
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/never downloads from/);
  });

  it('refuses addresses that are not web links, links with passwords, and files that are not what they claim', async () => {
    await addErp();
    expect((await run(labelsWorkflow('erp', 'file:///etc/passwd'))).error).toMatch(/Only https:\/\/ addresses/);
    expect((await run(labelsWorkflow('erp', 'http://user:pw@127.0.0.1/x'))).error).toMatch(/user name or password/);
    expect((await run(labelsWorkflow('erp', 'not a link'))).error).toMatch(/is not a web address/);
    expect((await run(labelsWorkflow('erp', erpUrl + '/files/page.pdf'))).error).toMatch(/was not kept/);
  });

  it('says plainly when a link has run out or the file is too large', async () => {
    await addErp();
    const expired = await run(labelsWorkflow('erp', erpUrl + '/files/expired.pdf'));
    expect(expired.status).toBe('failed');
    expect(expired.error).toMatch(/answered 403 to the download. The link may have run out/);

    await admin.call('PUT', '/api/settings/files', { maxFileMb: 1, maxJobMb: 10 });
    const big = await run(labelsWorkflow('erp', erpUrl + '/files/big.pdf'));
    expect(big.error).toMatch(/larger than the 1 MB a job may keep/);
  });

  it('names a connector that exists', async () => {
    await addErp();
    const def = labelsWorkflow();
    (def.definition.nodes[1]!.params as { connector: string }).connector = 'nope';
    expect((await run(def)).error).toMatch(/There is no connector called "nope"/);
  });
});

describe('approving a workflow that downloads', () => {
  it('shows where it may download from', async () => {
    const erpConnector = await addErp();
    await admin.call('PATCH', '/api/connectors/' + erpConnector.id, { downloadHosts: [{ host: 'files.example.com' }] });
    const saved = await admin.post('/api/workflows', labelsWorkflow());
    const versions = (await admin.get('/api/workflows/' + saved.body.id + '/versions')).body as WorkflowVersionDto[];
    expect(versions[0]!.downloadsFrom).toEqual([{ connector: 'erp', hosts: [new URL(erpUrl).host, 'files.example.com'] }]);
  });
});

describe('problems the review found', () => {
  it('refuses a connector filled in while the job runs', async () => {
    await addErp();
    const def = labelsWorkflow();
    (def.definition.nodes[1]!.params as { connector: string }).connector = '{{trigger.text}}';
    const done = await run(def, 'erp');
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/must name its connector as written/);
  });

  it('keeps each file once when a repeated download step is tried again', async () => {
    await addErp();
    const saved = await admin.post('/api/workflows', {
      name: 'Two files',
      definition: {
        schemaVersion: 1,
        start: 'links',
        nodes: [
          { id: 'links', type: 'action', name: 'Get the links', action: 'erp.links', params: {} },
          { id: 'get', type: 'action', name: 'Download both', action: 'download_file', forEach: '{{nodes.links.output.links}}', params: { url: '{{item}}', connector: 'erp' } },
        ],
        edges: [{ from: 'links', to: 'get' }],
      },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const posted = await mei.post('/api/jobs', { workflowId: saved.body.id, text: 'both' });
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const started = posted.body as JobSummaryDto;
    // The second file fails once; the step is tried again, which downloads the first one again too.
    await engine.runUntilIdle();
    // The retry is due now rather than in a minute.
    await db.execute(sql`update jobs set wake_at = now() where wake_at is not null`);
    await db.execute(sql`update step_runs set wake_at = now() where wake_at is not null`);
    await engine.runUntilIdle();
    const done = (await mei.get('/api/jobs/' + started.id)).body as JobDto;
    expect(done.status, done.error ?? '').toBe('completed');
    expect(flaky).toBe(2);
    expect(seen.filter((s) => s.url === '/files/steady.pdf')).toHaveLength(2);
    expect(done.files.filter((f) => f.from === 'system')).toHaveLength(2);
  });
});
