/**
 * The fetch used for connectors (their own address, and the sign-in service
 * their server points to) and for an AI server of the admin's choosing.
 *
 * A system admin chooses a connector's address, and may choose one inside the
 * company network. But the server at that address chooses where its sign-in
 * service is, and the name of any address can be pointed somewhere else at any
 * time. So every connection is checked when it is made, by the address it
 * really goes to: link-local addresses (where clouds keep their metadata
 * service), unspecified, multicast and reserved addresses are never reached.
 * The check is made in the name lookup the connection itself uses, so the name
 * cannot point elsewhere between the check and the connection.
 *
 * With several companies hosted, a company's system admin is not the person
 * who runs the server, and the network inside is the server's, not the
 * company's. So addresses inside a network are then refused as well, except
 * for the hosts whoever runs the server listed in INSIDE_HOSTS.
 */
import { lookup, type LookupAddress, type LookupAllOptions } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { config } from '../config';
import { StepError } from '../engine/types';
import { isMultiTenant } from '../tenancy';
import { addressKind } from './addresses';

const BLOCKED = 'ENODAPI_BLOCKED';

/**
 * Whether the company at work may reach this host at an address inside a network. One
 * company: yes, its system admin chose the address. Several hosted: only a host that
 * whoever runs the server listed.
 */
export function insideAllowed(host: string): boolean {
  return !isMultiTenant() || config.INSIDE_HOSTS.includes(host.replace(/^\[|\]$/g, '').toLowerCase());
}

/** Why an address is not connected to, or null when it may be. */
function refusal(host: string, address: string, inside: boolean): string | null {
  const kind = addressKind(address);
  if (kind === 'never') {
    return host === address
      ? 'Nodstep never connects to ' + address + ': it is a link-local or reserved address, such as a cloud\'s metadata service.'
      : host + ' points to ' + address + ', a link-local or reserved address, such as a cloud\'s metadata service. Nodstep never connects there.';
  }
  if (kind === 'inside' && !inside) {
    return (
      (host === address ? address + ' is' : host + ' points to ' + address + ',') +
      ' an address inside the network of the server Nodstep runs on. With several companies hosted, only whoever runs the server can allow it, by listing ' +
      host +
      ' in INSIDE_HOSTS.'
    );
  }
  return null;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A name lookup that refuses the name when any address it gives is not to be reached. */
const checkedLookup =
  (inside: boolean) =>
  (hostname: string, options: LookupAllOptions | Record<string, unknown>, callback: LookupCallback): void => {
    lookup(hostname, { ...(options as object), all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      for (const a of addresses) {
        const refused = refusal(hostname, a.address, inside);
        if (refused) return callback(Object.assign(new Error(refused), { code: BLOCKED }), []);
      }
      if ((options as { all?: boolean }).all) return callback(null, addresses);
      const first = addresses[0];
      if (!first) return callback(Object.assign(new Error('No address for ' + hostname), { code: 'ENOTFOUND' }), []);
      callback(null, first.address, first.family);
    });
  };

/**
 * Two sets of connections, never mixed: a connection that was allowed to an address inside
 * a network is kept open for reuse, and must not be reused by a request that is not allowed one.
 */
const agentPair = (options: Agent.Options = {}) => ({
  inside: new Agent({ ...options, connect: { lookup: checkedLookup(true) as never } }),
  publicOnly: new Agent({ ...options, connect: { lookup: checkedLookup(false) as never } }),
});
const agents = agentPair();
/**
 * For AI servers: a model on a computer of the company's own can take many minutes to
 * answer, and nothing arrives before the answer is complete. Without this, the connection
 * is given up after five minutes. The caller sets its own time limit.
 */
const patientAgents = agentPair({ headersTimeout: 0, bodyTimeout: 0 });

/** Fetch, for connectors, their sign-in services and lists of models. A refused address is a StepError: trying again would not help. */
export const guardedFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => checkedFetch(agents, input, init);

/** The same, for a model's answers: it waits for as long as the caller does, so the caller must give a signal that ends it. */
export const patientFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => checkedFetch(patientAgents, input, init);

async function checkedFetch(pair: typeof agents, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const inside = insideAllowed(host);
  // An address written as numbers is connected to without a name lookup, so it is checked here.
  const refused = isIP(host) ? refusal(host, host, inside) : null;
  if (refused) throw new StepError(refused);
  try {
    return (await undiciFetch(input as never, { ...(init as object), dispatcher: inside ? pair.inside : pair.publicOnly })) as unknown as Response;
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code === BLOCKED) throw new StepError(cause.message ?? 'The address is not allowed.');
    throw err;
  }
}
