import { AsyncResource } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { fieldName } from '@nodstep/shared';
import { resolveSession, sessionTokenOf } from './auth/session';
import { baseConfig, config, isTest } from './config';
import { HttpError } from './errors';
import { adminRoutes } from './routes/admin';
import { authRoutes } from './routes/auth';
import { connectorRoutes } from './routes/connectors';
import { creatorRoutes } from './routes/creator';
import { ruleRoutes } from './routes/rules';
import { emailSettingsRoutes } from './routes/email-settings';
import { settingsRoutes } from './routes/settings';
import { channelRoutes } from './routes/channels';
import { channelSettingsRoutes } from './routes/channel-settings';
import { chatRoutes } from './routes/chat';
import { mailboxRoutes } from './routes/mailboxes';
import { triggerRoutes } from './routes/triggers';
import { workRoutes } from './routes/work';
import { ensureSettings } from './services/settings';
import { isMultiTenant, runInTenant, tenantForHost } from './tenancy';

declare module 'fastify' {
  interface FastifyRequest {
    /** Keeps a request inside its company's context. Null when one company is hosted. */
    tenantScope: AsyncResource | null;
  }
}

/**
 * TRUST_PROXY: a number of hops, or a list of addresses and ranges. Unset: trust no proxy.
 * "true" counts as one proxy: trusting every address a client lists would let anyone pass
 * as any address, and get around the limits on signing in.
 */
export function proxyTrust(value: string | undefined): boolean | string[] | ((address: string, hop: number) => boolean) {
  if (!value || value === 'false') return false;
  if (value === 'true') value = '1';
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return (_address, hop) => hop < hops;
  }
  return value.split(',').map((v) => v.trim()).filter(Boolean);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Calls from other systems: they prove who they are with a signature or a token, never the session cookie. */
const FROM_OTHER_SYSTEMS = [/^\/api\/events\/[^/]+$/, /^\/api\/channels\/[^/]+\/hooks\/[^/]+$/, /^\/api\/slack\/(events|interactions)$/];

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Whether a request comes from one of Nodstep's own pages. A browser names
 * the page's origin on every such request; a program that is not a browser
 * names none, and has no session cookie of a person to misuse.
 */
export function fromOwnPage(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    let page: URL;
    try {
      page = new URL(origin);
    } catch {
      return false;
    }
    const host = page.host.toLowerCase();
    let app: URL | null = null;
    try {
      app = new URL(config.APP_URL);
    } catch {
      // No usable address set yet: the address the request came to is enough.
    }
    const atApp = app?.host.toLowerCase() === host;
    if (!atApp && req.host.toLowerCase() !== host) return false;
    // A page loaded over plain http can be changed by anyone on the network between, so where
    // Nodstep is served over https, a page at the same name over http is not one of its own.
    const served = (atApp && app!.protocol === 'https:') || req.protocol === 'https';
    return !(served && page.protocol === 'http:');
  }
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'same-origin' || site === 'none';
}

export async function buildApp(): Promise<FastifyInstance> {
  // The log is written through process.stdout, like console.log, so that lines
  // keep their order: the setup code is printed after "Server listening".
  const app = Fastify({ logger: isTest ? false : { stream: process.stdout }, trustProxy: proxyTrust(baseConfig.TRUST_PROXY) });

  await app.register(cookie);
  // Limits apply only to routes that opt in (sign-in and setup).
  await app.register(rateLimit, { global: false, max: isTest ? 10_000 : 100 });

  // Several companies: the address a request arrives on says whose it is.
  // Everything the request does then runs in that company's context.
  app.decorateRequest('tenantScope', null);
  app.addHook('onRequest', (req, reply, done) => {
    if (!isMultiTenant() || req.url === '/api/health') return done();
    const tenant = tenantForHost(req.host);
    if (!tenant) {
      // The web UI's own files are the same for everyone; data is not served.
      if (!req.url.startsWith('/api/')) return done();
      void reply.code(404).send({ error: 'No company is hosted at this address.' });
      return;
    }
    runInTenant(tenant, () => {
      req.tenantScope = new AsyncResource('nodstep-tenant-request');
      done();
    });
  });
  // Reading the request body can drop the async context. Enter it again before any handler runs.
  app.addHook('preValidation', (req, _reply, done) => {
    if (req.tenantScope) req.tenantScope.runInAsyncScope(done);
    else done();
  });
  app.addHook('onResponse', (req, _reply, done) => {
    req.tenantScope?.emitDestroy();
    done();
  });

  // A change made with the session cookie must come from Nodstep's own pages. SameSite=Lax keeps
  // other sites' forms out, but not pages on a sibling address of the same site.
  app.addHook('preHandler', async (req, reply) => {
    if (SAFE_METHODS.has(req.method) || !req.url.startsWith('/api/')) return;
    if (FROM_OTHER_SYSTEMS.some((p) => p.test(req.url.split('?')[0]!))) return;
    if (!fromOwnPage(req)) {
      return reply.code(403).send({ error: 'This request did not come from a Nodstep page, so it was refused. Open Nodstep at its own address and try again.' });
    }
  });

  // Headers that keep the pages from being framed by other sites and limit what a page may load.
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    // A file served for download sets its own, stricter policy.
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    if (req.protocol === 'https') reply.header('Strict-Transport-Security', 'max-age=31536000');
    return payload;
  });

  app.decorateRequest('auth', null);
  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/') || req.url === '/api/health') return;
    // Email settings saved in the web UI are kept current in memory.
    if (!isMultiTenant() || req.tenantScope) await ensureSettings();
    req.auth = await resolveSession(sessionTokenOf(req));
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ZodError) {
      const first = err.issues[0];
      // A written sentence names its field itself; a short built-in message gets the field's name in front, in words.
      const message = first?.message ?? 'Invalid request.';
      const field = [...(first?.path ?? [])].reverse().find((p): p is string => typeof p === 'string');
      const where = field && !/\.$/.test(message) ? fieldName(field) + ': ' : '';
      return reply.code(400).send({ error: where + message });
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (err as Error).message });
    }
    req.log.error({ err }, 'Unhandled error');
    return reply.code(500).send({ error: 'Something went wrong on the server.' });
  });

  // Docker's health check calls this every few seconds; logging each call would
  // push the setup code and everything else useful out of sight.
  app.get('/api/health', { logLevel: 'silent' }, async () => ({ ok: true }));
  await app.register(authRoutes);
  await app.register(adminRoutes);
  await app.register(workRoutes);
  await app.register(ruleRoutes);
  await app.register(creatorRoutes);
  await app.register(connectorRoutes);
  await app.register(triggerRoutes);
  await app.register(mailboxRoutes);
  await app.register(emailSettingsRoutes);
  await app.register(settingsRoutes);
  await app.register(channelSettingsRoutes);
  await app.register(channelRoutes);
  await app.register(chatRoutes);

  // In production the API also serves the built web UI.
  const webDist = baseConfig.WEB_DIST ? resolve(baseConfig.WEB_DIST) : null;
  const hasWeb = webDist !== null && existsSync(resolve(webDist, 'index.html'));
  if (hasWeb) await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) => {
    if (hasWeb && req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
    return reply.code(404).send({ error: 'Not found.' });
  });

  return app;
}
