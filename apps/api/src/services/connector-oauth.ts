/**
 * Signing in to an MCP server through its own sign-in page (OAuth 2.1, as the
 * MCP specification describes it), instead of pasting a key into a header.
 *
 * A system admin presses "Sign in at the server": Nodstep finds the
 * server's sign-in service, registers itself there, and sends the browser to
 * the sign-in page. The server sends the browser back with a code, which is
 * exchanged for tokens. From then on Nodstep acts at that server as the
 * person who signed in, and renews the access token by itself.
 *
 * Everything secret (the registration, the tokens, the half-finished sign-in)
 * lives in the connector's encrypted credentials, next to any headers.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  selectResourceURL,
  startAuthorization,
  type OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthError, ServerError, TemporarilyUnavailableError, TooManyRequestsError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { McpSettingsSchema } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { db } from '../db/client';
import { connectorUserCredentials, connectors } from '../db/schema';
import { StepError } from '../engine/types';
import { HttpError } from '../errors';
import { appUrl } from '../gateway/outbound';
import { remoteConnector, type RemoteConnector } from '../actions/remote';
import type { ActionIdentity } from '../actions/connector';
import { guardedFetch } from './guarded-fetch';
import { decryptSecrets, encryptSecrets } from './secrets';

type ConnectorRow = typeof connectors.$inferSelect;

export const OAUTH_CALLBACK_PATH = '/api/connectors/oauth/callback';
/** How long a started sign-in may take before the answer is refused. */
const PENDING_MS = 10 * 60_000;
/** Renew an access token this long before it runs out, so a call never starts with a dying one. */
const RENEW_EARLY_MS = 60_000;
/**
 * Renew a sign-in that has not been renewed for this long, even when nothing
 * has called the server. Sign-in services end a sign-in whose renewal token
 * goes unused for a while (from 7 days to months); a daily renewal keeps an
 * idle connector signed in.
 */
export const KEEP_SIGNED_IN_MS = 24 * 60 * 60_000;

export interface StoredOAuth {
  /** The sign-in service the MCP server points to. */
  authorizationServerUrl: string;
  metadata?: AuthorizationServerMetadata;
  /** What the tokens are for, where the server says so. */
  resource?: string;
  /** The address the registration was made for. A changed address needs a new registration. */
  redirectUri: string;
  /** Nodstep's registration at the sign-in service. */
  client: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  /** When the tokens were issued, to know when the access token runs out. */
  obtainedAt?: number;
  signedInBy?: string;
  /** A sign-in that has been started and not yet answered. */
  pending?: { state: string; codeVerifier: string; startedAt: number };
}

/**
 * An application a system admin registered by hand at the sign-in service,
 * for a service that does not let Nodstep register itself (Google,
 * Microsoft, Salesforce). Used in place of a registration of Nodstep's own.
 */
export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
}

/** What a connector's encrypted credentials hold. */
export interface StoredSecrets {
  headers?: Record<string, string>;
  oauth?: StoredOAuth;
  registeredClient?: RegisteredClient;
}

export const storedSecrets = (row: Pick<ConnectorRow, 'configEncrypted'>): StoredSecrets => decryptSecrets<StoredSecrets>(row.configEncrypted) ?? {};

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * The address-checked fetch, answering with Node's own Response. The MCP SDK
 * reads a sign-in service's error only from a Response it recognises; from
 * undici's it could not tell a refused renewal from a service that is down.
 */
const signInFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
  const res = await guardedFetch(input, init);
  const body = [101, 204, 205, 304].includes(res.status) ? null : await res.arrayBuffer();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: new Headers([...res.headers]) });
};

const signInEnded = (name: string): string =>
  'The sign-in for "' + name + '" has ended. A system admin signs in again on the Connectors page.';

/**
 * Start a sign-in: returns the address of the server's sign-in page, to send
 * the admin's browser to.
 */
export async function beginConnectorSignIn(connectorId: string): Promise<string> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type !== 'mcp') throw new HttpError(404, 'Connector not found.');
  const { url } = McpSettingsSchema.parse(connector.settings);
  const host = hostOf(url);

  let info;
  try {
    info = await discoverOAuthServerInfo(url, { fetchFn: signInFetch });
  } catch (err) {
    throw new HttpError(400, 'Could not ask ' + host + ' how to sign in: ' + (err instanceof Error ? err.message : String(err)));
  }
  const metadata = info.authorizationServerMetadata;
  if (!metadata) {
    throw new HttpError(400, host + ' does not offer a sign-in page. Give Nodstep a key or token instead, under Edit on the Connectors page.');
  }

  const redirectUri = appUrl(OAUTH_CALLBACK_PATH);
  const secrets = storedSecrets(connector);
  const known = secrets.oauth;
  const given = secrets.registeredClient;
  const sameRegistration =
    known !== undefined &&
    known.authorizationServerUrl === info.authorizationServerUrl &&
    known.redirectUri === redirectUri &&
    (given === undefined || known.client.client_id === given.clientId);

  // Ask for what the server says it needs, and for a token that can be renewed where that has to be asked for.
  const scopes = new Set(info.resourceMetadata?.scopes_supported ?? []);
  if (metadata.scopes_supported?.includes('offline_access')) scopes.add('offline_access');
  const scope = scopes.size ? [...scopes].join(' ') : undefined;

  // An application registered by hand comes first; otherwise Nodstep's own registration, made once.
  let client: OAuthClientInformationMixed | undefined = given
    ? { client_id: given.clientId, ...(given.clientSecret ? { client_secret: given.clientSecret } : {}) }
    : sameRegistration
      ? known.client
      : undefined;
  if (!client) {
    if (!metadata.registration_endpoint) {
      throw new HttpError(
        400,
        host +
          ' does not let Nodstep register itself. Register Nodstep there by hand, with ' +
          redirectUri +
          ' as the address to return to, and enter its client ID and secret under Edit on the Connectors page.',
      );
    }
    try {
      client = await registerClient(info.authorizationServerUrl, {
        fetchFn: signInFetch,
        metadata,
        scope,
        clientMetadata: {
          client_name: 'Nodstep',
          client_uri: appUrl('/'),
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      });
    } catch (err) {
      throw new HttpError(400, host + ' refused to register Nodstep: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  let resource: URL | undefined;
  try {
    resource = await selectResourceURL(url, {} as OAuthClientProvider, info.resourceMetadata);
  } catch (err) {
    throw new HttpError(400, 'The sign-in service of ' + host + ' is set up for another address: ' + (err instanceof Error ? err.message : String(err)));
  }

  // The connector's id is in the state, so the answer finds its connector; the random part proves the answer is to this request.
  const state = connectorId + '.' + randomBytes(24).toString('base64url');
  const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, { metadata, clientInformation: client, redirectUrl: redirectUri, scope, state, resource });
  // Google gives a token that can be renewed only when asked this way, and only on a consent the person has just given.
  if (new URL(info.authorizationServerUrl).hostname === 'accounts.google.com') {
    authorizationUrl.searchParams.set('access_type', 'offline');
    authorizationUrl.searchParams.set('prompt', 'consent');
  }

  const oauth: StoredOAuth = {
    authorizationServerUrl: info.authorizationServerUrl,
    metadata,
    resource: resource?.href,
    redirectUri,
    client,
    // What works now keeps working until the new sign-in is finished.
    ...(sameRegistration ? { tokens: known.tokens, obtainedAt: known.obtainedAt, signedInBy: known.signedInBy } : {}),
    pending: { state, codeVerifier, startedAt: Date.now() },
  };
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets({ ...secrets, oauth } satisfies StoredSecrets) })
    .where(eq(connectors.id, connectorId));
  return authorizationUrl.href;
}

/**
 * The server sent the browser back. Exchange the code for tokens and keep
 * them. Returns the connector, so its actions can be read.
 */
export async function finishConnectorSignIn(actor: Actor, answer: { state?: string; code?: string; error?: string; error_description?: string }): Promise<{ id: string; name: string }> {
  const expired = new HttpError(400, 'That sign-in was not started here, or took too long. Press Sign in at the server again.');
  const connectorId = answer.state?.split('.')[0] ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(connectorId)) throw expired;
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type !== 'mcp') throw expired;
  const secrets = storedSecrets(connector);
  const oauth = secrets.oauth;
  const pending = oauth?.pending;
  const given = Buffer.from(answer.state ?? '');
  const wanted = Buffer.from(pending?.state ?? '');
  if (!oauth || !pending || given.length !== wanted.length || !timingSafeEqual(given, wanted) || Date.now() - pending.startedAt > PENDING_MS) throw expired;

  // Answered once: whatever happens next, this sign-in cannot be answered again.
  const { pending: _answered, ...settled } = oauth;
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: settled } satisfies StoredSecrets) })
    .where(eq(connectors.id, connectorId));

  const host = hostOf(oauth.authorizationServerUrl);
  if (answer.error || !answer.code) {
    const why = answer.error === 'access_denied' ? 'the sign-in was cancelled or refused' : answer.error_description || answer.error || 'no code came back';
    throw new HttpError(400, 'Signing in at ' + host + ' was not completed: ' + why + '.');
  }

  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(oauth.authorizationServerUrl, {
      fetchFn: signInFetch,
      metadata: oauth.metadata,
      clientInformation: oauth.client,
      authorizationCode: answer.code,
      codeVerifier: pending.codeVerifier,
      redirectUri: oauth.redirectUri,
      resource: oauth.resource ? new URL(oauth.resource) : undefined,
    });
  } catch (err) {
    throw new HttpError(400, host + ' did not accept the sign-in: ' + (err instanceof Error ? err.message : String(err)));
  }

  // The sign-in replaces any key in a header: one way of signing in at a time. The application registered by hand stays.
  const next: StoredSecrets = { oauth: { ...settled, tokens, obtainedAt: Date.now(), signedInBy: actor.email }, ...(secrets.registeredClient ? { registeredClient: secrets.registeredClient } : {}) };
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets(next), lastError: null })
    .where(eq(connectors.id, connectorId));
  await audit(db, {
    actor,
    action: 'connector.signed_in',
    object: 'connector:' + connectorId,
    detail: { name: connector.name, signInService: oauth.authorizationServerUrl, renewsItself: Boolean(tokens.refresh_token), replacedHeaders: Object.keys(secrets.headers ?? {}) },
  });
  return { id: connectorId, name: connector.name };
}

/**
 * The access token to use now. It is renewed first when it is about to run
 * out, when `refused` is the token the server has just turned down, or when
 * `renewedBefore` is given and the tokens are older than that time. One
 * renewal at a time per connector: the web server and the worker would
 * otherwise both spend the same renewal token, and one would be signed out.
 */
async function accessToken(connectorId: string, name: string, when: { refused?: string; renewedBefore?: number } = {}): Promise<string> {
  const result = await db.transaction(async (tx): Promise<{ token: string } | { ended: true }> => {
    const [row] = await tx.select().from(connectors).where(eq(connectors.id, connectorId)).for('update');
    const secrets = row ? storedSecrets(row) : {};
    const oauth = secrets.oauth;
    if (!row || !oauth?.tokens) return { ended: true };
    const { tokens } = oauth;
    const runsOutAt = tokens.expires_in !== undefined && oauth.obtainedAt !== undefined ? oauth.obtainedAt + tokens.expires_in * 1000 : null;
    const renew =
      when.refused !== undefined
        ? tokens.access_token === when.refused
        : (runsOutAt !== null && runsOutAt - Date.now() < RENEW_EARLY_MS) ||
          // Kept signed in only where there is a renewal token: without one the sign-in lasts as long as its access token.
          (when.renewedBefore !== undefined && Boolean(tokens.refresh_token) && (oauth.obtainedAt ?? 0) < when.renewedBefore);
    if (!renew) return { token: tokens.access_token };

    const end = async (): Promise<{ ended: true }> => {
      const { tokens: _gone, obtainedAt: _at, ...rest } = oauth;
      await tx
        .update(connectors)
        .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: rest } satisfies StoredSecrets), lastError: signInEnded(name) })
        .where(eq(connectors.id, connectorId));
      return { ended: true };
    };
    if (!tokens.refresh_token) return end();
    let renewed: OAuthTokens;
    try {
      renewed = await refreshAuthorization(oauth.authorizationServerUrl, {
        fetchFn: signInFetch,
        metadata: oauth.metadata,
        clientInformation: oauth.client,
        refreshToken: tokens.refresh_token,
        resource: oauth.resource ? new URL(oauth.resource) : undefined,
      });
    } catch (err) {
      // The sign-in service said no: the sign-in is over. Anything else (it is down, busy, a proxy error, the network) may pass.
      if (err instanceof OAuthError && !(err instanceof ServerError || err instanceof TemporarilyUnavailableError || err instanceof TooManyRequestsError)) return end();
      throw err;
    }
    const kept: OAuthTokens = { ...renewed, refresh_token: renewed.refresh_token ?? tokens.refresh_token };
    await tx
      .update(connectors)
      .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: { ...oauth, tokens: kept, obtainedAt: Date.now() } } satisfies StoredSecrets) })
      .where(eq(connectors.id, connectorId));
    return { token: kept.access_token };
  });
  // Trying again would not help: a person has to sign in.
  if ('ended' in result) throw new StepError(signInEnded(name));
  return result.token;
}

/**
 * Keep idle sign-ins alive: renew each connector's sign-in that has not been
 * renewed for a day, whether or not anything has called its server. Run by
 * the worker. A sign-in the service refuses to renew ends here, as it would
 * on the next call, so the Connectors page says so before a step fails. A
 * service that cannot be reached is tried again on the next run.
 */
export async function keepSignInsAlive(now = Date.now()): Promise<{ renewed: string[]; ended: string[]; failed: string[] }> {
  const outcome = { renewed: [] as string[], ended: [] as string[], failed: [] as string[] };
  const renewedBefore = now - KEEP_SIGNED_IN_MS;
  for (const row of await db.select().from(connectors).where(eq(connectors.type, 'mcp'))) {
    const oauth = storedSecrets(row).oauth;
    if (!oauth?.tokens?.refresh_token || (oauth.obtainedAt ?? 0) >= renewedBefore) continue;
    try {
      await accessToken(row.id, row.name, { renewedBefore });
      outcome.renewed.push(row.name);
    } catch (err) {
      // Only the sign-in ending counts as ended: a blocked address, for one, is also a StepError.
      if (err instanceof StepError && err.message === signInEnded(row.name)) outcome.ended.push(row.name);
      else outcome.failed.push(row.name + ' (' + (err instanceof Error ? err.message : String(err)) + ')');
    }
  }
  return outcome;
}

/* ---------- A person's own credentials ---------- */

/** The person a call is made for: the requester of the job, or the approver the step acts as. */
export interface Requester {
  userId: string;
  name: string;
  /** Set when the step acts as the person who approved this approval step (its name): their own key only. */
  approverOf?: string;
}

/** The person whose key a call of the step uses: the approver it acts as, otherwise the requester. */
export function personFor(identity: ActionIdentity): Requester {
  const by = identity.actingFor;
  return by ? { userId: by.userId, name: by.name, approverOf: by.approverOf } : { userId: identity.userId, name: identity.name };
}

/** Whose credentials a call used: the requester's own, the approver's own, or the connector's shared ones. */
export type ActedAs = 'requester' | 'approver' | 'shared';

/** What a person's own credentials hold, encrypted. */
export interface StoredUserSecrets {
  headers: Record<string, string>;
}

/** The requester's own headers for this connector, if a system admin gave them some. */
export async function requesterHeaders(connectorId: string, userId: string): Promise<Record<string, string> | null> {
  const [row] = await db
    .select({ configEncrypted: connectorUserCredentials.configEncrypted })
    .from(connectorUserCredentials)
    .where(and(eq(connectorUserCredentials.connectorId, connectorId), eq(connectorUserCredentials.userId, userId)));
  const headers = row ? decryptSecrets<StoredUserSecrets>(row.configEncrypted)?.headers : undefined;
  return headers && Object.keys(headers).length ? headers : null;
}

/** Why a call is refused for a requester with no key of their own, where the connector needs one. */
const noOwnKey = (requester: Requester, name: string): string =>
  requester.name +
  ' has no key of their own for "' +
  name +
  '", and this system acts only with each person\'s own key. A system admin can add one under People\'s own keys on the Connectors page.';

/** Why a call is refused when the step acts as an approver who has no key of their own. Never the shared account instead: it would hide who approved. */
const noApproverKey = (approver: Requester, name: string): string =>
  'This step acts as ' +
  approver.name +
  ', who approved "' +
  approver.approverOf +
  '", but they have no key of their own for "' +
  name +
  '". The shared account is not used in their place. A system admin can add one under People\'s own keys on the Connectors page; then try the job again.';

type CallableRow = Pick<ConnectorRow, 'id' | 'name' | 'type' | 'settings' | 'configEncrypted' | 'userCredentials'>;

/**
 * The connector, ready to call for this requester. With a key of their own
 * the call uses only that key, so the other system records them as the one
 * who acted and applies their permissions; the shared credentials are never
 * added to it, and are never tried instead when it is refused. Without one,
 * the shared credentials, unless the connector asks for each person's own key.
 */
export async function connectorFor(row: CallableRow, requester: Requester): Promise<{ actedAs: ActedAs; client: RemoteConnector }> {
  const own = await requesterHeaders(row.id, requester.userId);
  if (own) return { actedAs: requester.approverOf ? 'approver' : 'requester', client: remoteConnector(row.type, row.settings, { headers: own }, { keyOf: requester.name }) };
  if (requester.approverOf) throw new StepError(noApproverKey(requester, row.name));
  if (row.userCredentials === 'required') throw new StepError(noOwnKey(requester, row.name));
  return { actedAs: 'shared', client: connectorClient(row) };
}

/**
 * The headers that sign a request in to this connector's own server: the
 * requester's own key where they have one, otherwise the connector's stored
 * credentials or the access token of its sign-in. Only for that server: a
 * download from any other host gets none of them.
 */
export async function signInHeaders(
  row: Pick<ConnectorRow, 'id' | 'name' | 'type' | 'configEncrypted' | 'userCredentials'>,
  requester?: Requester,
): Promise<Record<string, string>> {
  if (requester) {
    const own = await requesterHeaders(row.id, requester.userId);
    if (own) return own;
    if (requester.approverOf) throw new StepError(noApproverKey(requester, row.name));
    if (row.userCredentials === 'required') throw new StepError(noOwnKey(requester, row.name));
  }
  const secrets = storedSecrets(row);
  const headers = { ...(secrets.headers ?? {}) };
  if (row.type === 'mcp' && secrets.oauth?.tokens) headers.Authorization = 'Bearer ' + (await accessToken(row.id, row.name));
  return headers;
}

const refusedToken = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 401;

/**
 * The connector, ready to call, whichever way it signs in. With a sign-in
 * the access token is added to each request and renewed when needed; a
 * request the server turns down is tried once more with a renewed token.
 */
export function connectorClient(row: Pick<ConnectorRow, 'id' | 'name' | 'type' | 'settings' | 'configEncrypted'>): RemoteConnector {
  const secrets = storedSecrets(row);
  const headers = secrets.headers ?? {};
  if (row.type !== 'mcp' || !secrets.oauth) return remoteConnector(row.type, row.settings, { headers });
  // Signed in before, and not any more: say so, rather than let the server answer "no token".
  if (!secrets.oauth.tokens && Object.keys(headers).length === 0 && !secrets.oauth.pending) {
    const ended = async (): Promise<never> => {
      throw new StepError(signInEnded(row.name));
    };
    return { listActions: ended, call: ended };
  }
  if (!secrets.oauth.tokens) return remoteConnector(row.type, row.settings, { headers });

  const run = async <T>(use: (connector: RemoteConnector) => Promise<T>): Promise<T> => {
    const withToken = (token: string): RemoteConnector => remoteConnector(row.type, row.settings, { headers: { ...headers, Authorization: 'Bearer ' + token } });
    const token = await accessToken(row.id, row.name);
    try {
      return await use(withToken(token));
    } catch (err) {
      if (!refusedToken(err)) throw err;
      return use(withToken(await accessToken(row.id, row.name, { refused: token })));
    }
  };
  return {
    listActions: () => run((c) => c.listActions()),
    call: (action, params, options) => run((c) => c.call(action, params, options)),
  };
}
