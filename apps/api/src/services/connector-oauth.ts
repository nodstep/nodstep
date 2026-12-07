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
 *
 * Where a system admin allows it, each person can also sign in themselves,
 * from their account page. Their sign-in is kept in their own credentials for
 * the connector, renewed the same way, and used for the jobs they request.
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
import { connectorUserCredentials, connectors, users } from '../db/schema';
import { StepError } from '../engine/types';
import { HttpError } from '../errors';
import { appUrl } from '../gateway/outbound';
import { remoteConnector, type RemoteConnector, type RemoteOptions } from '../actions/remote';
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
  /** When the sign-in ended because it could not be renewed. A person's calls then stop until they sign in again. */
  endedAt?: number;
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
  /**
   * The sign-in service the application was first used at. The connector's server says where
   * its sign-in service is, and could later name another: the application and its secret go
   * to this one only. Set at the first sign-in; giving the application again clears it.
   */
  signInService?: string;
}

/** What a connector's encrypted credentials hold. */
export interface StoredSecrets {
  headers?: Record<string, string>;
  oauth?: StoredOAuth;
  registeredClient?: RegisteredClient;
}

export const storedSecrets = (row: Pick<ConnectorRow, 'configEncrypted'>): StoredSecrets => decryptSecrets<StoredSecrets>(row.configEncrypted) ?? {};

/** How long one call to a sign-in service may take. */
const SIGN_IN_TIMEOUT_MS = 30_000;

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
  // A sign-in service that never answers must not hold a sign-in, or a renewal and the row it has locked, for good.
  const limit = AbortSignal.timeout(SIGN_IN_TIMEOUT_MS);
  const res = await guardedFetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
  const body = [101, 204, 205, 304].includes(res.status) ? null : await res.arrayBuffer();
  return new Response(body, { status: res.status, statusText: res.statusText, headers: new Headers([...res.headers]) });
};

const signInEnded = (name: string): string =>
  'The sign-in for "' + name + '" has ended. A system admin signs in again on the Connectors page.';

/** A person's own sign-in ended: they sign in again themselves. Their calls stop meanwhile, never using the shared account. */
const personSignInEnded = (person: string, name: string): string =>
  'The sign-in of ' + person + ' for "' + name + '" has ended. They sign in again on their account page.';

/** Same sign-in service and return address, with the client that would be used: what was stored for it still holds. */
const sameRegistration = (known: StoredOAuth | undefined, next: StoredOAuth): boolean =>
  known !== undefined &&
  known.authorizationServerUrl === next.authorizationServerUrl &&
  known.redirectUri === next.redirectUri &&
  known.client.client_id === next.client.client_id;

/**
 * Find the server's sign-in service, register Nodstep there unless a
 * registration can be used again, and make the address of the sign-in page.
 * `known` are sign-ins made before at this server, whose registration may
 * still serve. Returns the sign-in to store, waiting for its answer.
 */
async function startSignIn(connector: ConnectorRow, known: (StoredOAuth | undefined)[], state: string, forPerson: boolean): Promise<{ oauth: StoredOAuth; url: string }> {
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
    throw new HttpError(
      400,
      host + ' does not offer a sign-in page. ' + (forPerson ? 'A system admin can give you a key of your own instead.' : 'Give Nodstep a key or token instead, under Edit on the Connectors page.'),
    );
  }

  const redirectUri = appUrl(OAUTH_CALLBACK_PATH);
  const given = storedSecrets(connector).registeredClient;
  // An application registered by hand belongs to one sign-in service. Its secret is never sent to another the server names later.
  if (given?.signInService && given.signInService !== info.authorizationServerUrl) {
    throw new HttpError(
      400,
      host +
        ' now gives ' +
        hostOf(info.authorizationServerUrl) +
        ' as its sign-in service, but the application registered by hand was first used at ' +
        hostOf(given.signInService) +
        ', so nothing was sent there. If the sign-in service really moved, ' +
        (forPerson ? 'a system admin gives' : 'give') +
        ' the client ID and secret again under Edit on the Connectors page.',
    );
  }
  const reusable = known.find(
    (k) => k !== undefined && k.authorizationServerUrl === info.authorizationServerUrl && k.redirectUri === redirectUri && (given === undefined || k.client.client_id === given.clientId),
  );

  // Ask for what the server says it needs, and for a token that can be renewed where that has to be asked for.
  const scopes = new Set(info.resourceMetadata?.scopes_supported ?? []);
  if (metadata.scopes_supported?.includes('offline_access')) scopes.add('offline_access');
  const scope = scopes.size ? [...scopes].join(' ') : undefined;

  // An application registered by hand comes first; otherwise Nodstep's own registration, made once.
  let client: OAuthClientInformationMixed | undefined = given
    ? { client_id: given.clientId, ...(given.clientSecret ? { client_secret: given.clientSecret } : {}) }
    : reusable?.client;
  if (!client) {
    if (!metadata.registration_endpoint) {
      throw new HttpError(
        400,
        host +
          ' does not let Nodstep register itself. ' +
          (forPerson
            ? 'A system admin registers Nodstep there first, under Edit on the Connectors page.'
            : 'Register Nodstep there by hand, with ' + redirectUri + ' as the address to return to, and enter its client ID and secret under Edit on the Connectors page.'),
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

  const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, { metadata, clientInformation: client, redirectUrl: redirectUri, scope, state, resource });
  // Google gives a token that can be renewed only when asked this way, and only on a consent the person has just given.
  if (new URL(info.authorizationServerUrl).hostname === 'accounts.google.com') {
    authorizationUrl.searchParams.set('access_type', 'offline');
    authorizationUrl.searchParams.set('prompt', 'consent');
  }
  return {
    oauth: { authorizationServerUrl: info.authorizationServerUrl, metadata, resource: resource?.href, redirectUri, client, pending: { state, codeVerifier, startedAt: Date.now() } },
    url: authorizationUrl.href,
  };
}

/** Note the sign-in service an application registered by hand is first used at. From then on it goes nowhere else. */
async function keepSignInService(connectorId: string, signInService: string): Promise<void> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector) return;
  const secrets = storedSecrets(connector);
  if (!secrets.registeredClient || secrets.registeredClient.signInService) return;
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets({ ...secrets, registeredClient: { ...secrets.registeredClient, signInService } } satisfies StoredSecrets) })
    .where(eq(connectors.id, connectorId));
}

/**
 * Start a sign-in: returns the address of the server's sign-in page, to send
 * the admin's browser to.
 */
export async function beginConnectorSignIn(connectorId: string): Promise<string> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type !== 'mcp') throw new HttpError(404, 'Connector not found.');
  const secrets = storedSecrets(connector);
  const known = secrets.oauth;
  // The connector's id is in the state, so the answer finds its connector; the random part proves the answer is to this request.
  const { oauth, url } = await startSignIn(connector, [known], connectorId + '.' + randomBytes(24).toString('base64url'), false);
  // What works now keeps working until the new sign-in is finished.
  const kept = known && sameRegistration(known, oauth) ? { tokens: known.tokens, obtainedAt: known.obtainedAt, signedInBy: known.signedInBy } : {};
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: { ...oauth, ...kept } } satisfies StoredSecrets) })
    .where(eq(connectors.id, connectorId));
  await keepSignInService(connectorId, oauth.authorizationServerUrl);
  return url;
}

/** The state of a person's own sign-in: "<connector id>.me.<random>". The connector's own has no middle part. */
const PERSON_STATE = /^([0-9a-f-]{36})\.me\.[A-Za-z0-9_-]+$/i;

/** Whether the answer the sign-in page sent back is to a person's own sign-in rather than the connector's. */
export const isPersonSignIn = (state: string | undefined): boolean => PERSON_STATE.test(state ?? '');

/** Whether the answer belongs to the sign-in that was started, and is not too old. */
function answersPending(oauth: StoredOAuth | undefined, state: string | undefined): oauth is StoredOAuth & { pending: NonNullable<StoredOAuth['pending']> } {
  const pending = oauth?.pending;
  const given = Buffer.from(state ?? '');
  const wanted = Buffer.from(pending?.state ?? '');
  return Boolean(pending) && given.length === wanted.length && timingSafeEqual(given, wanted) && Date.now() - pending!.startedAt <= PENDING_MS;
}

type SignInAnswer = { state?: string; code?: string; error?: string; error_description?: string };

/** Exchange the code the sign-in page sent back for tokens. */
async function exchange(oauth: StoredOAuth, codeVerifier: string, answer: SignInAnswer): Promise<OAuthTokens> {
  const host = hostOf(oauth.authorizationServerUrl);
  if (answer.error || !answer.code) {
    const why = answer.error === 'access_denied' ? 'the sign-in was cancelled or refused' : answer.error_description || answer.error || 'no code came back';
    throw new HttpError(400, 'Signing in at ' + host + ' was not completed: ' + why + '.');
  }
  try {
    return await exchangeAuthorization(oauth.authorizationServerUrl, {
      fetchFn: signInFetch,
      metadata: oauth.metadata,
      clientInformation: oauth.client,
      authorizationCode: answer.code,
      codeVerifier,
      redirectUri: oauth.redirectUri,
      resource: oauth.resource ? new URL(oauth.resource) : undefined,
    });
  } catch (err) {
    throw new HttpError(400, host + ' did not accept the sign-in: ' + (err instanceof Error ? err.message : String(err)));
  }
}

/**
 * The server sent the browser back. Exchange the code for tokens and keep
 * them. Returns the connector, so its actions can be read.
 */
export async function finishConnectorSignIn(actor: Actor, answer: SignInAnswer): Promise<{ id: string; name: string }> {
  const expired = new HttpError(400, 'That sign-in was not started here, or took too long. Press Sign in at the server again.');
  const connectorId = answer.state?.split('.')[0] ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(connectorId)) throw expired;
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type !== 'mcp') throw expired;
  const secrets = storedSecrets(connector);
  const oauth = secrets.oauth;
  if (!answersPending(oauth, answer.state)) throw expired;

  // Answered once: whatever happens next, this sign-in cannot be answered again.
  const { pending, ...settled } = oauth;
  await db
    .update(connectors)
    .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: settled } satisfies StoredSecrets) })
    .where(eq(connectors.id, connectorId));

  const tokens = await exchange(oauth, pending.codeVerifier, answer);
  // The sign-in replaces any key in a header: one way of signing in at a time. The application registered by hand stays.
  const { endedAt: _ended, ...signedIn } = settled;
  const next: StoredSecrets = {
    oauth: { ...signedIn, tokens, obtainedAt: Date.now(), signedInBy: actor.email },
    ...(secrets.registeredClient ? { registeredClient: secrets.registeredClient } : {}),
  };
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

/** A person's own credentials row for a connector, if there is one. */
async function ownRow(connectorId: string, userId: string) {
  const [row] = await db
    .select()
    .from(connectorUserCredentials)
    .where(and(eq(connectorUserCredentials.connectorId, connectorId), eq(connectorUserCredentials.userId, userId)));
  return row;
}

/** The connector a person may sign in to themselves: an active MCP connector that a system admin opened to it. */
async function openForPeople(connectorId: string): Promise<ConnectorRow> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type !== 'mcp') throw new HttpError(404, 'Connector not found.');
  if (!connector.peopleSignIn) throw new HttpError(403, 'People do not sign in to "' + connector.name + '" themselves. A system admin can turn it on, or give you a key of your own.');
  if (connector.status !== 'active') throw new HttpError(400, '"' + connector.name + '" is turned off.');
  return connector;
}

/**
 * Start a person's own sign-in at the connector's server: returns the address
 * of the sign-in page, to send their browser to. Whatever they have now keeps
 * working until the sign-in is finished.
 */
export async function beginPersonSignIn(actor: Actor, connectorId: string): Promise<string> {
  const connector = await openForPeople(connectorId);
  const row = await ownRow(connectorId, actor.id);
  const own = row ? userSecrets(row) : {};
  const mine = own.oauth;
  // The connector's own registration serves a person too: Nodstep is one application at the sign-in service.
  const { oauth, url } = await startSignIn(connector, [mine, storedSecrets(connector).oauth], connectorId + '.me.' + randomBytes(24).toString('base64url'), true);
  const kept = mine && sameRegistration(mine, oauth)
    ? { tokens: mine.tokens, obtainedAt: mine.obtainedAt, signedInBy: mine.signedInBy, endedAt: mine.endedAt }
    : // Tokens of another registration cannot be renewed with this one: they end, rather than leave the person's calls to the shared account.
      mine?.tokens || mine?.endedAt
      ? { signedInBy: mine.signedInBy, endedAt: mine.endedAt ?? Date.now() }
      : {};
  const configEncrypted = encryptSecrets({ ...own, oauth: { ...oauth, ...kept } } satisfies StoredUserSecrets);
  if (row) await db.update(connectorUserCredentials).set({ configEncrypted }).where(eq(connectorUserCredentials.id, row.id));
  else await db.insert(connectorUserCredentials).values({ connectorId, userId: actor.id, configEncrypted, setBy: actor.email });
  await keepSignInService(connectorId, oauth.authorizationServerUrl);
  return url;
}

/**
 * The server sent a person's browser back from their own sign-in. Only the
 * person who started it can finish it: the half-finished sign-in is theirs.
 * The sign-in replaces any key a system admin gave them for this connector.
 */
export async function finishPersonSignIn(actor: Actor, answer: SignInAnswer): Promise<{ id: string; name: string }> {
  const expired = new HttpError(400, 'That sign-in was not started here, or took too long. Press Sign in again.');
  const connectorId = PERSON_STATE.exec(answer.state ?? '')?.[1];
  if (!connectorId) throw expired;
  const row = await ownRow(connectorId, actor.id);
  const secrets = row ? userSecrets(row) : {};
  const oauth = secrets.oauth;
  if (!row || !answersPending(oauth, answer.state)) throw expired;

  const { pending, ...settled } = oauth;
  await db
    .update(connectorUserCredentials)
    .set({ configEncrypted: encryptSecrets({ ...secrets, oauth: settled } satisfies StoredUserSecrets) })
    .where(eq(connectorUserCredentials.id, row.id));

  const connector = await openForPeople(connectorId);
  const tokens = await exchange(oauth, pending.codeVerifier, answer);
  const { endedAt: _ended, ...signedIn } = settled;
  await db
    .update(connectorUserCredentials)
    .set({
      configEncrypted: encryptSecrets({ oauth: { ...signedIn, tokens, obtainedAt: Date.now(), signedInBy: actor.email } } satisfies StoredUserSecrets),
      setBy: actor.email,
      updatedAt: new Date(),
    })
    .where(eq(connectorUserCredentials.id, row.id));
  await audit(db, {
    actor,
    action: 'connector.user_signed_in',
    object: 'connector:' + connectorId,
    detail: { name: connector.name, user: actor.email, signInService: oauth.authorizationServerUrl, renewsItself: Boolean(tokens.refresh_token), replacedHeaders: Object.keys(secrets.headers ?? {}) },
  });
  return { id: connectorId, name: connector.name };
}

/**
 * A person ends their own sign-in for a connector. A key a system admin gave
 * them is not theirs to remove, and stays.
 */
export async function endPersonSignIn(actor: Actor, connectorId: string): Promise<void> {
  const row = await ownRow(connectorId, actor.id);
  const secrets = row ? userSecrets(row) : {};
  if (!row || !secrets.oauth) throw new HttpError(404, 'You are not signed in to this connector.');
  const [connector] = await db.select({ name: connectors.name }).from(connectors).where(eq(connectors.id, connectorId));
  const { oauth: _gone, ...rest } = secrets;
  if (ownKind(rest)) await db.update(connectorUserCredentials).set({ configEncrypted: encryptSecrets(rest) }).where(eq(connectorUserCredentials.id, row.id));
  else await db.delete(connectorUserCredentials).where(eq(connectorUserCredentials.id, row.id));
  if (secrets.oauth.tokens || secrets.oauth.endedAt) {
    await audit(db, { actor, action: 'connector.user_signed_out', object: 'connector:' + connectorId, detail: { name: connector?.name, user: actor.email } });
  }
}

/** Whose sign-in a token belongs to: the connector's, or one person's own. */
interface Holder {
  connectorId: string;
  /** The connector's name. */
  name: string;
  person?: { userId: string; name: string };
}

const endedFor = (holder: Holder): string => (holder.person ? personSignInEnded(holder.person.name, holder.name) : signInEnded(holder.name));

/**
 * The access token to use now. It is renewed first when it is about to run
 * out, when `refused` is the token the server has just turned down, or when
 * `renewedBefore` is given and the tokens are older than that time. One
 * renewal at a time per sign-in: the web server and the worker would
 * otherwise both spend the same renewal token, and one would be signed out.
 */
async function accessToken(holder: Holder, when: { refused?: string; renewedBefore?: number } = {}): Promise<string> {
  const result = await db.transaction(async (tx): Promise<{ token: string } | { ended: true }> => {
    let secrets: StoredSecrets | StoredUserSecrets = {};
    let save: (next: StoredSecrets | StoredUserSecrets, ended: boolean) => Promise<unknown> = async () => undefined;
    if (holder.person) {
      const [row] = await tx
        .select()
        .from(connectorUserCredentials)
        .where(and(eq(connectorUserCredentials.connectorId, holder.connectorId), eq(connectorUserCredentials.userId, holder.person.userId)))
        .for('update');
      if (row) {
        secrets = userSecrets(row);
        save = (next) => tx.update(connectorUserCredentials).set({ configEncrypted: encryptSecrets(next) }).where(eq(connectorUserCredentials.id, row.id));
      }
    } else {
      const [row] = await tx.select().from(connectors).where(eq(connectors.id, holder.connectorId)).for('update');
      if (row) {
        secrets = storedSecrets(row);
        save = (next, ended) =>
          tx
            .update(connectors)
            .set({ configEncrypted: encryptSecrets(next), ...(ended ? { lastError: signInEnded(holder.name) } : {}) })
            .where(eq(connectors.id, holder.connectorId));
      }
    }
    const oauth = secrets.oauth;
    if (!oauth?.tokens) return { ended: true };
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
      await save({ ...secrets, oauth: { ...rest, endedAt: Date.now() } }, true);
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
    await save({ ...secrets, oauth: { ...oauth, tokens: kept, obtainedAt: Date.now() } }, false);
    return { token: kept.access_token };
  });
  // Trying again would not help: a person has to sign in.
  if ('ended' in result) throw new StepError(endedFor(holder));
  return result.token;
}

/**
 * Keep idle sign-ins alive: renew each connector's sign-in, and each person's
 * own, that has not been renewed for a day, whether or not anything has called
 * the server. Run by the worker. A sign-in the service refuses to renew ends
 * here, as it would on the next call, so it is said before a step fails. A
 * service that cannot be reached is tried again on the next run.
 */
export async function keepSignInsAlive(now = Date.now()): Promise<{ renewed: string[]; ended: string[]; failed: string[] }> {
  const outcome = { renewed: [] as string[], ended: [] as string[], failed: [] as string[] };
  const renewedBefore = now - KEEP_SIGNED_IN_MS;
  const due = (oauth: StoredOAuth | undefined) => Boolean(oauth?.tokens?.refresh_token) && (oauth!.obtainedAt ?? 0) < renewedBefore;
  const renew = async (holder: Holder, label: string) => {
    try {
      await accessToken(holder, { renewedBefore });
      outcome.renewed.push(label);
    } catch (err) {
      // Only the sign-in ending counts as ended: a blocked address, for one, is also a StepError.
      if (err instanceof StepError && err.message === endedFor(holder)) outcome.ended.push(label);
      else outcome.failed.push(label + ' (' + (err instanceof Error ? err.message : String(err)) + ')');
    }
  };
  for (const row of await db.select().from(connectors).where(eq(connectors.type, 'mcp'))) {
    if (due(storedSecrets(row).oauth)) await renew({ connectorId: row.id, name: row.name }, row.name);
  }
  const people = await db
    .select({ key: connectorUserCredentials, connector: connectors.name, person: users.name })
    .from(connectorUserCredentials)
    .innerJoin(connectors, eq(connectors.id, connectorUserCredentials.connectorId))
    .innerJoin(users, eq(users.id, connectorUserCredentials.userId))
    .where(eq(connectors.type, 'mcp'));
  for (const { key, connector, person } of people) {
    if (!due(userSecrets(key).oauth)) continue;
    await renew({ connectorId: key.connectorId, name: connector, person: { userId: key.userId, name: person } }, connector + ' (as ' + person + ')');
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

/** What a person's own credentials hold, encrypted: a key a system admin gave, or a sign-in they made themselves. */
export interface StoredUserSecrets {
  headers?: Record<string, string>;
  oauth?: StoredOAuth;
}

export const userSecrets = (row: Pick<typeof connectorUserCredentials.$inferSelect, 'configEncrypted'>): StoredUserSecrets =>
  decryptSecrets<StoredUserSecrets>(row.configEncrypted) ?? {};

/**
 * What a person's own credentials amount to: a key, a sign-in, a sign-in that
 * has ended (their calls stop until they sign in again), or nothing yet (a
 * sign-in started and never finished counts as nothing).
 */
export function ownKind(secrets: StoredUserSecrets): 'key' | 'sign-in' | 'ended' | null {
  if (secrets.headers && Object.keys(secrets.headers).length) return 'key';
  if (secrets.oauth?.tokens) return 'sign-in';
  if (secrets.oauth?.endedAt) return 'ended';
  return null;
}

/** Why a call is refused for a requester with no key of their own, where the connector needs one. */
const noOwnKey = (requester: Requester, row: Pick<ConnectorRow, 'name' | 'peopleSignIn'>): string =>
  requester.name +
  ' has no key of their own for "' +
  row.name +
  '", and this system acts only with each person\'s own key. ' +
  (row.peopleSignIn
    ? 'They can sign in to it on their account page, or a system admin can add a key under People\'s own keys on the Connectors page.'
    : 'A system admin can add one under People\'s own keys on the Connectors page.');

/** Why a call is refused when the step acts as an approver who has no key of their own. Never the shared account instead: it would hide who approved. */
const noApproverKey = (approver: Requester, row: Pick<ConnectorRow, 'name' | 'peopleSignIn'>): string =>
  'This step acts as ' +
  approver.name +
  ', who approved "' +
  approver.approverOf +
  '", but they have no key of their own for "' +
  row.name +
  '". The shared account is not used in their place. ' +
  (row.peopleSignIn
    ? 'They can sign in to it on their account page, or a system admin can add a key under People\'s own keys on the Connectors page; then try the job again.'
    : 'A system admin can add one under People\'s own keys on the Connectors page; then try the job again.');

type CallableRow = Pick<ConnectorRow, 'id' | 'name' | 'type' | 'settings' | 'configEncrypted' | 'userCredentials' | 'peopleSignIn'>;

/** The requester's own credentials for the connector, or the reason a call cannot be made for them. Null: use the shared ones. */
async function ownFor(row: CallableRow, requester: Requester): Promise<{ headers: Record<string, string> } | { holder: Holder } | null> {
  const stored = await ownRow(row.id, requester.userId);
  const secrets = stored ? userSecrets(stored) : {};
  const kind = ownKind(secrets);
  if (kind === 'key') return { headers: secrets.headers! };
  if (kind === 'sign-in') return { holder: { connectorId: row.id, name: row.name, person: { userId: requester.userId, name: requester.name } } };
  // Their sign-in ended: never the shared account in its place, which would hide who acted.
  if (kind === 'ended') throw new StepError(personSignInEnded(requester.name, row.name));
  if (requester.approverOf) throw new StepError(noApproverKey(requester, row));
  if (row.userCredentials === 'required') throw new StepError(noOwnKey(requester, row));
  return null;
}

/**
 * The connector, ready to call for this requester. With a key or sign-in of
 * their own the call uses only that, so the other system records them as the
 * one who acted and applies their permissions; the shared credentials are
 * never added to it, and are never tried instead when it is refused. Without
 * one, the shared credentials, unless the connector asks for each person's own.
 */
export async function connectorFor(row: CallableRow, requester: Requester): Promise<{ actedAs: ActedAs; client: RemoteConnector }> {
  const own = await ownFor(row, requester);
  if (!own) return { actedAs: 'shared', client: connectorClient(row) };
  const actedAs = requester.approverOf ? 'approver' : 'requester';
  if ('headers' in own) return { actedAs, client: remoteConnector(row.type, row.settings, { headers: own.headers }, { keyOf: requester.name }) };
  return { actedAs, client: tokenClient(row, {}, own.holder, { keyOf: requester.name, signedIn: true }) };
}

/**
 * The headers that sign a request in to this connector's own server: the
 * requester's own key or sign-in where they have one, otherwise the
 * connector's stored credentials or the access token of its sign-in. Only for
 * that server: a download from any other host gets none of them.
 */
export async function signInHeaders(row: CallableRow, requester?: Requester): Promise<Record<string, string>> {
  if (requester) {
    const own = await ownFor(row, requester);
    if (own) return 'headers' in own ? own.headers : { Authorization: 'Bearer ' + (await accessToken(own.holder)) };
  }
  const secrets = storedSecrets(row);
  const headers = { ...(secrets.headers ?? {}) };
  if (row.type === 'mcp' && secrets.oauth?.tokens) headers.Authorization = 'Bearer ' + (await accessToken({ connectorId: row.id, name: row.name }));
  return headers;
}

const refusedToken = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === 401;

/**
 * Calls made with the access token of a sign-in, added to each request and
 * renewed when needed; a request the server turns down is tried once more
 * with a renewed token.
 */
function tokenClient(row: Pick<ConnectorRow, 'type' | 'settings'>, headers: Record<string, string>, holder: Holder, options: RemoteOptions = {}): RemoteConnector {
  const run = async <T>(use: (connector: RemoteConnector) => Promise<T>): Promise<T> => {
    const withToken = (token: string): RemoteConnector => remoteConnector(row.type, row.settings, { headers: { ...headers, Authorization: 'Bearer ' + token } }, options);
    const token = await accessToken(holder);
    try {
      return await use(withToken(token));
    } catch (err) {
      if (!refusedToken(err)) throw err;
      return use(withToken(await accessToken(holder, { refused: token })));
    }
  };
  return {
    listActions: () => run((c) => c.listActions()),
    call: (action, params, callOptions) => run((c) => c.call(action, params, callOptions)),
  };
}

/**
 * The connector, ready to call with its shared credentials, whichever way it
 * signs in.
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
  return tokenClient(row, headers, { connectorId: row.id, name: row.name });
}
