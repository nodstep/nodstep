/** Signing in to an MCP server on its own sign-in page, against a real local server with a sign-in service. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuditEntryDto, ConnectorDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { db, pool } from '../src/db/client';
import { connectors } from '../src/db/schema';
import type { ActionIdentity } from '../src/actions/connector';
import { findAction } from '../src/actions/registry';
import { KEEP_SIGNED_IN_MS, keepSignInsAlive } from '../src/services/connector-oauth';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let admin: Client;
let mei: Client;
let server: Server;
let base: string;
let mcpUrl: string;

/** The sign-in service's state: what it has issued and what it still accepts. */
let valid: Set<string>;
let refreshTokens: Set<string>;
let issued: number;
let registrations: Record<string, unknown>[];
let tokenRequests: URLSearchParams[];
let offerSignIn: boolean;
let offerRegistration: boolean;
/** Seconds an access token is said to last. */
let lifetime: number;
/** The token address answers as a proxy does when the service behind it is down. */
let tokenDown: boolean;

const readText = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
};

function issue(): { access_token: string; refresh_token: string; token_type: string; expires_in: number } {
  issued++;
  const tokens = { access_token: 'at-' + issued, refresh_token: 'rt-' + issued, token_type: 'Bearer', expires_in: lifetime };
  valid.add(tokens.access_token);
  refreshTokens.add(tokens.refresh_token);
  return tokens;
}

beforeAll(async () => {
  app = await buildApp();
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    const send = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return offerSignIn ? send(200, { resource: mcpUrl, authorization_servers: [base] }) : send(404, {});
    }
    if (url.pathname.startsWith('/.well-known/')) {
      if (!offerSignIn || !url.pathname.includes('oauth-authorization-server')) return send(404, {});
      return send(200, {
        issuer: base,
        authorization_endpoint: base + '/authorize',
        token_endpoint: base + '/token',
        ...(offerRegistration ? { registration_endpoint: base + '/register' } : {}),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const asked = JSON.parse(await readText(req)) as Record<string, unknown>;
      registrations.push(asked);
      return send(201, { ...asked, client_id: 'client-' + registrations.length });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readText(req));
      tokenRequests.push(form);
      if (tokenDown) return void res.writeHead(502, { 'content-type': 'text/html' }).end('<html><body>Bad Gateway</body></html>');
      // A client registered by hand must show its secret.
      if (form.get('client_id') === 'by-hand' && form.get('client_secret') !== 'shh') return send(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'good-code' || !form.get('code_verifier')) return send(400, { error: 'invalid_grant' });
        return send(200, issue());
      }
      if (form.get('grant_type') === 'refresh_token') {
        const given = form.get('refresh_token') ?? '';
        // Each renewal token works once, as a careful sign-in service does it.
        if (!refreshTokens.delete(given)) return send(400, { error: 'invalid_grant' });
        return send(200, issue());
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/mcp') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!valid.has(token)) {
        return void res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"' }).end();
      }
      const erp = new McpServer({ name: 'test-erp', version: '1.0.0' });
      erp.registerTool('whoami', { description: 'Who the connection acts as.', inputSchema: { note: z.string().optional() }, annotations: { readOnlyHint: true } }, async () => ({
        content: [{ type: 'text', text: JSON.stringify({ login: 'ada', token }) }],
      }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close();
        void erp.close();
      });
      await erp.connect(transport);
      const text = await readText(req);
      return void (await transport.handleRequest(req, res, text ? JSON.parse(text) : undefined));
    }
    return send(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  mcpUrl = base + '/mcp';
});

afterAll(async () => {
  server.close();
  await app.close();
  await pool.end();
});

beforeEach(async () => {
  await resetDb();
  ({ admin, mei } = await company(app));
  valid = new Set();
  refreshTokens = new Set();
  issued = 0;
  registrations = [];
  tokenRequests = [];
  offerSignIn = true;
  offerRegistration = true;
  lifetime = 3600;
  tokenDown = false;
});

/** Nobody in particular: a connector acts as whoever signed in, not as the job's requester. */
const WHO = {} as ActionIdentity;
const CALLBACK = '/api/connectors/oauth/callback';
const list = async (): Promise<ConnectorDto> => ((await admin.get('/api/connectors')).body as ConnectorDto[])[0]!;
const add = async (): Promise<string> => ((await admin.post('/api/connectors', { type: 'mcp', name: 'erp', settings: { url: mcpUrl } })).body as { id: string }).id;
const begin = async (id: string): Promise<URL> => new URL(((await admin.post('/api/connectors/' + id + '/sign-in')).body as { url: string }).url);
/** Where the browser lands after the server sent it back, as the page reads it. */
const answer = async (client: Client, query: Record<string, string>): Promise<URLSearchParams> => {
  const res = await client.download(CALLBACK + '?' + new URLSearchParams(query).toString());
  expect(res.status).toBe(302);
  const to = new URL(String(res.headers.location), 'http://nodstep');
  expect(to.pathname + to.hash).toBe('/connectors');
  return to.searchParams;
};
const signIn = async (): Promise<string> => {
  const id = await add();
  const page = await begin(id);
  expect((await answer(admin, { code: 'good-code', state: page.searchParams.get('state')! })).get('signed_in')).toBe('erp');
  return id;
};

describe('signing in to an MCP server on its own sign-in page', () => {
  it('registers itself, sends the admin to the sign-in page, keeps the tokens and reads the actions', async () => {
    const id = await add();
    // Without a sign-in the server turns Nodstep away.
    expect((await list()).lastError).toBeTruthy();
    expect((await list()).signIn).toBeNull();

    const page = await begin(id);
    const redirectUri = config.APP_URL.replace(/\/$/, '') + CALLBACK;
    expect(page.origin + page.pathname).toBe(base + '/authorize');
    expect(page.searchParams.get('response_type')).toBe('code');
    expect(page.searchParams.get('client_id')).toBe('client-1');
    expect(page.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(page.searchParams.get('resource')).toBe(mcpUrl);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]).toMatchObject({ client_name: 'Nodstep', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });

    const landed = await answer(admin, { code: 'good-code', state: page.searchParams.get('state')! });
    expect(landed.get('signed_in')).toBe('erp');
    // The code was exchanged with the proof that this is the application that started the sign-in.
    expect(tokenRequests[0]!.get('code_verifier')).toBeTruthy();
    expect(tokenRequests[0]!.get('redirect_uri')).toBe(redirectUri);

    const connector = await list();
    expect(connector.lastError).toBeNull();
    expect(connector.signIn).toMatchObject({ by: 'admin@acme.test', renewsItself: true });
    expect(connector.actions.map((a) => a.name)).toEqual(['erp.whoami']);
    // The tokens never leave the server, and are not readable in the database.
    expect(JSON.stringify(connector)).not.toMatch(/at-1|rt-1/);
    const [row] = await db.select().from(connectors).where(eq(connectors.id, id));
    expect(row!.configEncrypted).not.toMatch(/at-1|rt-1/);

    const log = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).filter((e) => e.action === 'connector.signed_in');
    expect(log[0]!.detail).toMatchObject({ name: 'erp', signInService: base, renewsItself: true });
    expect(JSON.stringify(log)).not.toMatch(/at-1|rt-1/);

    // A workflow step now reaches the server as the person who signed in.
    const whoami = await findAction('erp.whoami');
    expect(await whoami!.call({}, WHO, {})).toMatchObject({ login: 'ada', token: 'at-1' });
  });

  it('renews the access token by itself: before it runs out, and when the server turns it down', async () => {
    lifetime = 30;
    const id = await signIn();
    // Thirty seconds is inside the margin: each call renews first, with the renewal token the last renewal gave.
    const last = issued;
    expect((await admin.post('/api/connectors/' + id + '/sync')).body).toEqual({ ok: true });
    expect(tokenRequests.at(-1)!.get('grant_type')).toBe('refresh_token');
    expect(tokenRequests.at(-1)!.get('refresh_token')).toBe('rt-' + last);
    expect(issued).toBe(last + 1);

    // A long-lived token that the server withdraws early: the call is refused once, renewed, and goes through.
    lifetime = 3600;
    await admin.post('/api/connectors/' + id + '/sync');
    const before = issued;
    valid.clear();
    const whoami = await findAction('erp.whoami');
    expect(await whoami!.call({}, WHO, {})).toMatchObject({ token: 'at-' + (before + 1) });
    expect((await list()).signIn).not.toBeNull();
  });

  it('says so when the sign-in has ended and cannot be renewed', async () => {
    const id = await signIn();
    valid.clear();
    refreshTokens.clear();
    const result = (await admin.post('/api/connectors/' + id + '/sync')).body as { ok: boolean; error?: string };
    expect(result.ok).toBe(false);
    expect(result.error).toBe('The sign-in for "erp" has ended. A system admin signs in again on the Connectors page.');
    const connector = await list();
    expect(connector.signIn).toBeNull();
    expect(connector.lastError).toBe(result.error);
    // A step says the same, rather than the server's bare refusal.
    const whoami = await findAction('erp.whoami');
    await expect(whoami!.call({}, WHO, {})).rejects.toThrow('has ended');

    // Signing in again puts it right, with the registration already made.
    const page = await begin(id);
    expect((await answer(admin, { code: 'good-code', state: page.searchParams.get('state')! })).get('signed_in')).toBe('erp');
    expect(registrations).toHaveLength(1);
    expect((await list()).lastError).toBeNull();
  });

  it('keeps an idle sign-in alive by renewing it once a day', async () => {
    await signIn();
    const last = issued;
    // Just signed in: nothing to do yet.
    expect(await keepSignInsAlive()).toEqual({ renewed: [], ended: [], failed: [] });
    expect(issued).toBe(last);

    // A day on, with nothing having called the server: renewed with the last renewal token.
    const dayLater = Date.now() + KEEP_SIGNED_IN_MS + 1000;
    expect(await keepSignInsAlive(dayLater)).toEqual({ renewed: ['erp'], ended: [], failed: [] });
    expect(tokenRequests.at(-1)!.get('grant_type')).toBe('refresh_token');
    expect(tokenRequests.at(-1)!.get('refresh_token')).toBe('rt-' + last);
    expect(issued).toBe(last + 1);
    // The calls go on with the new tokens.
    const whoami = await findAction('erp.whoami');
    expect(await whoami!.call({}, WHO, {})).toMatchObject({ token: 'at-' + (last + 1) });
    expect((await list()).signIn).not.toBeNull();
  });

  it('stays signed in while the sign-in service is down, and says so when it refuses to renew', async () => {
    await signIn();
    const dayLater = Date.now() + KEEP_SIGNED_IN_MS + 1000;

    // A proxy error is not a refusal: the sign-in stays, and is tried again on the next run.
    tokenDown = true;
    const down = await keepSignInsAlive(dayLater);
    expect(down.renewed).toEqual([]);
    expect(down.ended).toEqual([]);
    expect(down.failed).toHaveLength(1);
    expect(down.failed[0]).toMatch(/^erp \(HTTP 502/);
    let connector = await list();
    expect(connector.signIn).not.toBeNull();
    expect(connector.lastError).toBeNull();

    // The service refuses the renewal token: the sign-in ends now, rather than at the next step.
    tokenDown = false;
    refreshTokens.clear();
    expect(await keepSignInsAlive(dayLater)).toEqual({ renewed: [], ended: ['erp'], failed: [] });
    connector = await list();
    expect(connector.signIn).toBeNull();
    expect(connector.lastError).toBe('The sign-in for "erp" has ended. A system admin signs in again on the Connectors page.');
  });

  it('refuses an answer that does not belong to a sign-in started here', async () => {
    const id = await add();
    const page = await begin(id);
    const state = page.searchParams.get('state')!;
    expect((await answer(admin, { code: 'good-code', state: id + '.guessed' })).get('sign_in_failed')).toContain('not started here');
    expect((await answer(admin, { code: 'good-code', state: 'nonsense' })).get('sign_in_failed')).toContain('not started here');
    // Only a system admin finishes it.
    expect((await answer(mei, { code: 'good-code', state })).get('sign_in_failed')).toBeTruthy();
    expect((await list()).signIn).toBeNull();

    // Cancelled on the sign-in page: said plainly, and the same answer cannot be used again.
    expect((await answer(admin, { error: 'access_denied', state })).get('sign_in_failed')).toContain('cancelled or refused');
    expect((await answer(admin, { code: 'good-code', state })).get('sign_in_failed')).toContain('not started here');
    expect(tokenRequests).toHaveLength(0);

    // A code the sign-in service does not know.
    const again = await begin(id);
    expect((await answer(admin, { code: 'stolen', state: again.searchParams.get('state')! })).get('sign_in_failed')).toContain('did not accept the sign-in');
    expect((await list()).signIn).toBeNull();
  });

  it('only a system admin starts a sign-in, and a server without a sign-in page is said to need a key', async () => {
    const id = await add();
    expect((await mei.post('/api/connectors/' + id + '/sign-in')).status).toBe(403);

    offerRegistration = false;
    const noRegistration = await admin.post('/api/connectors/' + id + '/sign-in');
    expect(noRegistration.status).toBe(400);
    expect((noRegistration.body as { error: string }).error).toContain('does not let Nodstep register itself');

    offerSignIn = false;
    const none = await admin.post('/api/connectors/' + id + '/sign-in');
    expect(none.status).toBe(400);
    expect((none.body as { error: string }).error).toContain('does not offer a sign-in page');
  });

  it('a key pasted afterwards replaces the sign-in', async () => {
    const id = await signIn();
    valid.add('pasted');
    await admin.patch('/api/connectors/' + id, { secrets: { headers: { Authorization: 'Bearer pasted' } } });
    const connector = await list();
    expect(connector.signIn).toBeNull();
    expect(connector.secretHeaders).toEqual(['Authorization']);
    const whoami = await findAction('erp.whoami');
    expect(await whoami!.call({}, WHO, {})).toMatchObject({ token: 'pasted' });
  });

  it('forgets the sign-in when the address changes, and signs in again at the new one', async () => {
    const id = await signIn();
    expect((await list()).signIn).not.toBeNull();
    const moved = mcpUrl + '?site=2';

    // The sign-in was for the old address: it goes, and nothing of it is sent to the new one.
    expect((await admin.call('PATCH', '/api/connectors/' + id, { settings: { url: moved } })).status).toBe(200);
    let erp = await list();
    expect(erp).toMatchObject({ settings: { url: moved }, signIn: null });
    expect(erp.lastError).toBe(new URL(base).host + ' did not accept the credentials Nodstep has for it (it said 401). Sign in again or replace the credentials on the Connectors page.');
    const audit = (await admin.get('/api/audit-log')).body as AuditEntryDto[];
    expect(audit.find((e) => e.action === 'connector.updated')!.detail).toMatchObject({ signInRemoved: true });

    const again = await begin(id);
    expect((await answer(admin, { code: 'good-code', state: again.searchParams.get('state')! })).get('signed_in')).toBe('erp');
    erp = await list();
    expect(erp.lastError).toBeNull();
    expect(erp.signIn).not.toBeNull();
    expect(erp.actions.map((a) => a.name)).toEqual(['erp.whoami']);
  });

  it('uses a client ID and secret registered by hand where the service does not let Nodstep register itself', async () => {
    offerRegistration = false;
    const id = await add();
    const refused = await admin.post('/api/connectors/' + id + '/sign-in');
    expect(refused.status).toBe(400);
    expect((refused.body as { error: string }).error).toContain('enter its client ID and secret under Edit');
    const returnAddress = (await admin.get('/api/connectors/oauth/return-address')).body as { url: string };
    expect(returnAddress.url).toBe(config.APP_URL.replace(/\/$/, '') + CALLBACK);
    expect((await mei.get('/api/connectors/oauth/return-address')).status).toBe(403);

    expect((await admin.patch('/api/connectors/' + id, { oauthClient: { clientId: 'by-hand', clientSecret: 'shh' } })).status).toBe(200);
    let connector = await list();
    expect(connector.oauthClient).toEqual({ clientId: 'by-hand', hasSecret: true });
    expect(JSON.stringify(connector)).not.toContain('shh');
    const [row] = await db.select().from(connectors).where(eq(connectors.id, id));
    expect(row!.configEncrypted).not.toContain('shh');
    expect(JSON.stringify((await admin.get('/api/audit-log')).body)).not.toContain('shh');

    const page = await begin(id);
    expect(page.searchParams.get('client_id')).toBe('by-hand');
    expect((await answer(admin, { code: 'good-code', state: page.searchParams.get('state')! })).get('signed_in')).toBe('erp');
    expect(registrations).toHaveLength(0);
    expect(tokenRequests[0]!.get('client_secret')).toBe('shh');
    connector = await list();
    expect(connector.signIn).toMatchObject({ renewsItself: true });
    expect(connector.oauthClient).toEqual({ clientId: 'by-hand', hasSecret: true });

    // Renewing shows the secret too.
    valid.clear();
    const whoami = await findAction('erp.whoami');
    expect(await whoami!.call({}, WHO, {})).toMatchObject({ token: 'at-2' });
    expect(tokenRequests.at(-1)!.get('client_secret')).toBe('shh');

    // The same client ID without a new secret keeps the stored one, and the sign-in.
    await admin.patch('/api/connectors/' + id, { oauthClient: { clientId: 'by-hand' } });
    expect((await list()).signIn).not.toBeNull();
    expect((await list()).oauthClient).toEqual({ clientId: 'by-hand', hasSecret: true });

    // Another client ends the sign-in made with the old one.
    await admin.patch('/api/connectors/' + id, { oauthClient: { clientId: 'other', clientSecret: 'x' } });
    expect((await list()).signIn).toBeNull();
    expect((await list()).oauthClient).toEqual({ clientId: 'other', hasSecret: true });

    // Removed: the service again says it needs one.
    await admin.patch('/api/connectors/' + id, { oauthClient: null });
    expect((await list()).oauthClient).toBeNull();
    expect((await admin.post('/api/connectors/' + id + '/sign-in')).status).toBe(400);
  });

  it('takes the client when the connector is added, and keeps it when a key is pasted', async () => {
    offerRegistration = false;
    const created = await admin.post('/api/connectors', { type: 'mcp', name: 'erp', settings: { url: mcpUrl }, oauthClient: { clientId: 'by-hand', clientSecret: 'shh' } });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    expect((await list()).oauthClient).toEqual({ clientId: 'by-hand', hasSecret: true });
    await admin.patch('/api/connectors/' + id, { secrets: { headers: { Authorization: 'Bearer pasted' } } });
    expect((await list()).oauthClient).toEqual({ clientId: 'by-hand', hasSecret: true });
    // Moving to another server forgets it: it was registered at the old server's sign-in service.
    await admin.patch('/api/connectors/' + id, { settings: { url: 'http://localhost:1/mcp' } });
    expect((await list()).oauthClient).toBeNull();
    // An HTTP connector has no sign-in page.
    expect((await admin.post('/api/connectors', { type: 'http', name: 'rest', settings: { baseUrl: mcpUrl, actions: [{ name: 'a', method: 'GET', path: '/a' }] }, oauthClient: { clientId: 'x' } })).status).toBe(400);
  });
});
