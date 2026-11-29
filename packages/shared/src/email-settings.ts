/**
 * Email settings a system admin manages in the web UI: the AI mailbox staff
 * write to, how the platform reads it and sends from it, and which senders
 * count as the company. Until they are saved here, the values from the
 * server's environment apply.
 */
import { z } from 'zod';

const host = z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9.\-_[\]:]+$/, 'Give a server name, for example imap.example.com.');
const port = z.number().int().min(1).max(65535);
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'Give a domain such as example.com, without @.');

/** How the platform reads the AI mailbox (IMAP). */
export const IncomingMailSchema = z
  .object({
    host,
    port: port.default(993),
    /** TLS from the start. Turn off only for a test server. */
    secure: z.boolean().default(true),
    username: z.string().trim().min(1).max(254),
    /** Leave out to keep the password already stored. */
    password: z.string().min(1).max(1000).optional(),
    folder: z.string().trim().min(1).max(200).default('INBOX'),
  })
  .strict();

/** How the platform sends mail (SMTP). */
export const OutgoingMailSchema = z
  .object({
    host,
    port: port.default(587),
    /**
     * "tls": encrypted from the start (usually port 465). "starttls": must be
     * upgraded to encrypted after connecting (usually 587). "auto": encrypted
     * if the server offers it. "none": never encrypted, for test servers.
     */
    security: z.enum(['tls', 'starttls', 'auto', 'none']).default('starttls'),
    /** Empty: the server needs no sign-in. */
    username: z.string().trim().max(254).default(''),
    /** Leave out to keep the password already stored. */
    password: z.string().min(1).max(1000).optional(),
  })
  .strict();

export const EmailSettingsSchema = z
  .object({
    /** The address staff write to and the platform sends from, for example ai@example.com. */
    address: z.string().trim().toLowerCase().email('Give a full email address, for example ai@example.com.').max(254),
    /** The name shown next to it, for example "Nodstep". */
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[^<>"\r\n]+$/, 'The name cannot contain <, > or quotation marks.'),
    /**
     * The company's email domains. Anyone in them who is also a user can
     * instruct the AI, and mail to them counts as inside the company.
     */
    domains: z.array(domain).max(50).default([]),
    /**
     * Single addresses that may instruct the AI although their domain is not
     * the company's, for example a personal Gmail address used for work. The
     * rest of that domain stays outside the company.
     */
    addresses: z.array(z.string().trim().toLowerCase().email('Give full email addresses, for example name@gmail.com.').max(254)).max(200).default([]),
    /**
     * The name the receiving mail server writes at the start of the
     * Authentication-Results header. Only its DMARC verdict is trusted.
     */
    authservId: z.string().trim().max(255).default(''),
    /**
     * Who checks that a sender is genuine. "nodstep": Nodstep checks the
     * sender's DKIM signature itself, which works with any mailbox. "server":
     * the receiving mail server's verdict is read, as named in authservId.
     * Left out: "server" when authservId is given, "nodstep" otherwise.
     */
    senderCheck: z.enum(['nodstep', 'server']).optional(),
    /**
     * Whether Nodstep may email people outside the company, such as
     * customers and suppliers. Off: every email goes only to users and to
     * company addresses, whatever a workflow says.
     */
    outsideEmail: z.boolean().default(false),
    /** Null: the platform does not read a mailbox. */
    incoming: IncomingMailSchema.nullable(),
    /** Null: the platform sends no email; messages are written to the server log. */
    outgoing: OutgoingMailSchema.nullable(),
  })
  .strict()
  .refine((s) => s.incoming === null || s.senderCheck !== 'server' || s.authservId.length > 0, {
    path: ['authservId'],
    message: 'Give the name of the mail server that checks who sent each message (see the hint under it), or let Nodstep check senders itself.',
  })
  .refine((s) => s.incoming === null || s.domains.length + s.addresses.length > 0, {
    path: ['domains'],
    message: 'Give at least one company domain or one address that may write to the AI: otherwise every message is quarantined.',
  });
export type EmailSettingsInput = z.input<typeof EmailSettingsSchema>;

/** Whether mail from this address may give the AI instructions: its domain, or the address itself, is allowed. */
export function mayEmailTheAi(email: string, allowed: { domains: string[]; addresses: string[] }): boolean {
  const address = email.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf('@') + 1);
  return allowed.domains.includes(domain) || allowed.addresses.includes(address);
}

export interface EmailSettingsDto {
  /** Where the values in force come from: saved here, or the server's environment. */
  source: 'saved' | 'environment';
  address: string;
  displayName: string;
  domains: string[];
  addresses: string[];
  authservId: string;
  senderCheck: 'nodstep' | 'server';
  outsideEmail: boolean;
  incoming: { host: string; port: number; secure: boolean; username: string; folder: string; hasPassword: boolean } | null;
  outgoing: { host: string; port: number; security: 'tls' | 'starttls' | 'auto' | 'none'; username: string; hasPassword: boolean } | null;
  /** False: the server has no encryption key, so passwords cannot be saved here yet. */
  canStorePasswords: boolean;
  /** The built-in mail catcher, for trying Nodstep: it keeps every email instead of delivering it. Null when there is none. */
  mailCatcher: { host: string; port: number; url?: string } | null;
}

export interface MailTestResult {
  ok: boolean;
  /** Incoming: how many messages the folder holds. */
  messages?: number;
  /** Outgoing: where the test message was sent. */
  sentTo?: string;
  error?: string;
}
