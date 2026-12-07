import { and, asc, eq, inArray } from 'drizzle-orm';
import {
  CreateConnectorSchema,
  HttpSettingsSchema,
  McpSettingsSchema,
  sameJson,
  UpdateConnectorSchema,
  UserKeySchema,
  type ConnectorDto,
  type ConnectorUserKeyDto,
  type MyConnectorDto,
  type WorkflowDefinition,
} from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { db, type DbOrTx } from '../db/client';
import { connectors, connectorUserCredentials, actionDefinitions, jobs, users, workflows, workflowVersions } from '../db/schema';
import { HttpError } from '../errors';
import { connectorClient, ownKind, storedSecrets, userSecrets, type StoredSecrets, type StoredUserSecrets } from './connector-oauth';
import { canTakeFile } from './job-files';
import { encryptSecrets } from './secrets';

type ConnectorRow = typeof connectors.$inferSelect;
type Use = ConnectorDto['usedBy'];

/**
 * What still needs each connector's actions: the workflows whose version in
 * use, or draft waiting for approval, has a step that calls one, and the jobs
 * still in progress on any version that does. A retired workflow and a
 * finished job need nothing. Keyed by connector name.
 */
async function connectorUse(tx: DbOrTx): Promise<Map<string, Use>> {
  const use = new Map<string, Use>();
  const of = (connector: string) => use.get(connector) ?? use.set(connector, { workflows: [], jobs: [] }).get(connector)!;
  // An imported action is called "<connector name>.<action name>"; a built-in action has no dot.
  const connectorsIn = (definition: unknown) => [
    ...new Set((definition as WorkflowDefinition).nodes.flatMap((node) => (node.type === 'action' && node.action.includes('.') ? [node.action.split('.')[0]!] : []))),
  ];

  const current = await tx
    .select({ name: workflows.name, definition: workflowVersions.definition })
    .from(workflowVersions)
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .where(and(eq(workflows.kind, 'template'), inArray(workflowVersions.status, ['draft', 'active'])))
    .orderBy(asc(workflows.name));
  for (const version of current) {
    for (const connector of connectorsIn(version.definition)) {
      if (!of(connector).workflows.includes(version.name)) of(connector).workflows.push(version.name);
    }
  }

  const unfinished = await tx
    .select({ number: jobs.number, definition: workflowVersions.definition })
    .from(jobs)
    .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
    .where(inArray(jobs.status, ['pending', 'running', 'waiting']))
    .orderBy(asc(jobs.number));
  for (const job of unfinished) {
    for (const connector of connectorsIn(job.definition)) of(connector).jobs.push(job.number);
  }
  return use;
}

const list = (items: string[]) => (items.length > 1 ? items.slice(0, -1).join(', ') + ' and ' + items.at(-1) : items[0]!);

export async function listConnectors(): Promise<ConnectorDto[]> {
  const rows = await db.select().from(connectors).orderBy(asc(connectors.createdAt));
  const use = await connectorUse(db);
  const actions = await db.select().from(actionDefinitions).orderBy(asc(actionDefinitions.name));
  const keys = await userKeys();
  return rows
    .filter((c) => c.type !== 'builtin')
    .map((c) => ({ c, secrets: storedSecrets(c) }))
    .map(({ c, secrets }) => ({
      id: c.id,
      type: c.type as 'mcp' | 'http',
      name: c.name,
      status: c.status,
      settings: c.settings as Record<string, unknown>,
      // Secrets are write-only: only the header names are ever returned.
      secretHeaders: Object.keys(secrets.headers ?? {}),
      // Signed in at the server's own sign-in page: who did, and when. Never the tokens.
      signIn: secrets.oauth?.tokens
        ? { by: secrets.oauth.signedInBy ?? null, at: secrets.oauth.obtainedAt ? new Date(secrets.oauth.obtainedAt).toISOString() : null, renewsItself: Boolean(secrets.oauth.tokens.refresh_token) }
        : null,
      oauthClient: secrets.registeredClient ? { clientId: secrets.registeredClient.clientId, hasSecret: Boolean(secrets.registeredClient.clientSecret) } : null,
      lastSyncedAt: c.lastSyncedAt?.toISOString() ?? null,
      lastError: c.lastError,
      filesMayLeave: c.filesMayLeave,
      takesRequestFiles: c.takesRequestFiles,
      downloadHosts: c.downloadHosts,
      userCredentials: c.userCredentials,
      userKeys: keys.get(c.id) ?? [],
      peopleSignIn: c.peopleSignIn,
      usedBy: use.get(c.name) ?? { workflows: [], jobs: [] },
      actions: actions
        .filter((t) => t.connectorId === c.id)
        .map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          paramSchema: t.paramSchema as Record<string, unknown>,
          class: t.classified ? t.class : null,
          hint: t.hint,
          active: t.active,
          fileParams: t.fileParams,
        })),
    }));
}

/**
 * People's own keys and sign-ins, keyed by connector id: who, which headers or
 * whether it is a sign-in, and who gave them. Never the values or tokens. A
 * sign-in started and never finished is nothing yet, and is left out.
 */
async function userKeys(): Promise<Map<string, ConnectorUserKeyDto[]>> {
  const rows = await db
    .select({ key: connectorUserCredentials, name: users.name, email: users.email })
    .from(connectorUserCredentials)
    .innerJoin(users, eq(users.id, connectorUserCredentials.userId))
    .orderBy(asc(users.name));
  const keys = new Map<string, ConnectorUserKeyDto[]>();
  for (const { key, name, email } of rows) {
    const secrets = userSecrets(key);
    const kind = ownKind(secrets);
    if (!kind) continue;
    const list = keys.get(key.connectorId) ?? keys.set(key.connectorId, []).get(key.connectorId)!;
    list.push({
      userId: key.userId,
      name,
      email,
      headerNames: kind === 'key' ? Object.keys(secrets.headers!) : [],
      signIn: kind === 'key' ? null : { renewsItself: Boolean(secrets.oauth?.tokens?.refresh_token), ended: kind === 'ended' },
      setBy: key.setBy,
      setAt: key.updatedAt.toISOString(),
    });
  }
  return keys;
}

/**
 * The systems a person may sign in to themselves, for their account page:
 * the active MCP connectors a system admin opened to it, and any other where
 * they still have a sign-in, so they can end it.
 */
export async function myConnectors(userId: string): Promise<MyConnectorDto[]> {
  const rows = await db.select().from(connectors).where(eq(connectors.type, 'mcp')).orderBy(asc(connectors.name));
  const own = await db.select().from(connectorUserCredentials).where(eq(connectorUserCredentials.userId, userId));
  return rows.flatMap((c): MyConnectorDto[] => {
    const mine = own.find((o) => o.connectorId === c.id);
    const secrets = mine ? userSecrets(mine) : {};
    const kind = ownKind(secrets);
    const at = mine?.updatedAt.toISOString() ?? '';
    const ownDto: MyConnectorDto['own'] =
      kind === 'key'
        ? { kind: 'key', at }
        : kind
          ? { kind: 'sign-in', at, renewsItself: Boolean(secrets.oauth?.tokens?.refresh_token), ended: kind === 'ended' }
          : null;
    const open = c.peopleSignIn && c.status === 'active';
    if (!open && ownDto?.kind !== 'sign-in') return [];
    return [{ connectorId: c.id, name: c.name, url: withoutSecrets(addressOf(c.settings)), maySignIn: open, own: ownDto }];
  });
}

/**
 * Give a person their own key for a connector, or replace the one they have.
 * A job this person requested then calls the system with it, so the system
 * records them as the one who acted and applies their own permissions there.
 */
export async function setUserKey(actor: Actor, connectorId: string, userId: string, input: unknown): Promise<void> {
  const body = UserKeySchema.parse(input);
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type === 'builtin') throw new HttpError(404, 'Connector not found.');
  const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, userId));
  if (!user) throw new HttpError(404, 'User not found.');
  const configEncrypted = encryptSecrets({ headers: body.headers } satisfies StoredUserSecrets);
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: connectorUserCredentials.id })
      .from(connectorUserCredentials)
      .where(and(eq(connectorUserCredentials.connectorId, connectorId), eq(connectorUserCredentials.userId, userId)));
    await tx
      .insert(connectorUserCredentials)
      .values({ connectorId, userId, configEncrypted, setBy: actor.email })
      .onConflictDoUpdate({
        target: [connectorUserCredentials.connectorId, connectorUserCredentials.userId],
        set: { configEncrypted, setBy: actor.email, updatedAt: new Date() },
      });
    // The audit log records whose key and which headers, never the values.
    await audit(tx, {
      actor,
      action: 'connector.user_key_set',
      object: 'connector:' + connectorId,
      detail: { name: connector.name, user: user.email, headers: Object.keys(body.headers), replaced: existing !== undefined },
    });
  });
}

/** Take a person's own key away: jobs they request use the shared credentials again, or stop where the connector needs each person's own key. */
export async function removeUserKey(actor: Actor, connectorId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [connector] = await tx.select({ name: connectors.name }).from(connectors).where(eq(connectors.id, connectorId));
    const removed = await tx
      .delete(connectorUserCredentials)
      .where(and(eq(connectorUserCredentials.connectorId, connectorId), eq(connectorUserCredentials.userId, userId)))
      .returning({ id: connectorUserCredentials.id });
    if (!connector || removed.length === 0) throw new HttpError(404, 'This person has no key of their own for this connector.');
    const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId));
    await audit(tx, { actor, action: 'connector.user_key_removed', object: 'connector:' + connectorId, detail: { name: connector.name, user: user?.email ?? userId } });
  });
}

/**
 * Read the connector's actions and bring the stored list in line. A new action
 * arrives unclassified. An action whose parameters changed goes back to
 * unclassified: what was reviewed is no longer what would run.
 */
export async function syncActions(connectorId: string, actor: Actor | null): Promise<{ ok: boolean; error?: string }> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector) throw new HttpError(404, 'Connector not found.');
  let remote;
  try {
    remote = await connectorClient(connector).listActions();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await db.update(connectors).set({ lastError: error }).where(eq(connectors.id, connectorId));
    return { ok: false, error };
  }

  const changes = await db.transaction(async (tx) => {
    const stored = await tx.select().from(actionDefinitions).where(eq(actionDefinitions.connectorId, connectorId));
    const report = { added: [] as string[], reset: [] as string[], removed: [] as string[] };
    for (const action of remote) {
      const name = connector.name + '.' + action.name;
      const existing = stored.find((s) => s.remoteName === action.name);
      if (!existing) {
        await tx.insert(actionDefinitions).values({ connectorId, name, remoteName: action.name, description: action.description, paramSchema: action.paramSchema, hint: action.hint });
        report.added.push(name);
        continue;
      }
      // Stored JSON does not keep its key order, so compare by content.
      const changed = !sameJson(existing.paramSchema, action.paramSchema);
      if (changed && existing.classified) report.reset.push(name);
      await tx
        .update(actionDefinitions)
        .set({ description: action.description, paramSchema: action.paramSchema, hint: action.hint, active: true, ...(changed ? { classified: false, class: 'write' as const, fileParams: [] } : {}) })
        .where(eq(actionDefinitions.id, existing.id));
    }
    for (const gone of stored.filter((s) => s.active && !remote.some((r) => r.name === s.remoteName))) {
      await tx.update(actionDefinitions).set({ active: false }).where(eq(actionDefinitions.id, gone.id));
      report.removed.push(gone.name);
    }
    await tx.update(connectors).set({ lastSyncedAt: new Date(), lastError: null }).where(eq(connectors.id, connectorId));
    if (report.added.length || report.reset.length || report.removed.length) {
      await audit(tx, { actor, action: 'connector.actions_synced', object: 'connector:' + connectorId, detail: { connector: connector.name, ...report } });
    }
    return report;
  });
  void changes;
  return { ok: true };
}

export async function createConnector(actor: Actor, input: unknown): Promise<string> {
  const body = CreateConnectorSchema.parse(input);
  if (body.name === 'builtin') throw new HttpError(400, 'That name is reserved.');
  const [taken] = await db.select({ id: connectors.id }).from(connectors).where(eq(connectors.name, body.name));
  if (taken) throw new HttpError(409, 'A connector with this name already exists.');
  const registeredClient = body.type === 'mcp' ? body.oauthClient : undefined;
  const secrets: StoredSecrets = { ...(body.secrets ? { headers: body.secrets.headers } : {}), ...(registeredClient ? { registeredClient } : {}) };
  const [created] = await db
    .insert(connectors)
    .values({ type: body.type, name: body.name, settings: body.settings, configEncrypted: Object.keys(secrets).length ? encryptSecrets(secrets) : null })
    .returning();
  // The audit log records what was configured, never the credentials.
  await audit(db, {
    actor,
    action: 'connector.created',
    object: 'connector:' + created!.id,
    detail: {
      name: body.name,
      type: body.type,
      settings: body.settings,
      secretHeaders: Object.keys(body.secrets?.headers ?? {}),
      ...(registeredClient ? { oauthClientId: registeredClient.clientId } : {}),
    },
  });
  await syncActions(created!.id, actor);
  return created!.id;
}

const addressOf = (settings: unknown): string => String((settings as { url?: unknown; baseUrl?: unknown }).url ?? (settings as { baseUrl?: unknown }).baseUrl ?? '');
/**
 * An address as people who do not manage the connector see it: without a user name and password,
 * and without what follows "?", where a key is often carried.
 */
export const withoutSecrets = (address: string): string => {
  try {
    const url = new URL(address);
    return url.origin + url.pathname;
  } catch {
    return address.split('?')[0]!;
  }
};
const originOf = (address: string): string => {
  try {
    return new URL(address).origin;
  } catch {
    return address;
  }
};

/**
 * What a connector must forget when its address changes. A sign-in was made
 * for the old address, so it always goes, and someone signs in again. A key
 * stays only while the new address is on the same server: it is never sent
 * to another one. Null when nothing has to go.
 */
function forgottenAtNewAddress(
  connector: ConnectorRow,
  settings: unknown,
): { configEncrypted: string | null; signIn: boolean; headers: string[]; oauthClient: boolean } | null {
  const [was, now] = [addressOf(connector.settings), addressOf(settings)];
  if (was === now) return null;
  const secrets = storedSecrets(connector);
  const otherServer = originOf(was) !== originOf(now);
  const headers = otherServer ? Object.keys(secrets.headers ?? {}) : [];
  // An application registered by hand was registered for the old server's sign-in service.
  const oauthClient = otherServer && secrets.registeredClient !== undefined;
  if (!secrets.oauth && headers.length === 0 && !oauthClient) return null;
  const kept: StoredSecrets = otherServer ? {} : { ...(secrets.headers ? { headers: secrets.headers } : {}), ...(secrets.registeredClient ? { registeredClient: secrets.registeredClient } : {}) };
  return { configEncrypted: Object.keys(kept).length ? encryptSecrets(kept) : null, signIn: Boolean(secrets.oauth), headers, oauthClient };
}

/**
 * The stored credentials after an admin gave new headers or a new
 * application registered by hand. New headers end a sign-in, as before. A
 * changed application ends it too: the sign-in was made with the old one.
 * Undefined when nothing changes.
 */
function changedSecrets(connector: ConnectorRow, body: ReturnType<typeof UpdateConnectorSchema.parse>): { secrets: StoredSecrets; clientChanged: boolean } | undefined {
  if (body.secrets === undefined && body.oauthClient === undefined) return undefined;
  if (body.oauthClient !== undefined && connector.type !== 'mcp') throw new HttpError(400, 'Only an MCP connector signs in at a sign-in page.');
  const stored = storedSecrets(connector);
  let registeredClient = stored.registeredClient;
  let clientChanged = false;
  if (body.oauthClient === null) {
    clientChanged = registeredClient !== undefined;
    registeredClient = undefined;
  } else if (body.oauthClient !== undefined) {
    const { clientId, clientSecret } = body.oauthClient;
    // No new secret for the same client: keep the stored one.
    const secret = clientSecret ?? (registeredClient?.clientId === clientId ? registeredClient.clientSecret : undefined);
    // The same application stays at the sign-in service it was first used at; one given anew starts afresh.
    const same = registeredClient?.clientId === clientId && secret === registeredClient.clientSecret;
    const next = { clientId, ...(secret ? { clientSecret: secret } : {}), ...(same && registeredClient?.signInService ? { signInService: registeredClient.signInService } : {}) };
    clientChanged = !sameJson(next, registeredClient ?? null);
    registeredClient = next;
  }
  if (body.secrets === undefined && !clientChanged) return undefined;
  const secrets: StoredSecrets = {
    // A changed application keeps the headers; new headers replace them.
    ...(body.secrets ? { headers: body.secrets.headers } : stored.headers ? { headers: stored.headers } : {}),
    ...(body.secrets === undefined && !clientChanged && stored.oauth ? { oauth: stored.oauth } : {}),
    ...(registeredClient ? { registeredClient } : {}),
  };
  return { secrets, clientChanged };
}

export async function updateConnector(actor: Actor, connectorId: string, input: unknown): Promise<void> {
  const body = UpdateConnectorSchema.parse(input);
  const [connector] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!connector || connector.type === 'builtin') throw new HttpError(404, 'Connector not found.');
  const set: Partial<ConnectorRow> = {};
  if (body.settings !== undefined) {
    set.settings = connector.type === 'mcp' ? McpSettingsSchema.parse(body.settings) : HttpSettingsSchema.parse(body.settings);
  }
  const changed = changedSecrets(connector, body);
  if (changed) set.configEncrypted = encryptSecrets(changed.secrets);
  // A changed address: what was given for the old one is not sent to the new one unasked.
  const forgotten = !changed && set.settings !== undefined ? forgottenAtNewAddress(connector, set.settings) : null;
  if (forgotten) set.configEncrypted = forgotten.configEncrypted;
  if (body.status !== undefined) set.status = body.status;
  if (body.filesMayLeave !== undefined && body.filesMayLeave !== connector.filesMayLeave) set.filesMayLeave = body.filesMayLeave;
  if (body.takesRequestFiles !== undefined && body.takesRequestFiles !== connector.takesRequestFiles) set.takesRequestFiles = body.takesRequestFiles;
  if (body.downloadHosts !== undefined && !sameJson(body.downloadHosts, connector.downloadHosts)) set.downloadHosts = body.downloadHosts;
  if (body.userCredentials !== undefined && body.userCredentials !== connector.userCredentials) set.userCredentials = body.userCredentials;
  if (body.peopleSignIn !== undefined && body.peopleSignIn !== connector.peopleSignIn) {
    if (connector.type !== 'mcp') throw new HttpError(400, 'Only an MCP connector signs in at a sign-in page.');
    set.peopleSignIn = body.peopleSignIn;
  }
  if (Object.keys(set).length === 0) return;
  // Moved to another server: people's own keys were given for the old one, and are never sent to the new one.
  // A new address on the same server keeps their keys; their sign-ins were made for the old address, and go.
  const newAddress = set.settings !== undefined && addressOf(connector.settings) !== addressOf(set.settings);
  const movedServer = newAddress && originOf(addressOf(connector.settings)) !== originOf(addressOf(set.settings!));
  const { userKeysRemoved, signInsRemoved } = await db.transaction(async (tx) => {
    await tx.update(connectors).set(set).where(eq(connectors.id, connectorId));
    const removed = { keys: [] as string[], signIns: [] as string[] };
    if (newAddress) {
      for (const row of await tx.select().from(connectorUserCredentials).where(eq(connectorUserCredentials.connectorId, connectorId))) {
        const secrets = userSecrets(row);
        const kind = ownKind(secrets);
        const keep: StoredUserSecrets = movedServer || !secrets.headers ? {} : { headers: secrets.headers };
        if (ownKind(keep)) {
          if (secrets.oauth) await tx.update(connectorUserCredentials).set({ configEncrypted: encryptSecrets(keep) }).where(eq(connectorUserCredentials.id, row.id));
          continue;
        }
        await tx.delete(connectorUserCredentials).where(eq(connectorUserCredentials.id, row.id));
        if (kind === 'key') removed.keys.push(row.userId);
        else if (kind) removed.signIns.push(row.userId);
      }
    }
    const emails = async (ids: string[]) =>
      ids.length ? (await tx.select({ email: users.email }).from(users).where(inArray(users.id, ids))).map((p) => p.email).sort() : [];
    return { userKeysRemoved: await emails(removed.keys), signInsRemoved: await emails(removed.signIns) };
  });
  await audit(db, {
    actor,
    action: 'connector.updated',
    object: 'connector:' + connectorId,
    detail: {
      name: connector.name,
      ...(set.settings !== undefined ? { settings: set.settings } : {}),
      ...(body.secrets !== undefined ? { secretHeadersReplaced: Object.keys(body.secrets.headers) } : {}),
      ...(forgotten?.signIn ? { signInRemoved: true } : {}),
      ...(forgotten?.headers.length ? { secretHeadersRemoved: forgotten.headers } : {}),
      ...(forgotten?.oauthClient ? { oauthClientRemoved: true } : {}),
      ...(changed?.clientChanged ? { oauthClientId: changed.secrets.registeredClient?.clientId ?? null } : {}),
      ...(changed?.clientChanged && storedSecrets(connector).oauth?.tokens ? { signInRemoved: true } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(set.filesMayLeave !== undefined ? { filesMayLeave: set.filesMayLeave } : {}),
      ...(set.takesRequestFiles !== undefined ? { takesRequestFiles: set.takesRequestFiles } : {}),
      ...(set.downloadHosts !== undefined ? { downloadHosts: set.downloadHosts } : {}),
      ...(set.userCredentials !== undefined ? { userCredentials: set.userCredentials } : {}),
      ...(set.peopleSignIn !== undefined ? { peopleSignIn: set.peopleSignIn } : {}),
      ...(userKeysRemoved.length ? { userKeysRemoved } : {}),
      ...(signInsRemoved.length ? { userSignInsRemoved: signInsRemoved } : {}),
    },
  });
  // A change of address, actions or credentials may change what the connector offers.
  if (set.settings !== undefined || set.configEncrypted !== undefined) await syncActions(connectorId, actor);
}

/**
 * Delete a connector, with its actions and its stored credentials or sign-in.
 * Refused while a workflow or an unfinished job still calls one of its
 * actions: those would stop at that step. The audit log keeps what it was.
 */
export async function deleteConnector(actor: Actor, connectorId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // The row lock keeps two deletions, or a deletion and a change, from crossing.
    const [connector] = await tx.select().from(connectors).where(eq(connectors.id, connectorId)).for('update');
    if (!connector || connector.type === 'builtin') throw new HttpError(404, 'Connector not found.');
    const use = (await connectorUse(tx)).get(connector.name);
    if (use) {
      const users = [
        ...(use.workflows.length ? [(use.workflows.length > 1 ? 'the workflows ' : 'the workflow ') + list(use.workflows.map((name) => '"' + name + '"'))] : []),
        ...(use.jobs.length ? [(use.jobs.length > 1 ? 'the unfinished jobs ' : 'the unfinished job ') + list(use.jobs.map((number) => 'JOB-' + number))] : []),
      ];
      throw new HttpError(409, '"' + connector.name + '" cannot be deleted: ' + users.join(' and ') + ' still ' + (use.workflows.length + use.jobs.length > 1 ? 'use' : 'uses') + ' its actions.');
    }
    const actions = await tx.select({ name: actionDefinitions.name }).from(actionDefinitions).where(eq(actionDefinitions.connectorId, connectorId));
    // Its actions go with it.
    await tx.delete(connectors).where(eq(connectors.id, connectorId));
    await audit(tx, {
      actor,
      action: 'connector.deleted',
      object: 'connector:' + connectorId,
      detail: { name: connector.name, type: connector.type, settings: connector.settings, actions: actions.map((a) => a.name).sort() },
    });
  });
}

/**
 * An administrator reviews an imported action and says whether it only reads
 * or also writes. Until then the action cannot be called.
 */
/**
 * Mark which parameters of an imported action take a file of the job, such
 * as the PDF to attach to a record. A workflow can then hand that action a
 * file the job has, by its id; nothing else can reach it.
 */
export async function setFileParams(actor: Actor, actionId: string, names: string[]): Promise<void> {
  const [action] = await db.select().from(actionDefinitions).where(eq(actionDefinitions.id, actionId));
  if (!action) throw new HttpError(404, 'Action not found.');
  const properties = ((action.paramSchema as { properties?: Record<string, unknown> }).properties ?? {}) as Record<string, unknown>;
  const wanted = [...new Set(names)].sort();
  for (const name of wanted) {
    if (!(name in properties)) throw new HttpError(400, action.name + ' has no parameter "' + name + '".');
    if (!canTakeFile(properties[name])) throw new HttpError(400, '"' + name + '" of ' + action.name + ' cannot take a file: it must be text, an object, or a list of either.');
  }
  if (sameJson(wanted, action.fileParams)) return;
  await db.update(actionDefinitions).set({ fileParams: wanted }).where(eq(actionDefinitions.id, actionId));
  await audit(db, { actor, action: 'action.file_params_changed', object: 'action:' + actionId, detail: { action: action.name, fileParams: wanted, was: action.fileParams } });
}

export async function classifyAction(actor: Actor, actionId: string, actionClass: 'read' | 'write'): Promise<void> {
  const [action] = await db.select().from(actionDefinitions).where(eq(actionDefinitions.id, actionId));
  if (!action) throw new HttpError(404, 'Action not found.');
  await db.update(actionDefinitions).set({ class: actionClass, classified: true }).where(eq(actionDefinitions.id, actionId));
  await audit(db, {
    actor,
    action: 'action.classified',
    object: 'action:' + actionId,
    detail: { action: action.name, class: actionClass, was: action.classified ? action.class : 'unclassified', connectorHint: action.hint },
  });
}
