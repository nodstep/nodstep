import { promises as dns } from 'node:dns';
import { eq } from 'drizzle-orm';
import { dkimVerify } from 'mailauth';
import { config } from '../config';
import { db } from '../db/client';
import { users } from '../db/schema';
import { isUsable, loadUser } from '../services/users';
import { ownAddress } from './outbound';
import type { InboundEmail } from './parse';

const headerName = (key: string): string => key.replace(/(^|-)(\w)/g, (_m, dash: string, c: string) => dash + c.toUpperCase());

export type Verification =
  /**
   * `recipientSigned` is false when it is not shown that the sender wrote this email to the
   * AI mailbox, as it now reads. That is so when the sender's signature does not cover the
   * To or Cc line that names the AI mailbox, as with some mail services, or does not cover
   * its Subject or its Message-ID. The email is genuinely theirs, but it may have been
   * written to someone else and passed on, or sent again with those lines changed, so it is
   * acted on only once the sender confirms it.
   */
  | { ok: true; userId: string; email: string; recipientSigned: boolean }
  | { ok: false; reason: string };

/** A header with its (nested) comments and its quoted strings taken out, as RFC 8601 reads it. */
export function withoutCommentsAndQuotes(header: string): string {
  let out = '';
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    const c = header[i]!;
    if (c === '\\' && (quoted || depth > 0)) {
      i++;
      continue;
    }
    if (quoted) {
      if (c === '"') quoted = false;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && depth > 0) depth--;
    else if (depth === 0) {
      if (c === '"') quoted = true;
      else out += c;
    }
  }
  return out;
}

/**
 * What the company's own receiving mail server found, one result to an entry.
 *
 * Only the topmost Authentication-Results header that carries the trusted
 * server's name is read. Anyone can put such a header into a message they
 * send; the receiving server adds its own above all others and removes
 * forgeries that use its name.
 */
function trustedResults(headers: string[], trustedId: string | undefined): string[] | null {
  if (!trustedId) return null;
  for (const raw of headers) {
    // Comments and quoted strings can hold anything the sender chose, such as an envelope
    // address with ";dmarc=pass" in it, so they are removed before the header is read.
    const header = withoutCommentsAndQuotes(raw);
    const [id, ...results] = header.split(';');
    if (id?.trim().split(/\s+/)[0]?.toLowerCase() !== trustedId.toLowerCase()) continue;
    return results.map((r) => r.trim());
  }
  return null;
}

/** The DMARC verdict of the company's own receiving mail server. */
export function dmarcVerdict(headers: string[], trustedId: string | undefined): { result: string; domain: string } | null {
  const results = trustedResults(headers, trustedId);
  if (!results) return null;
  const found = results.filter((r) => /^dmarc=/i.test(r));
  // A mail server gives one DMARC result. More than one means something was slipped in.
  if (found.length > 1) return { result: 'fail', domain: '' };
  const dmarc = found[0];
  if (!dmarc) return { result: 'none', domain: '' };
  return {
    result: dmarc.match(/^dmarc=(\w+)/i)?.[1]?.toLowerCase() ?? 'none',
    domain: dmarc.match(/header\.from=([^\s;]+)/i)?.[1]?.toLowerCase() ?? '',
  };
}

/**
 * Whether the company's receiving mail server took the message straight from the sender's
 * own mail system: its SPF check passed for an envelope sender in the sender's domain, or
 * a subdomain of it. A genuine email that someone else sends again arrives from their mail
 * system, under their envelope sender, so it does not pass this.
 */
export function deliveredBySender(headers: string[], trustedId: string | undefined, domain: string): boolean {
  const results = trustedResults(headers, trustedId) ?? [];
  const found = results.filter((r) => /^spf=/i.test(r));
  if (found.length !== 1 || !/^spf=pass(\s|$)/i.test(found[0]!)) return false;
  let mailFrom = found[0]!.match(/smtp\.mailfrom=([^\s;]+)/i)?.[1]?.toLowerCase() ?? '';
  if (!mailFrom) {
    // Some servers give the envelope sender as "envelope-from=", in a part of its own after
    // the SPF result, beside the client's address and greeting. It is read only from those
    // parts, and only when there is one: the sender chooses the greeting, and could write a
    // second "envelope-from" into it.
    const at = results.indexOf(found[0]!);
    let end = at + 1;
    while (end < results.length && /^(client-ip|envelope-from|helo)=/i.test(results[end]!)) end++;
    const given = results.slice(at + 1, end).filter((r) => /^envelope-from=/i.test(r));
    const all = results.filter((r) => /envelope-from=/i.test(r));
    if (given.length === 1 && all.length === 1) mailFrom = given[0]!.match(/^envelope-from=(\S+)$/i)?.[1]?.toLowerCase() ?? '';
  }
  const from = mailFrom.slice(mailFrom.lastIndexOf('@') + 1);
  return Boolean(domain) && (from === domain || from.endsWith('.' + domain));
}

/** Who checks that a sender is genuine: Nodstep itself, or the receiving mail server. */
export const senderCheck = (): 'nodstep' | 'server' => config.SENDER_CHECK ?? (config.TRUSTED_AUTHSERV_ID ? 'server' : 'nodstep');

type Resolver = (name: string, type: string) => Promise<unknown>;
const lookUp: Resolver = (name, type) => dns.resolve(name, type);
let resolver = lookUp;
/** Tests answer the DNS questions themselves. */
export const setDkimResolver = (to: Resolver | null): void => void (resolver = to ?? lookUp);

/** The address the AI mailbox receives at: the address it sends from, and its login when that is an address. */
function mailboxAddresses(): string[] {
  const login = config.IMAP_USER?.trim().toLowerCase();
  return [ownAddress(), ...(login?.includes('@') ? [login] : [])];
}

/** Which of To and Cc name the AI mailbox. */
function headersNamingMailbox(email: InboundEmail): ('to' | 'cc')[] {
  const own = mailboxAddresses();
  return [
    ...(email.toHeader.some((a) => own.includes(a)) ? (['to'] as const) : []),
    ...(email.ccHeader.some((a) => own.includes(a)) ? (['cc'] as const) : []),
  ];
}

const NOT_ADDRESSED =
  'The email was not addressed to the AI mailbox in its To or Cc line, so it may be an old email sent again by someone else. Send requests to the AI mailbox directly, not as a blind copy (Bcc).';

/** Besides the To or Cc line, what a signature must cover for the email to count as written to the AI mailbox as it reads. */
const ALSO_SIGNED = ['subject', 'message-id'];

/**
 * Nodstep's own check: the message carries a valid DKIM signature made by
 * the sender's own domain. That is what DMARC accepts, held to the strict
 * form: the signing domain is the domain of the From address itself, not a
 * parent or a subdomain, whatever policy the domain publishes. SPF is not
 * used, because it can only be judged while the message is being delivered.
 *
 * The signature must also cover the From header the reader sees (alignment).
 * Whether it covers the To or Cc header that names the AI mailbox, and the
 * Subject and Message-ID, is reported. Without the first, anyone who received
 * a genuine email from an employee could send it again to the AI mailbox.
 * Without the others, anyone holding a genuine email to the AI mailbox could
 * send it again as a new message, about something else. So such an email
 * needs the sender's confirmation before it counts as their request.
 */
export async function dkimCheck(
  raw: Buffer | string,
  domain: string,
  addressedIn: ('to' | 'cc')[],
): Promise<{ ok: true; recipientSigned: boolean } | { ok: false; reason: string }> {
  const problem = (reason: string) => ({ ok: false as const, reason });
  let results;
  try {
    ({ results } = await dkimVerify(raw, { resolver: resolver as never, rejectRsaSha1: true }));
  } catch (err) {
    console.error('Could not check the DKIM signature', err);
    return problem('The signature of the sender\'s mail system could not be checked, so the email may be forged.');
  }
  const own = results.filter((r) => r.signingDomain?.toLowerCase() === domain);
  if (!own.length) {
    return problem('The email was not signed by the sender\'s own mail system (' + domain + '), so it may be forged. That mail system needs DKIM signing turned on.');
  }
  // Part of the body left unsigned could be replaced by anyone on the way.
  const passed = own.filter((r) => r.status.result === 'pass' && !r.canonBodyLengthLimited);
  if (passed.length) {
    // The signature must be for the From header the reader sees, not another one.
    const aligned = passed.filter((r) => typeof r.status.aligned === 'string' && r.status.aligned.toLowerCase() === domain);
    if (!aligned.length) return problem('The signature of the sender\'s mail system does not cover the sender shown on the email, so it may be forged.');
    const signed = (r: (typeof aligned)[number]) => (r.signingHeaders?.keys ?? '').toLowerCase().split(':').map((k) => k.trim());
    // One signature must cover all of it: who it was sent to, what it is about and which message it is.
    return { ok: true, recipientSigned: aligned.some((r) => addressedIn.some((h) => signed(r).includes(h)) && ALSO_SIGNED.every((h) => signed(r).includes(h))) };
  }
  if (own.some((r) => r.status.result === 'temperror')) {
    return problem('The signing key of the sender\'s mail system could not be looked up just now, so the email could not be shown to be genuine. Send it again.');
  }
  return problem('The signature of the sender\'s mail system does not match the email, so it may be forged or was changed on the way (DKIM: ' + own[0]!.status.result + ').');
}

/**
 * Accept an instruction only from an active user whose message is shown to
 * come from their own domain (DMARC, or Nodstep's own DKIM check), and who
 * is in a company domain or listed by address.
 * Matching the From address alone is not enough, because it can be forged.
 */
export async function verifySender(email: InboundEmail, raw: Buffer | string): Promise<Verification> {
  if (email.from.length !== 1) return { ok: false, reason: 'The email does not have exactly one sender.' };
  if (email.repeatedHeaders.length) {
    return { ok: false, reason: 'The email has more than one ' + email.repeatedHeaders.map(headerName).join(', ') + ' line, so it may be forged.' };
  }
  const from = email.from[0]!;
  const domain = from.split('@')[1] ?? '';

  // A sender is let in by their company domain, or because this one address is listed by name.
  const listed = config.COMPANY_EMAIL_ADDRESSES.includes(from);
  if (config.COMPANY_EMAIL_DOMAINS.length === 0 && config.COMPANY_EMAIL_ADDRESSES.length === 0) {
    return { ok: false, reason: 'No company email domain or allowed address is set, so no sender can be accepted. Add them under Settings, in Email.' };
  }
  if (!listed && !config.COMPANY_EMAIL_DOMAINS.includes(domain)) return { ok: false, reason: 'The sender is outside the company.' };
  const addressedIn = headersNamingMailbox(email);
  if (!addressedIn.length) return { ok: false, reason: NOT_ADDRESSED };

  if (senderCheck() === 'nodstep') {
    const checked = await dkimCheck(raw, domain, addressedIn);
    if (!checked.ok) return checked;
    return activeUser(from, checked.recipientSigned);
  }

  const verdict = dmarcVerdict(email.authenticationResults, config.TRUSTED_AUTHSERV_ID);
  if (!verdict) return { ok: false, reason: 'Your mail server did not say whether the sender is genuine. Under Settings, in Email, check the name of the mail server that checks incoming mail, or let Nodstep check senders itself.' };
  if (verdict.result !== 'pass') return { ok: false, reason: 'The email could not be shown to come from the sender\'s own mail system, so it may be forged (DMARC: ' + verdict.result + ').' };
  if (verdict.domain !== domain) return { ok: false, reason: 'The email was confirmed for a different domain than the sender\'s address, so it may be forged.' };

  // The verdict says the email is genuinely the sender's, not that they sent it here. It is
  // theirs to the AI mailbox when it came straight from their own mail system, or when their
  // signature covers who it was sent to. Otherwise someone else may have sent it again.
  if (deliveredBySender(email.authenticationResults, config.TRUSTED_AUTHSERV_ID, domain)) return activeUser(from, true);
  const checked = await dkimCheck(raw, domain, addressedIn);
  return activeUser(from, checked.ok && checked.recipientSigned);
}

async function activeUser(from: string, recipientSigned: boolean): Promise<Verification> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.email, from));
  const user = row ? await loadUser(db, row.id) : null;
  if (!user || !isUsable(user)) return { ok: false, reason: 'The sender is not an active user.' };
  return { ok: true, userId: user.id, email: user.email, recipientSigned };
}
