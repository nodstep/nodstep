/**
 * Every action a workflow can name: the built-in actions, and the actions imported
 * from connectors. The gate looks actions up here.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { connectors, actionDefinitions } from '../db/schema';
import { connectorFor, personFor, type ActedAs } from '../services/connector-oauth';
import { BUILTIN_ACTIONS } from './builtin';
import type { ActionCheckCall, ActionRefusal } from './builtin/types';
import type { ActionDefinition, ActionIdentity } from './connector';

export interface CallOptions {
  /** The same for every attempt at one effect, so the other system can tell a repeat. */
  idempotencyKey?: string;
  /** The step that calls the action. A file the action returns is kept as this step's. */
  nodeId?: string;
  /** Told, before an action of another system is called, whose credentials the call uses. */
  onCredentials?: (actedAs: ActedAs) => void;
}

export interface RegisteredAction {
  definition: ActionDefinition;
  /** False for an imported action that no administrator has classified yet. */
  classified: boolean;
  /** True for an action of another system, reached through a connector. */
  remote: boolean;
  /** Parameters a system admin marked as taking a file of the job. */
  fileParams: string[];
  /** For an action of another system: its connector. Files it returns are kept as that system's. */
  connectorId?: string;
  /** For an action of another system: its connector's name, as people know it. */
  connectorName?: string;
  /** For an action of another system: a system admin said files that came with a request may be sent to it. */
  takesRequestFiles?: boolean;
  /** A built-in action's own check, made by the gate before the action runs. */
  check?(call: ActionCheckCall): Promise<ActionRefusal | null>;
  call(params: Record<string, unknown>, identity: ActionIdentity, options?: CallOptions): Promise<unknown>;
}

const builtin = (): RegisteredAction[] =>
  BUILTIN_ACTIONS.map((action) => ({
    definition: action.definition,
    classified: true,
    remote: false,
    fileParams: [],
    check: action.check,
    call: (params, identity, options) => action.run(params, identity, { nodeId: options?.nodeId }),
  }));

/** Actions of active connectors that the connector still offers. */
async function imported(name?: string): Promise<RegisteredAction[]> {
  const rows = await db
    .select({ action: actionDefinitions, connector: connectors })
    .from(actionDefinitions)
    .innerJoin(connectors, eq(connectors.id, actionDefinitions.connectorId))
    .where(and(eq(connectors.status, 'active'), eq(actionDefinitions.active, true), name ? eq(actionDefinitions.name, name) : undefined));
  return rows.map(({ action, connector }) => ({
    definition: {
      name: action.name,
      description: action.description,
      paramSchema: action.paramSchema as Record<string, unknown>,
      // An unclassified action is treated as a write.
      class: action.classified ? action.class : 'write',
      // A read can be repeated safely; a write must never happen twice.
      repeatable: action.classified && action.class === 'read',
    },
    classified: action.classified,
    remote: true,
    fileParams: action.fileParams,
    connectorId: connector.id,
    connectorName: connector.name,
    takesRequestFiles: connector.takesRequestFiles,
    // The connector acts with the requester's own key where a system admin gave one, otherwise with its
    // shared credentials. Either way the platform's permission checks stand in front of it.
    // The answer may carry files; the gate keeps them once the call is recorded.
    call: async (params, identity, options) => {
      const { actedAs, client } = await connectorFor(connector, personFor(identity));
      options?.onCredentials?.(actedAs);
      return client.call(action.remoteName, params, { idempotencyKey: options?.idempotencyKey });
    },
  }));
}

export async function findAction(name: string): Promise<RegisteredAction | null> {
  return builtin().find((t) => t.definition.name === name) ?? (await imported(name))[0] ?? null;
}

export async function allActions(): Promise<RegisteredAction[]> {
  return [...builtin(), ...(await imported())];
}
