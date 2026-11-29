import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, gt } from 'drizzle-orm';
import { mergePermissions, type Permissions, type UserDto } from '@nodstep/shared';
import { audit } from '../audit';
import { config } from '../config';
import { db, type DbOrTx } from '../db/client';
import { sessions } from '../db/schema';
import { HttpError } from '../errors';
import { isUsable, loadUser, loadUserPermissions } from '../services/users';
import { hashToken, newToken } from './tokens';

export const SESSION_COOKIE = 'nodstep_session';
/**
 * The name over https. With the __Host- prefix a browser takes the cookie only
 * from this exact host, over https, for the whole site, so a page on another
 * address of the same site cannot set a session cookie of its own choosing.
 */
export const SECURE_SESSION_COOKIE = '__Host-nodstep_session';

/** Whether the browser reaches Nodstep over https: the request says so, or the web address does. */
const overHttps = (req: FastifyRequest): boolean => req.protocol === 'https' || config.APP_URL.startsWith('https://');

/** The session token a request carries. Over https only the prefixed cookie counts. */
export const sessionTokenOf = (req: FastifyRequest): string | undefined => req.cookies[overHttps(req) ? SECURE_SESSION_COOKIE : SESSION_COOKIE];

export type SignInMethod = 'link' | 'setup' | 'password';

export interface AuthContext {
  user: UserDto;
  permissions: Permissions;
  sessionId: string;
  /** How this session was signed in. Absent when acting outside a web session. */
  method?: SignInMethod;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export async function createSession(dbOrTx: DbOrTx, userId: string, method: SignInMethod = 'link'): Promise<string> {
  const token = newToken();
  await dbOrTx.insert(sessions).values({
    userId,
    method,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + config.SESSION_DAYS * 86_400_000),
  });
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  const secure = overHttps(reply.request);
  reply.setCookie(secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: config.SESSION_DAYS * 86_400,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  if (overHttps(reply.request)) reply.clearCookie(SECURE_SESSION_COOKIE, { path: '/', secure: true });
}

/** Resolve the session cookie to a user. Disabled or expired accounts get nothing. */
export async function resolveSession(token: string | undefined): Promise<AuthContext | null> {
  if (!token) return null;
  const [session] = await db
    .select({ id: sessions.id, userId: sessions.userId, method: sessions.method })
    .from(sessions)
    .where(and(eq(sessions.tokenHash, hashToken(token)), gt(sessions.expiresAt, new Date())));
  if (!session) return null;
  const user = await loadUser(db, session.userId);
  if (!user || !isUsable(user)) return null;
  const permissions = mergePermissions(await loadUserPermissions(db, user.id));
  return { user, permissions, sessionId: session.id, method: session.method };
}

/** The permissions of a user who is acting outside a web session, for example by email. */
export async function authForUser(userId: string): Promise<AuthContext | null> {
  const user = await loadUser(db, userId);
  if (!user || !isUsable(user)) return null;
  return { user, permissions: mergePermissions(await loadUserPermissions(db, user.id)), sessionId: '' };
}

export function requireUser(req: FastifyRequest): AuthContext {
  if (!req.auth) throw new HttpError(401, 'Sign in to continue.');
  return req.auth;
}

/** Guard for system administration. A failed check is written to the audit log. */
export async function requireSystemAdmin(req: FastifyRequest): Promise<AuthContext> {
  const auth = requireUser(req);
  if (!auth.permissions.system.admin) {
    await audit(db, {
      actor: auth.user,
      action: 'permission.denied',
      detail: { required: 'system.admin', method: req.method, path: req.url },
    });
    throw new HttpError(403, 'Only a system admin can do this.');
  }
  return auth;
}
