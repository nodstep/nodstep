/**
 * The fetch used for connectors: their own address, and the sign-in service
 * their server points to.
 *
 * A system admin chooses a connector's address, and may choose one inside the
 * company network. But the server at that address chooses where its sign-in
 * service is, and the name of any address can be pointed somewhere else at any
 * time. So every connection is checked when it is made, by the address it
 * really goes to: link-local addresses (where clouds keep their metadata
 * service), unspecified, multicast and reserved addresses are never reached.
 * The check is made in the name lookup the connection itself uses, so the name
 * cannot point elsewhere between the check and the connection.
 */
import { lookup, type LookupAddress, type LookupAllOptions } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { StepError } from '../engine/types';
import { addressKind } from './addresses';

const BLOCKED = 'ENODAPI_BLOCKED';

const refusal = (host: string, address: string): string =>
  host === address
    ? 'Nodstep never connects to ' + address + ': it is a link-local or reserved address, such as a cloud\'s metadata service.'
    : host + ' points to ' + address + ', a link-local or reserved address, such as a cloud\'s metadata service. Nodstep never connects there.';

const blocked = (host: string, address: string) => Object.assign(new Error(refusal(host, address)), { code: BLOCKED });

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** A name lookup that refuses the name when any address it gives is never to be reached. */
function checkedLookup(hostname: string, options: LookupAllOptions | Record<string, unknown>, callback: LookupCallback): void {
  lookup(hostname, { ...(options as object), all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    const never = addresses.find((a) => addressKind(a.address) === 'never');
    if (never) return callback(blocked(hostname, never.address), []);
    if ((options as { all?: boolean }).all) return callback(null, addresses);
    const first = addresses[0];
    if (!first) return callback(Object.assign(new Error('No address for ' + hostname), { code: 'ENOTFOUND' }), []);
    callback(null, first.address, first.family);
  });
}

const agent = new Agent({ connect: { lookup: checkedLookup as never } });

/** Fetch, for connectors and their sign-in services. A refused address is a StepError: trying again would not help. */
export async function guardedFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // An address written as numbers is connected to without a name lookup, so it is checked here.
  if (isIP(host) && addressKind(host) === 'never') throw new StepError(refusal(host, host));
  try {
    return (await undiciFetch(url, { ...(init as object), dispatcher: agent })) as unknown as Response;
  } catch (err) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code === BLOCKED) throw new StepError(cause.message ?? 'The address is not allowed.');
    throw err;
  }
}
