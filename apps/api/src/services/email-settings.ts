/**
 * Email settings managed in the web UI by a system admin: the AI mailbox,
 * how it is read and sent from, and which senders count as the company.
 *
 * They are stored in the company's own database, with passwords encrypted,
 * and loaded into memory as overrides of the server's environment. Every
 * part of the program reads them through `config`, so nothing else needs to
 * know where a value came from. Until an admin saves them, the environment
 * applies as before.
 */
import { and, eq, or } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { EmailSettingsSchema, type EmailSettingsDto, type MailTestResult } from '@nodstep/shared';
import { z } from 'zod';
import { audit, type Actor } from '../audit';
import { config, type Settings } from '../config';
import { db } from '../db/client';
import { sharedMailboxes } from '../db/schema';
import { HttpError } from '../errors';
import { testMailbox } from '../gateway/imap';
import { senderCheck } from '../gateway/verify';
import { plainMailError } from '../mailer';
import { decryptSecrets, encryptSecrets } from './secrets';
import { deleteSection, readSection, refreshSettings, registerSection, writeSection } from './settings-store';

type Input = z.infer<typeof EmailSettingsSchema>;

/** What is kept in the database. Passwords are encrypted; everything else is plain. */
interface Stored {
  address: string;
  displayName: string;
  domains: string[];
  /** Absent in settings saved before single addresses could be listed. */
  addresses?: string[];
  authservId: string;
  /** Absent in settings saved before it could be chosen: the mail server, when its name was given. */
  senderCheck?: 'nodstep' | 'server';
  /** Absent in settings saved before it could be chosen: off. */
  outsideEmail?: boolean;
  incoming: (Omit<NonNullable<Input['incoming']>, 'password'> & { secret: string }) | null;
  outgoing: (Omit<NonNullable<Input['outgoing']>, 'password'> & { secret: string | null }) | null;
}

const describe = (err: unknown): string => plainMailError(err, { saySettings: false });

/** An SMTP address for nodemailer: smtps:// is TLS from the start; smtp:// upgrades if the server offers it, unless told to insist or never to. */
function smtpUrl(out: { host: string; port: number; security: string; username: string }, password: string | null): string {
  const auth = out.username ? encodeURIComponent(out.username) + (password ? ':' + encodeURIComponent(password) : '') + '@' : '';
  const url = (out.security === 'tls' ? 'smtps' : 'smtp') + '://' + auth + out.host + ':' + out.port;
  return out.security === 'none' ? url + '/?ignoreTLS=true' : out.security === 'starttls' ? url + '/?requireTLS=true' : url;
}

/** The parts of an SMTP address, for showing in the form. */
function parseSmtpUrl(url: string | undefined): (NonNullable<EmailSettingsDto['outgoing']> & { password: string | null }) | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    const tls = u.protocol === 'smtps:';
    return {
      host: u.hostname,
      port: Number(u.port) || (tls ? 465 : 587),
      security: tls ? 'tls' : u.searchParams.get('ignoreTLS') === 'true' ? 'none' : u.searchParams.get('requireTLS') === 'true' ? 'starttls' : 'auto',
      username: decodeURIComponent(u.username),
      hasPassword: u.password !== '',
      password: u.password ? decodeURIComponent(u.password) : null,
    };
  } catch {
    return null;
  }
}

const stored = () => readSection<Stored>('email');

/** Turn what is stored into the settings the rest of the program reads. */
function overridesFrom(saved: Stored): Partial<Settings> {
  const imapPassword = saved.incoming ? (decryptSecrets<{ password: string }>(saved.incoming.secret)?.password ?? '') : '';
  const smtpPassword = saved.outgoing?.secret ? (decryptSecrets<{ password: string }>(saved.outgoing.secret)?.password ?? null) : null;
  return {
    MAIL_FROM: saved.displayName + ' <' + saved.address + '>',
    COMPANY_EMAIL_DOMAINS: saved.domains,
    COMPANY_EMAIL_ADDRESSES: saved.addresses ?? [],
    OUTSIDE_EMAIL: saved.outsideEmail ? 'on' : 'off',
    // An empty string turns a setting off; leaving it out would fall back to the environment.
    TRUSTED_AUTHSERV_ID: saved.authservId,
    SENDER_CHECK: saved.senderCheck ?? (saved.authservId ? 'server' : 'nodstep'),
    IMAP_HOST: saved.incoming?.host ?? '',
    IMAP_PORT: saved.incoming?.port ?? 993,
    IMAP_SECURE: saved.incoming?.secure === false ? 'false' : 'true',
    IMAP_USER: saved.incoming?.username ?? '',
    IMAP_PASSWORD: imapPassword,
    IMAP_MAILBOX: saved.incoming?.folder ?? 'INBOX',
    SMTP_URL: saved.outgoing ? smtpUrl(saved.outgoing, smtpPassword) : '',
  };
}

registerSection<Stored>('email', overridesFrom);

/** The email settings in force, for the form. Passwords are never included. */
export async function getEmailSettings(): Promise<EmailSettingsDto> {
  const saved = await stored();
  const from = config.MAIL_FROM;
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  const outgoing = parseSmtpUrl(config.SMTP_URL);
  return {
    source: saved ? 'saved' : 'environment',
    address,
    displayName: from.includes('<') ? from.slice(0, from.indexOf('<')).trim().replace(/^"|"$/g, '') || 'Nodstep' : 'Nodstep',
    domains: config.COMPANY_EMAIL_DOMAINS,
    addresses: config.COMPANY_EMAIL_ADDRESSES,
    authservId: config.TRUSTED_AUTHSERV_ID ?? '',
    senderCheck: senderCheck(),
    outsideEmail: config.OUTSIDE_EMAIL === 'on',
    incoming:
      config.IMAP_HOST && config.IMAP_USER
        ? {
            host: config.IMAP_HOST,
            port: config.IMAP_PORT,
            secure: config.IMAP_SECURE === 'true',
            username: config.IMAP_USER,
            folder: config.IMAP_MAILBOX,
            hasPassword: Boolean(config.IMAP_PASSWORD),
          }
        : null,
    outgoing: outgoing ? { host: outgoing.host, port: outgoing.port, security: outgoing.security, username: outgoing.username, hasPassword: outgoing.hasPassword } : null,
    canStorePasswords: Boolean(config.CONNECTOR_SECRET_KEY),
    mailCatcher: mailCatcher(),
  };
}

/** The built-in mail catcher, when the server has one: its mail server, and where to read what it holds. */
function mailCatcher(): EmailSettingsDto['mailCatcher'] {
  const smtp = parseSmtpUrl(config.MAIL_CATCHER_SMTP);
  return smtp ? { host: smtp.host, port: smtp.port, ...(config.MAIL_CATCHER_URL ? { url: config.MAIL_CATCHER_URL } : {}) } : null;
}

/**
 * The password to use for a section: the one just typed, else the one already in force. A saved
 * password is used only with the same server, port, security and account, so it is never sent
 * somewhere new, or without encryption, unless someone types it again.
 */
function incomingPassword(input: NonNullable<Input['incoming']>): string {
  const same =
    config.IMAP_HOST === input.host && config.IMAP_USER === input.username && config.IMAP_PORT === input.port && (config.IMAP_SECURE === 'true') === input.secure;
  const password = input.password ?? (same ? config.IMAP_PASSWORD : undefined);
  if (!password) throw new HttpError(400, 'Give the password of the mailbox.');
  return password;
}
function outgoingPassword(input: NonNullable<Input['outgoing']>): string | null {
  if (!input.username) return null;
  if (input.password) return input.password;
  const current = parseSmtpUrl(config.SMTP_URL);
  const same = current && current.host === input.host && current.username === input.username && current.port === input.port && current.security === input.security;
  const kept = same ? current.password : null;
  if (!kept) throw new HttpError(400, 'Give the password for the outgoing mail server.');
  return kept;
}

/** Save the email settings. They take effect at once here, and within a few seconds in the worker. */
export async function saveEmailSettings(actor: Actor, body: unknown): Promise<EmailSettingsDto> {
  const input = EmailSettingsSchema.parse(body);

  // The AI mailbox takes instructions; a shared mailbox is only read. One mailbox cannot be both.
  const clash = await db
    .select({ name: sharedMailboxes.name })
    .from(sharedMailboxes)
    .where(
      or(
        eq(sharedMailboxes.address, input.address),
        input.incoming ? and(eq(sharedMailboxes.host, input.incoming.host), eq(sharedMailboxes.username, input.incoming.username)) : undefined,
      ),
    );
  if (clash.length) {
    throw new HttpError(400, 'This is the shared mailbox "' + clash[0]!.name + '". A shared mailbox is only read; the AI mailbox must be a different one.');
  }

  let incoming: Stored['incoming'] = null;
  if (input.incoming) {
    const { password: _typed, ...rest } = input.incoming;
    incoming = { ...rest, secret: encryptSecrets({ password: incomingPassword(input.incoming) }) };
  }
  let outgoing: Stored['outgoing'] = null;
  if (input.outgoing) {
    const { password: _typed, ...rest } = input.outgoing;
    const password = outgoingPassword(input.outgoing);
    outgoing = { ...rest, secret: password ? encryptSecrets({ password }) : null };
  }
  const check = input.senderCheck ?? (input.authservId ? 'server' : 'nodstep');
  // The mail server's name means nothing while Nodstep checks senders itself.
  const value: Stored = { address: input.address, displayName: input.displayName, domains: [...new Set(input.domains)], addresses: [...new Set(input.addresses)], authservId: check === 'server' ? input.authservId : '', senderCheck: check, outsideEmail: input.outsideEmail, incoming, outgoing };

  await db.transaction(async (tx) => {
    await writeSection(tx, 'email', value);
    await audit(tx, {
      actor,
      action: 'settings.email_changed',
      // What changed, never the passwords.
      detail: {
        address: value.address,
        domains: value.domains,
        addresses: value.addresses,
        senderCheck: value.senderCheck,
        authservId: value.authservId,
        outsideEmail: value.outsideEmail,
        incoming: incoming ? { host: incoming.host, port: incoming.port, username: incoming.username, folder: incoming.folder } : null,
        outgoing: outgoing ? { host: outgoing.host, port: outgoing.port, security: outgoing.security, username: outgoing.username } : null,
      },
    });
  });
  await refreshSettings();
  return getEmailSettings();
}

/** Go back to the values from the server's environment. */
export async function clearEmailSettings(actor: Actor): Promise<EmailSettingsDto> {
  await db.transaction(async (tx) => {
    await deleteSection(tx, 'email');
    await audit(tx, { actor, action: 'settings.email_cleared' });
  });
  await refreshSettings();
  return getEmailSettings();
}

/** Try to open the mailbox as typed in the form. Reads nothing and changes nothing. */
export async function testIncoming(body: unknown): Promise<MailTestResult> {
  const input = EmailSettingsSchema.shape.incoming.unwrap().parse(body);
  try {
    const messages = await testMailbox({ host: input.host, port: input.port, secure: input.secure, user: input.username, password: incomingPassword(input), folder: input.folder });
    return { ok: true, messages };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return { ok: false, error: describe(err) };
  }
}

const TestOutgoingSchema = z.object({
  // Empty while the AI mailbox is not set up yet: the test is sent from the server's default sender.
  address: z.union([z.literal(''), EmailSettingsSchema.shape.address]).optional(),
  displayName: EmailSettingsSchema.shape.displayName,
  outgoing: EmailSettingsSchema.shape.outgoing.unwrap(),
});

/** Send one test message to the admin through the server as typed in the form. */
export async function testOutgoing(actor: Actor, body: unknown): Promise<MailTestResult> {
  const input = TestOutgoingSchema.parse(body);
  const url = smtpUrl(input.outgoing, outgoingPassword(input.outgoing));
  // Do not keep the admin waiting two minutes for a server that is not there.
  const transport = nodemailer.createTransport(url + (url.includes('?') ? '&' : '/?') + 'connectionTimeout=10000&greetingTimeout=10000');
  try {
    await transport.sendMail({
      from: input.address ? input.displayName + ' <' + input.address + '>' : config.MAIL_FROM,
      to: actor.email,
      subject: 'Nodstep test message',
      text: 'This is a test message from Nodstep. If you are reading it, outgoing email works.',
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return { ok: true, sentTo: actor.email };
  } catch (err) {
    return { ok: false, error: describe(err) };
  } finally {
    transport.close();
  }
}
