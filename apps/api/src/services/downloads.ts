/**
 * "Download a file": fetch a file from a link another system gave, such as
 * a signed storage link, and keep it with the job. A download that fetched any address would let a workflow, or
 * an AI tricked by an email, make the server reach places it must not: the
 * cloud's metadata address, internal admin pages, other systems. So:
 *
 * - it fetches only from the hosts a system admin allowed for the connector
 *   named in the step: the connector's own host, and those listed on the
 *   Connectors page;
 * - https only, unless the admin allowed plain http for that one host;
 * - the name is looked up once and the connection goes to that address, so
 *   the name cannot point elsewhere between the check and the download;
 * - an address inside a network (private, loopback) is refused unless the
 *   admin named that exact host, and, with several companies hosted, unless
 *   whoever runs the server allowed it too; link-local and metadata
 *   addresses always;
 * - redirects are followed only to allowed hosts, at most three;
 * - the connector's credentials go only to its own server;
 * - size and time are limited.
 */
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { eq } from 'drizzle-orm';
import type { DownloadHost, JobFileHandle } from '@nodstep/shared';
import { config } from '../config';
import { db } from '../db/client';
import { connectors } from '../db/schema';
import { StepError } from '../engine/types';
import { addressKind } from './addresses';
import { insideAllowed } from './guarded-fetch';
import { signInHeaders, type Requester } from './connector-oauth';

export { addressKind };
import { keepFiles } from './job-files';

const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const MB = 1024 * 1024;

/* ---------- Which hosts are allowed ---------- */

export interface Allowed {
  /** Allowed over plain http. */
  http: boolean;
  /** Named exactly, so an address inside the network is accepted for it. */
  exact: boolean;
  /** The connector's own server: its credentials may be sent. */
  own: boolean;
}

const defaultPort = (protocol: string) => (protocol === 'http:' ? '80' : '443');
/** "host" or "host:port", without the usual port. */
const hostKey = (url: URL) => url.hostname.toLowerCase().replace(/^\[|\]$/g, '') + (url.port && url.port !== defaultPort(url.protocol) ? ':' + url.port : '');

/** Whether the connector allows this address, and on what terms. Null: not allowed. */
export function allowedFor(url: URL, connectorAddress: string, listed: DownloadHost[]): Allowed | null {
  const key = hostKey(url);
  let own: URL | null = null;
  try {
    own = new URL(connectorAddress);
  } catch {
    // A connector without a usable address has no own host.
  }
  // The connector's own server: the address a system admin gave it, on that same scheme or https.
  if (own && hostKey(own) === key && (url.protocol === own.protocol || url.protocol === 'https:')) {
    return { http: own.protocol === 'http:', exact: true, own: url.protocol === own.protocol };
  }
  for (const listedEntry of listed) {
    // "files.example.com:443" is the same host as "files.example.com" over https.
    const entry = { ...listedEntry, host: listedEntry.host.replace(new RegExp(':' + defaultPort(url.protocol) + '$'), '') };
    if (entry.host === key) return { http: entry.allowHttp, exact: true, own: false };
    // "*.example.com" covers names under example.com, never example.com itself, and never an address inside the network.
    if (entry.host.startsWith('*.') && key.endsWith(entry.host.slice(1)) && key.length > entry.host.length - 1) return { http: false, exact: false, own: false };
  }
  return null;
}

/* ---------- The download ---------- */

interface Fetched {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** The addresses the name points to, all checked. The connection is then made to exactly these. */
async function checkedAddresses(url: URL, allowed: Allowed): Promise<{ address: string; family: 4 | 6 }[]> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let found: { address: string; family: number }[];
  try {
    found = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not look up ' + host + '.');
  }
  // Every address the name has must pass: otherwise a name could list a harmless address and a forbidden one.
  for (const { address } of found) {
    const kind = addressKind(address);
    if (kind === 'never') throw new StepError(host + ' points to an address Nodstep never downloads from (' + address + ').');
    if (kind === 'inside' && !allowed.exact) {
      throw new StepError(host + ' points to an address inside a network (' + address + '). A system admin can allow it by listing ' + host + ' itself, not *., for the connector on the Connectors page.');
    }
    // With several companies hosted, the network inside is the server's, not the company's.
    if (kind === 'inside' && !insideAllowed(host)) {
      throw new StepError(host + ' points to an address inside the network of the server Nodstep runs on (' + address + '). With several companies hosted, only whoever runs the server can allow it, by listing ' + host + ' in INSIDE_HOSTS.');
    }
  }
  // Connect to the address as found; it was judged by the IPv4 address it carries, if any.
  return found.map(({ address }) => ({ address, family: isIP(address) === 6 ? (6 as const) : (4 as const) }));
}

/** A connection that could not be made at all: the next address of the name may work. */
class Unreachable extends Error {}

function fileTooLarge(host: string): StepError {
  return new StepError('The file at ' + host + ' is larger than the ' + config.FILE_MAX_MB + ' MB a job may keep. A system admin can change the limit under Settings.');
}

/** One GET, to the checked address, reading at most `limit` bytes. */
function getOnce(url: URL, pinned: { address: string; family: 4 | 6 }, headers: Record<string, string>, limit: number): Promise<Fetched> {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'GET',
        headers: { Accept: '*/*', 'User-Agent': 'Nodstep', ...headers },
        // The connection goes to the address that was checked, whatever the name says now. The certificate is still checked against the name.
        lookup: (_host, options, callback) => {
          if ((options as { all?: boolean }).all) (callback as (e: null, a: { address: string; family: number }[]) => void)(null, [pinned]);
          else (callback as (e: null, a: string, f: number) => void)(null, pinned.address, pinned.family);
        },
        servername: isIP(url.hostname) ? undefined : url.hostname,
        timeout: TIMEOUT_MS,
        agent: false,
      },
      (res) => {
        const declared = Number(res.headers['content-length']);
        if (res.statusCode && res.statusCode < 300 && declared > limit) {
          res.destroy();
          return reject(fileTooLarge(url.hostname));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) {
            res.destroy();
            reject(fileTooLarge(url.hostname));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    // A whole download takes at most this long, even from a server that sends a byte now and then.
    const deadline = setTimeout(() => req.destroy(new Error('The download from ' + url.hostname + ' took longer than ' + TIMEOUT_MS / 1000 + ' seconds.')), TIMEOUT_MS);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new Error('No answer from ' + url.hostname + ' in ' + TIMEOUT_MS / 1000 + ' seconds.')));
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err instanceof StepError) return reject(err);
      const message = 'Could not download from ' + url.hostname + ': ' + err.message;
      reject(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'].includes(err.code ?? '') ? new Unreachable(message) : new Error(message));
    });
    req.end();
  });
}

/** The file name a "Content-Disposition" header gives, if any. */
function dispositionName(header: string | undefined): string {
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

function nameFromPath(url: URL): string {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Download the file at `url` for a step, under the rules of the connector it names, and keep it with the job. */
export async function downloadFile(
  params: { url: unknown; connector: unknown; filename?: unknown },
  owner: { jobId: string; nodeId: string; requester: { id: string; email: string; name?: string }; keyOf?: Requester },
): Promise<{ files: JobFileHandle[]; from: string }> {
  const [connector] = await db.select().from(connectors).where(eq(connectors.name, String(params.connector ?? '')));
  if (!connector || connector.type === 'builtin') {
    throw new StepError('There is no connector called "' + String(params.connector) + '". Name the connector the link came from; its settings decide where files may be downloaded from.');
  }
  if (connector.status !== 'active') throw new StepError('The connector "' + connector.name + '" is disabled.');
  const address = String((connector.settings as { url?: unknown; baseUrl?: unknown }).url ?? (connector.settings as { baseUrl?: unknown }).baseUrl ?? '');

  let url: URL;
  try {
    url = new URL(String(params.url ?? '').trim());
  } catch {
    throw new StepError('"' + String(params.url).slice(0, 200) + '" is not a web address to download from.');
  }
  if (url.username || url.password) throw new StepError('A download address may not carry a user name or password.');

  const limit = config.FILE_MAX_MB * MB;
  // Once another host has sent the download on, the address is that host's choice, even when it
  // points back at the connector's own server. The credentials are not sent to an address
  // another host chose.
  let onlyOwnSoFar = true;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new StepError('Only https:// addresses can be downloaded from.');
    const allowed = allowedFor(url, address, connector.downloadHosts);
    if (!allowed) {
      throw new StepError(
        (hop === 0 ? 'Files are not downloaded from ' : 'The download was sent on to ') + hostKey(url) + ', which is not allowed for ' + connector.name + '. ' +
          'A system admin can add it to the hosts files may be downloaded from, for this connector on the Connectors page.',
      );
    }
    if (url.protocol === 'http:' && !allowed.http) {
      throw new StepError('Files from ' + hostKey(url) + ' are downloaded over https only. A system admin can allow plain http for that host on the Connectors page.');
    }
    const addresses = await checkedAddresses(url, allowed);
    // The connector's credentials go to its own server only, never to another host: the own key of
    // the person the step acts for where they have one, otherwise the connector's shared credentials.
    onlyOwnSoFar &&= allowed.own;
    const headers = onlyOwnSoFar ? await signInHeaders(connector, owner.keyOf ?? { userId: owner.requester.id, name: owner.requester.name ?? owner.requester.email }) : {};
    let got: Fetched | null = null;
    for (const [n, pinned] of addresses.entries()) {
      try {
        got = await getOnce(url, pinned, headers, limit);
        break;
      } catch (err) {
        // Like a browser, try the name's next address when one cannot be reached at all.
        if (!(err instanceof Unreachable) || n === addresses.length - 1) throw err instanceof Unreachable ? new Error(err.message) : err;
      }
    }
    if (!got) throw new Error('Could not download from ' + url.hostname + '.');

    if (got.status >= 300 && got.status < 400 && got.headers.location) {
      if (hop >= MAX_REDIRECTS) throw new StepError('The download was sent on more than ' + MAX_REDIRECTS + ' times, so it was stopped.');
      url = new URL(got.headers.location, url);
      continue;
    }
    if (got.status < 200 || got.status >= 300) {
      const message = hostKey(url) + ' answered ' + got.status + ' to the download.';
      // A server fault may pass; a refusal (an expired link, say) will not.
      if (got.status >= 500 || got.status === 429) throw new Error(message);
      throw new StepError(message + (got.status === 403 || got.status === 410 ? ' The link may have run out; make it again just before downloading.' : ''));
    }

    const filename = String(params.filename ?? '').trim() || dispositionName(got.headers['content-disposition']) || nameFromPath(url) || 'download';
    const files = await keepFiles([{ filename, contentType: String(got.headers['content-type'] ?? ''), content: got.body }], {
      ...owner,
      source: 'download',
      origin: hostKey(url),
      connectorId: connector.id,
    });
    return { files, from: hostKey(url) };
  }
}
