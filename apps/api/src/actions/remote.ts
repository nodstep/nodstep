/**
 * Connectors to external systems: MCP servers and REST APIs. Both sit behind
 * the same small interface, so the engine and the gate never know which kind
 * they are talking to.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HttpSettingsSchema, McpSettingsSchema, type ConnectorSecrets } from '@nodstep/shared';
import { config } from '../config';
import { StepError } from '../engine/types';
import { guardedFetch } from '../services/guarded-fetch';
import { RETURNED_FILES, type Answer, type RawFile } from '../services/job-files';
import { CURRENT_VERSION } from '../version';

export interface RemoteAction {
  name: string;
  description: string;
  paramSchema: Record<string, unknown>;
  /** What the remote system says the action is. Shown to the administrator, never trusted. */
  hint: 'read' | 'write' | null;
}

export interface RemoteConnector {
  listActions(): Promise<RemoteAction[]>;
  /** `idempotencyKey` is passed on, so a system that supports it can ignore a repeat. */
  call(action: string, params: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<unknown>;
}

const TIMEOUT_MS = 60_000;
/** Answer types that are files rather than data. Not vendor JSON or XML, such as application/vnd.api+json. */
const FILE_TYPES = /^\s*(application\/(pdf|octet-stream|zip|msword|vnd\.)|image\/)/;
const MAX_RESPONSE_CHARS = 500_000;

/** The answer with its files attached. An answer that is not an object is kept under "value". */
function withFiles(answer: unknown, files: RawFile[]): unknown {
  if (files.length === 0) return answer;
  const record: Answer = answer && typeof answer === 'object' && !Array.isArray(answer) ? { ...(answer as Record<string, unknown>) } : answer === undefined ? {} : { value: answer };
  record[RETURNED_FILES] = files;
  return record;
}

/**
 * Why a returned file is refused for its size. Not thrown here: the action has
 * already taken effect, so the gate records that first and then reports this.
 */
const tooLarge = (name: string): string =>
  'The system returned a file (' + name + ') larger than the ' + config.FILE_MAX_MB + ' MB a job may keep. A system admin can change the limit under Settings.';

/** A returned file from its base64 contents, refused before decoding when too large. */
function decodeFile(data: string, name: string, contentType: string): RawFile {
  if ((data.length * 3) / 4 > config.FILE_MAX_MB * 1024 * 1024 + 4) return { filename: name, contentType, content: Buffer.alloc(0), refused: tooLarge(name) };
  return { filename: name, contentType, content: Buffer.from(data, 'base64') };
}

/** The last part of a resource's address, as a file name: "labels-0042.pdf" from "erp://receptions/42/labels-0042.pdf". */
function nameFromUri(uri: unknown): string {
  if (typeof uri !== 'string') return '';
  const last = uri.split(/[?#]/)[0]!.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/**
 * The files among an MCP answer's content: a resource with its contents in
 * "blob" (the MCP way to return a file), or an image. A resource given as
 * text, or only as a link, is not a file the job keeps.
 */
function mcpFiles(blocks: { type: string; [key: string]: unknown }[], action: string): RawFile[] {
  const files: RawFile[] = [];
  for (const block of blocks) {
    const n = files.length + 1;
    if (block.type === 'resource') {
      const resource = block.resource as { uri?: unknown; mimeType?: unknown; blob?: unknown } | undefined;
      if (typeof resource?.blob !== 'string') continue;
      const name = nameFromUri(resource.uri) || action + '-' + n;
      files.push(decodeFile(resource.blob, name, typeof resource.mimeType === 'string' ? resource.mimeType : ''));
    } else if (block.type === 'image' && typeof block.data === 'string') {
      const name = action + '-' + n;
      files.push(decodeFile(block.data, name, typeof block.mimeType === 'string' ? block.mimeType : ''));
    }
  }
  return files;
}

/** The file name a "Content-Disposition" header gives, if any. */
function dispositionName(header: string | null): string {
  if (!header) return '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim());
    } catch {
      // Fall back to the plain name.
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/.exec(header)?.[1]?.trim() ?? '';
}

/** A response body read up to a limit, so a huge answer is stopped early instead of filling memory. Null when it is larger. */
/** Whether a value, read as a path, has a "." or ".." part, plain or percent-encoded. */
function hasDotSegment(value: string): boolean {
  let plain = value;
  try {
    plain = decodeURIComponent(value);
  } catch {
    // Not percent-encoding: read it as it is.
  }
  return [value, plain].some((v) => v.split(/[/\\]/).some((part) => /^(\.|%2e){1,2}$/i.test(part.trim())));
}

/**
 * The start of an answer as text. No more than the limit is read: a system that answers with
 * gigabytes must not fill the worker's memory before the answer is cut.
 */
async function readTextUpTo(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.length;
    if (size >= maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
}

async function readUpTo(response: Response, limit: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * A network failure said plainly: "Could not reach erp.example.com (connection refused)"
 * instead of "fetch failed". It stays retryable: the system may only be down for a moment.
 */
function reachable(address: string, err: unknown): unknown {
  if (err instanceof StepError || !(err instanceof Error)) return err;
  const code = (err.cause as { code?: string } | undefined)?.code ?? (err as { code?: string }).code;
  const plain: Record<string, string> = {
    ECONNREFUSED: 'connection refused',
    ENOTFOUND: 'no such address',
    EAI_AGAIN: 'the address could not be looked up',
    ECONNRESET: 'the connection was dropped',
    ETIMEDOUT: 'no answer in time',
    UND_ERR_CONNECT_TIMEOUT: 'no answer in time',
  };
  const network = err.message === 'fetch failed' || (code !== undefined && code in plain) || err.name === 'TimeoutError';
  if (!network) return err;
  let host = address;
  try {
    host = new URL(address).host;
  } catch {
    // Keep the address as given.
  }
  return new Error('Could not reach ' + host + ' (' + (code && plain[code] ? plain[code] : err.name === 'TimeoutError' ? 'no answer in time' : err.message) + ').');
}

/**
 * An MCP server's refusal said plainly. The client reports it with the whole
 * answer in the message, which is often a web page: "Cannot POST /" inside
 * its HTML. Whether the step is tried again stays as it was. The status stays
 * on the error as `code`: a sign-in looks for 401 to renew its token.
 */
function answered(address: string, err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  if (!(err instanceof Error) || typeof code !== 'number' || !err.message.startsWith('Streamable HTTP error:')) return err;
  let host = address;
  try {
    host = new URL(address).host;
  } catch {
    // Keep the address as given.
  }
  let message: string;
  if (code === 404 || code === 405 || code === -1) {
    // Nothing at this path, or something that is not an MCP server: usually the address is short of its last part.
    message = host + ' answered, but there is no MCP server at this address' + (code > 0 ? ' (it said ' + code + ')' : '') + '. Check the address on the Connectors page: an MCP server\'s address often ends in /mcp.';
  } else if (code === 401 || code === 403) {
    message = host + ' did not accept the credentials Nodstep has for it (it said ' + code + '). Sign in again or replace the credentials on the Connectors page.';
  } else {
    const said = err.message
      .replace(/^Streamable HTTP error:\s*(Error POSTing to endpoint:|Failed to open SSE stream:)?/, '')
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    message = host + ' answered with an error (' + code + ')' + (said ? ': ' + said.slice(0, 200) : '.');
  }
  return Object.assign(new Error(message), { code });
}

/**
 * How the connector signs in: `keyOf` names the person whose own credentials
 * it uses, if they are not the shared ones; `signedIn` says those are a
 * sign-in the person made themselves rather than a key an admin gave.
 */
export interface RemoteOptions {
  keyOf?: string;
  signedIn?: boolean;
}

/**
 * A person's own key or sign-in turned down: say whose, so the right person
 * puts it right. The shared credentials are never used instead. The status
 * stays on the error, so a refused sign-in can be renewed and tried once more.
 */
const ownKeyRefused = (address: string, options: RemoteOptions, status: number): StepError => {
  let host = address;
  try {
    host = new URL(address).host;
  } catch {
    // Keep the address as given.
  }
  const message = options.signedIn
    ? host + ' did not accept the sign-in of ' + options.keyOf + ' (it said ' + status + '). They can sign in again on their account page.'
    : host + ' did not accept ' + options.keyOf + '\'s own key (it said ' + status + '). A system admin can replace it under People\'s own keys on the Connectors page.';
  return Object.assign(new StepError(message), { code: status });
};

/* ---------- MCP ---------- */

function mcpConnector(settings: unknown, secrets: ConnectorSecrets | null, options: RemoteOptions): RemoteConnector {
  const { url } = McpSettingsSchema.parse(settings);

  // One connection per operation: simple, and nothing to keep alive between jobs that may be days apart.
  async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: 'nodstep', version: CURRENT_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: secrets?.headers ?? {} }, fetch: guardedFetch });
    try {
      await client.connect(transport, { timeout: TIMEOUT_MS });
      return await run(client);
    } catch (err) {
      const said = answered(url, err);
      const status = (said as { code?: unknown } | null)?.code;
      if (options.keyOf !== undefined && (status === 401 || status === 403)) throw ownKeyRefused(url, options, status);
      throw reachable(url, said);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    listActions: () =>
      withClient(async (client) => {
        const actions: RemoteAction[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: TIMEOUT_MS });
          for (const action of page.tools) {
            const readOnly = action.annotations?.readOnlyHint;
            actions.push({
              name: action.name,
              description: action.description ?? '',
              paramSchema: action.inputSchema as Record<string, unknown>,
              hint: readOnly === true ? 'read' : readOnly === false ? 'write' : null,
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return actions;
      }),

    call: (action, params, options) =>
      withClient(async (client) => {
        const meta = options?.idempotencyKey ? { _meta: { idempotencyKey: options.idempotencyKey } } : {};
        const result = await client.callTool({ name: action, arguments: params, ...meta }, undefined, { timeout: TIMEOUT_MS });
        const blocks = Array.isArray(result.content) ? (result.content as { type: string; text?: string; [key: string]: unknown }[]) : [];
        const text = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
          .slice(0, MAX_RESPONSE_CHARS);
        // The action itself reported a failure: trying again would not help.
        if (result.isError) throw new StepError('The action reported an error: ' + (text || 'no details given'));
        const files = mcpFiles(blocks, action);
        if (result.structuredContent !== undefined) return withFiles(result.structuredContent, files);
        // Only files, and no text: the answer is the files.
        if (files.length && !text.trim()) return withFiles({}, files);
        try {
          return withFiles(JSON.parse(text), files);
        } catch {
          return withFiles({ text }, files);
        }
      }),
  };
}

/* ---------- HTTP ---------- */

function httpConnector(settings: unknown, secrets: ConnectorSecrets | null, remote: RemoteOptions): RemoteConnector {
  const { baseUrl, actions } = HttpSettingsSchema.parse(settings);
  return {
    async listActions() {
      return actions.map((t) => ({
        name: t.name,
        description: t.description,
        paramSchema: t.paramSchema,
        // GET is conventionally a read; anything else may change data.
        hint: t.method === 'GET' ? 'read' : 'write',
      }));
    },

    async call(name, params, options) {
      const action = actions.find((t) => t.name === name);
      if (!action) throw new StepError('The connector has no action "' + name + '".');

      // Parameters named in the path go there; the rest go in the query string or the JSON body.
      const rest = { ...params };
      const path = action.path.replace(/\{(\w+)\}/g, (_, key: string) => {
        if (rest[key] === undefined || rest[key] === null) throw new StepError('The parameter "' + key + '" is needed for the address.');
        const raw = String(rest[key]);
        // "." and ".." move the address up a level even when encoded (%2e%2e), so they are refused.
        // So does a value with such a part inside it ("../x", "a/../b"): it is sent encoded, but some systems decode it.
        if (!raw.trim() || /^(\.|%2e){1,2}$/i.test(raw.trim()) || hasDotSegment(raw)) throw new StepError('The parameter "' + key + '" is not a valid part of an address: "' + raw + '".');
        const value = encodeURIComponent(raw);
        delete rest[key];
        return value;
      });
      const base = baseUrl.replace(/\/$/, '');
      const url = new URL(base + path);
      // The call never leaves the connector's own address.
      if (!(url.origin + url.pathname).startsWith(new URL(base).origin + new URL(base).pathname.replace(/\/$/, ''))) {
        throw new StepError('The address of "' + name + '" would leave the connector\'s own address.');
      }
      const hasBody = action.method !== 'GET' && action.method !== 'DELETE';
      if (!hasBody) {
        for (const [key, value] of Object.entries(rest)) {
          if (value !== undefined && value !== null) url.searchParams.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
        }
      }

      const response = await guardedFetch(url, {
        method: action.method,
        headers: {
          // JSON is wanted; a system that answers with a file, such as a PDF, may.
          Accept: 'application/json, */*;q=0.5',
          ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
          ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
          ...(secrets?.headers ?? {}),
        },
        body: hasBody ? JSON.stringify(rest) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      }).catch((err: unknown) => {
        throw reachable(baseUrl, err);
      });
      // A file: anything the system says is an attachment, or a document, picture or plain binary answer.
      // XML and other structured answers stay text, as they always were.
      const type = (response.headers.get('content-type') ?? '').toLowerCase();
      const disposition = response.headers.get('content-disposition');
      const declared = response.headers.get('content-length');
      if (response.ok && declared !== '0' && (/^\s*attachment/i.test(disposition ?? '') || (FILE_TYPES.test(type) && !/json|xml/.test(type)))) {
        const name = dispositionName(disposition) || action.name;
        const content = await readUpTo(response, config.FILE_MAX_MB * 1024 * 1024);
        if (content === null) return withFiles({}, [{ filename: name, contentType: type, content: Buffer.alloc(0), refused: tooLarge(name) }]);
        // An empty answer is no file.
        if (content.length) return withFiles({}, [{ filename: name, contentType: type, content }]);
        return {};
      }
      // A character is at most four bytes.
      const text = (await readTextUpTo(response, MAX_RESPONSE_CHARS * 4)).slice(0, MAX_RESPONSE_CHARS);
      if (!response.ok) {
        if (remote.keyOf !== undefined && (response.status === 401 || response.status === 403)) throw ownKeyRefused(baseUrl, remote, response.status);
        const message = 'The system answered ' + response.status + (text ? ': ' + text.slice(0, 300) : '');
        // A server fault may pass; a rejected request will not.
        if (response.status >= 500 || response.status === 429) throw new Error(message);
        throw new StepError(message);
      }
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    },
  };
}

export function remoteConnector(type: 'builtin' | 'mcp' | 'http', settings: unknown, secrets: ConnectorSecrets | null, options: RemoteOptions = {}): RemoteConnector {
  if (type === 'mcp') return mcpConnector(settings, secrets, options);
  if (type === 'http') return httpConnector(settings, secrets, options);
  throw new Error('Not a remote connector: ' + type);
}
