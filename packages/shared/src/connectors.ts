/**
 * Connectors: adapters that expose the actions
 * of an external system, such as an ERP. Two kinds can be configured:
 *
 * - `mcp`: any MCP server, reached over HTTP. Its actions are imported.
 * - `http`: a REST API, with each action described in the configuration.
 */
import { z } from 'zod';

const Slug = z.string().regex(/^[a-z][a-z0-9_]*$/, 'Use lower-case letters, digits and underscores.');

export const McpSettingsSchema = z
  .object({
    /** The MCP server's address (streamable HTTP), for example https://erp.example.com/mcp. */
    url: z.string().url(),
  })
  .strict();

export const HttpActionSchema = z
  .object({
    name: Slug,
    description: z.string().default(''),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    /** Path under the base URL. "{name}" is filled from the parameter of that name. */
    path: z.string().regex(/^\//, 'Start the path with "/".'),
    /** JSON Schema of the parameters. */
    paramSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
  })
  .strict();

export const HttpSettingsSchema = z
  .object({
    /** For example https://erp.example.com/api. */
    baseUrl: z.string().url(),
    actions: z.array(HttpActionSchema).min(1),
  })
  .strict();

/** Credentials. Sent as request headers, stored encrypted, and never shown again. */
export const ConnectorSecretsSchema = z
  .object({ headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/, 'Not a valid header name.'), z.string().min(1)) })
  .strict();
export type ConnectorSecrets = z.infer<typeof ConnectorSecretsSchema>;

/**
 * A person's own credentials for a connector: the headers sent instead of the
 * connector's shared ones when a job they requested calls the system. Stored
 * encrypted, and never shown again.
 */
export const UserKeySchema = ConnectorSecretsSchema.refine((s) => Object.keys(s.headers).length > 0, { message: 'Give at least one header.', path: ['headers'] });

/** What a call does for a requester with no key of their own: use the shared credentials, or stop the step. */
export const UserCredentialsSchema = z.enum(['fallback', 'required']);
export type UserCredentials = z.infer<typeof UserCredentialsSchema>;

/**
 * An application registered by hand at an MCP server's sign-in service, for
 * the services that do not let Nodstep register itself, such as Google,
 * Microsoft and Salesforce. The secret is stored encrypted and never shown again.
 */
export const OAuthClientSchema = z
  .object({
    clientId: z.string().trim().min(1, 'Give the client ID.').max(500),
    /** Left out: keep the stored secret, where the client ID stays the same. */
    clientSecret: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type OAuthClient = z.infer<typeof OAuthClientSchema>;

export const CreateConnectorSchema = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('mcp'), name: Slug, settings: McpSettingsSchema, secrets: ConnectorSecretsSchema.optional(), oauthClient: OAuthClientSchema.optional() })
    .strict(),
  z.object({ type: z.literal('http'), name: Slug, settings: HttpSettingsSchema, secrets: ConnectorSecretsSchema.optional() }).strict(),
]);

/**
 * A host "Download a file" may fetch from for a connector: a name such as
 * files.example.com, or *.example.com for every name under it, with a port
 * when it is not the usual one.
 */
export const DownloadHostSchema = z
  .object({
    host: z
      .string()
      .trim()
      .toLowerCase()
      .max(253)
      .regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/, 'Give a host name only, such as files.example.com or *.example.com, without https:// or a path.'),
    /** Allow plain http for this host, for a system inside the company network without a certificate. */
    allowHttp: z.boolean().default(false),
  })
  .strict()
  .refine((h) => !(h.allowHttp && h.host.startsWith('*.')), { message: 'Plain http can be allowed for one named host only, not for *.', path: ['allowHttp'] });
export type DownloadHost = z.infer<typeof DownloadHostSchema>;

export const UpdateConnectorSchema = z
  .object({
    settings: z.unknown().optional(),
    /** Replaces the stored credential headers, and ends a sign-in. */
    secrets: ConnectorSecretsSchema.optional(),
    /** An MCP connector's application registered by hand at the sign-in service; null removes it. A change ends the sign-in. */
    oauthClient: OAuthClientSchema.nullable().optional(),
    status: z.enum(['active', 'disabled']).optional(),
    /** Files this system returns may be emailed to people outside the company. */
    filesMayLeave: z.boolean().optional(),
    /** Files that came with a request may be sent to this system. */
    takesRequestFiles: z.boolean().optional(),
    /** Replaces the other hosts files may be downloaded from. */
    downloadHosts: z.array(DownloadHostSchema).max(20, 'List at most 20 hosts.').optional(),
    /** What a call does for a requester with no key of their own. */
    userCredentials: UserCredentialsSchema.optional(),
    /** Each person may sign in at an MCP server's own sign-in page themselves, on their account page. */
    peopleSignIn: z.boolean().optional(),
  })
  .strict();

export interface ConnectorActionDto {
  id: string;
  /** "<connector>.<action>": the name workflows use. */
  name: string;
  description: string;
  paramSchema: Record<string, unknown>;
  /** Null until an administrator has classified the action. */
  class: 'read' | 'write' | null;
  /** What the connector says the action is. A hint only. */
  hint: 'read' | 'write' | null;
  /** False once the connector no longer offers the action. */
  active: boolean;
  /** Parameters a system admin marked as taking a file of the job. */
  fileParams: string[];
}

/** A person's own key for a connector, as shown to system admins. */
export interface ConnectorUserKeyDto {
  userId: string;
  name: string;
  email: string;
  /** The names of the headers a system admin gave. Their values are never returned. Empty for a sign-in. */
  headerNames: string[];
  /**
   * Set when the person signed in at the server's sign-in page themselves:
   * whether Nodstep renews it by itself, and whether it has ended. The tokens
   * are never returned.
   */
  signIn: { renewsItself: boolean; ended: boolean } | null;
  /** Email of the system admin who gave the key, or of the person who signed in. */
  setBy: string;
  setAt: string;
}

/** A system a person may sign in to themselves, as shown on their account page. */
export interface MyConnectorDto {
  connectorId: string;
  name: string;
  /** The address of the server, for the person to recognise it. */
  url: string;
  /** A system admin lets people sign in to it themselves now. Off: an existing sign-in can only be ended. */
  maySignIn: boolean;
  /** What Nodstep holds for them now: nothing, a key a system admin gave, or their own sign-in. */
  own: { kind: 'key'; at: string } | { kind: 'sign-in'; at: string; renewsItself: boolean; ended: boolean } | null;
}

/** A connector action that workflows can use, as shown to the people who build workflows. */
export interface ConnectorActionSummaryDto {
  /** "<connector>.<action>": the name workflows use. */
  name: string;
  description: string;
  class: 'read' | 'write';
}

/** What the AI did with a connector's unclassified actions: the names it marked read or write, and those it left for a person. */
export interface AiClassificationDto {
  read: string[];
  write: string[];
  unsure: string[];
}

export interface ConnectorDto {
  id: string;
  type: 'mcp' | 'http';
  name: string;
  status: 'active' | 'disabled';
  settings: Record<string, unknown>;
  /** The names of the stored credential headers. Their values are never returned. */
  secretHeaders: string[];
  /**
   * Set when a system admin signed in at the server's own sign-in page: who, when, and
   * whether Nodstep can renew the sign-in by itself. The tokens are never returned.
   */
  signIn: { by: string | null; at: string | null; renewsItself: boolean } | null;
  /** The application registered by hand at the sign-in service, if one is given. Its secret is never returned. */
  oauthClient: { clientId: string; hasSecret: boolean } | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  /** Files this system returns may be emailed to people outside the company. Off until a system admin turns it on. */
  filesMayLeave: boolean;
  /** Files that came with a request may be sent to this system. Off until a system admin turns it on. */
  takesRequestFiles: boolean;
  /** Other hosts "Download a file" may fetch from for this system. Its own host is always allowed. */
  downloadHosts: DownloadHost[];
  /** What a call does for a requester with no key of their own: use the shared credentials, or stop the step. */
  userCredentials: UserCredentials;
  /** The people a system admin gave a key of their own for this system. Only the header names are returned, never the values. */
  userKeys: ConnectorUserKeyDto[];
  /** Each person may sign in at the server's own sign-in page themselves, on their account page. MCP only. */
  peopleSignIn: boolean;
  /**
   * What still needs the connector's actions: the names of the workflows in use, or
   * waiting for approval, that call one, and the numbers of the unfinished jobs that do.
   * While either list has an entry the connector cannot be deleted.
   */
  usedBy: { workflows: string[]; jobs: number[] };
  actions: ConnectorActionDto[];
}
