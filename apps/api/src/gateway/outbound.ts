import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { config } from '../config';
import { tenantKey } from '../tenancy';
import { db } from '../db/client';
import { messageAttachments, messages, settings, users } from '../db/schema';
import { sendMail } from '../mailer';

/** The platform's own address, taken from MAIL_FROM. */
/** The address the platform sends from, and staff write to. */
export const ownAddress = (): string => (config.MAIL_FROM.match(/<([^>]+)>/)?.[1] ?? config.MAIL_FROM).trim().toLowerCase();
const mailDomain = (): string => ownAddress().split('@')[1] || 'nodstep.local';

export const appUrl = (path = '/') => config.APP_URL.replace(/\/$/, '') + path;

export interface PlatformMail {
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  /** The job this message belongs to. Its number goes into the subject. */
  job?: { id: string; number: number; dryRun?: boolean } | null;
  /** Message-ID this replies to, so mail clients keep the thread together. */
  inReplyTo?: string | null;
  /** Files to attach. They are kept with the message record, like the files of mail received. */
  attachments?: { filename: string; contentType: string; content: Buffer }[];
  /** The approval or question this email asks about. A decision by email must reply to this very message. */
  item?: string;
}

/** The approval or question a platform email asked about, read from its Message-ID. */
export const itemOfMessageId = (messageId: string | null): string | null =>
  messageId?.match(/^<item\.([0-9a-f-]{36})\./i)?.[1]?.toLowerCase() ?? null;

/** Refused: an email to people outside the company while that is turned off. */
export class OutsideEmailError extends Error {
  constructor(readonly outside: string[]) {
    super(
      'Emails to people outside the company are turned off, so this email was not sent. Outside addresses: ' +
        outside.join(', ') +
        '. A system admin can allow them under Settings, in Email.',
    );
    this.name = 'OutsideEmailError';
  }
}

/**
 * One bare address, such as mei@acme.com: no name, no angle brackets, no
 * second address. The mail library reads a string like
 * "x@acme.com@ <someone@else.com>" as a different address than it seems,
 * so only bare addresses are checked and sent to.
 */
const BARE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
export const isBareAddress = (address: string): boolean => address.length <= 254 && BARE.test(address);

/** Refused: a recipient that is not one bare address. */
export class AddressError extends Error {
  constructor(readonly addresses: string[]) {
    super('These are not email addresses that can be sent to: ' + addresses.join(', ') + '. Give each address on its own, like name@example.com.');
    this.name = 'AddressError';
  }
}

/**
 * The addresses that are outside the company: not an active user, not in a
 * company domain, and not a company address listed by name. Anything that is
 * not one bare address counts as outside.
 */
export async function outsideAddresses(addresses: string[]): Promise<string[]> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  const inside = (a: string) => isBareAddress(a) && (config.COMPANY_EMAIL_ADDRESSES.includes(a) || config.COMPANY_EMAIL_DOMAINS.includes(a.split('@')[1] ?? ''));
  const rest = wanted.filter((a) => !inside(a));
  if (rest.length === 0) return [];
  const known = await db
    .select({ email: users.email })
    .from(users)
    .where(and(inArray(users.email, rest), eq(users.status, 'active')));
  return rest.filter((a) => !known.some((u) => u.email === a));
}

/**
 * Send a message and record it. Every outbound message carries the job
 * number in its subject and standard threading headers, so a reply can be
 * routed back to the job. Returns the Message-ID.
 */
export async function sendPlatformMail(mail: PlatformMail): Promise<string> {
  const invalid = [...mail.to, ...(mail.cc ?? [])].filter((a) => !isBareAddress(a.trim()));
  if (invalid.length) throw new AddressError(invalid);
  // The hard rule, in the one place every email passes: nobody outside the
  // company is emailed unless a system admin has allowed it. Checked for a
  // test run too, so a test shows what a real run would do.
  if (config.OUTSIDE_EMAIL !== 'on') {
    const outside = await outsideAddresses([...mail.to, ...(mail.cc ?? [])]);
    if (outside.length) throw new OutsideEmailError(outside);
  }
  // No email leaves the system for a test run.
  if (mail.job?.dryRun) return '<test-run@' + mailDomain() + '>';
  const tag = mail.job ? '[JOB-' + mail.job.number + ']' : '';
  const subject = tag && !mail.subject.includes(tag) ? tag + ' ' + mail.subject : mail.subject;
  const messageId = '<' + (mail.item ? 'item.' + mail.item + '.' : '') + randomUUID() + '@' + mailDomain() + '>';
  // Reply to the message given, or to the email that started the job.
  const inReplyTo = mail.inReplyTo ?? (mail.job ? await threadRoot(mail.job.id) : null);

  await sendMail({ to: mail.to, cc: mail.cc, subject, text: mail.text, messageId, inReplyTo: inReplyTo ?? undefined, attachments: mail.attachments });
  const [record] = await db.insert(messages).values({
    direction: 'outbound',
    messageId,
    inReplyTo,
    from: ownAddress(),
    to: [...mail.to, ...(mail.cc ?? [])],
    subject,
    authorText: mail.text,
    jobId: mail.job?.id ?? null,
  }).returning({ id: messages.id });
  if (mail.attachments?.length) {
    await db
      .insert(messageAttachments)
      .values(mail.attachments.map((a) => ({ messageId: record!.id, filename: a.filename, contentType: a.contentType, size: a.content.length, content: a.content })));
  }
  return messageId;
}

/** The Message-ID of the email that started a job, if it was started by email. */
async function threadRoot(jobId: string): Promise<string | null> {
  const [first] = await db
    .select({ messageId: messages.messageId })
    .from(messages)
    .where(and(eq(messages.jobId, jobId), eq(messages.direction, 'inbound')))
    .orderBy(asc(messages.createdAt))
    .limit(1);
  return first?.messageId ?? null;
}

/* ---------- Signed links ---------- */

/** Kept per company: each has its own secret in its own database. */
const secrets = new Map<string, Buffer>();

/** The company's own signing secret, created on first use and kept in the database. */
async function signingSecret(): Promise<Buffer> {
  let secret = secrets.get(tenantKey());
  if (!secret) {
    await db
      .insert(settings)
      .values({ key: 'link_secret', value: randomBytes(32).toString('base64') })
      .onConflictDoNothing();
    const [row] = await db.select().from(settings).where(eq(settings.key, 'link_secret'));
    secret = Buffer.from(String(row!.value), 'base64');
    secrets.set(tenantKey(), secret);
  }
  return secret;
}

async function signature(item: string): Promise<string> {
  return createHmac('sha256', await signingSecret()).update('inbox-item:' + item).digest('base64url').slice(0, 32);
}

/**
 * A signed link to one inbox item. The signature shows the link was issued
 * by this instance; opening it still requires signing in as the right person.
 */
export async function itemLink(itemId: string): Promise<string> {
  return appUrl('/?item=' + itemId + '&sig=' + (await signature(itemId)));
}

export async function itemLinkValid(itemId: string, sig: string): Promise<boolean> {
  const expected = Buffer.from(await signature(itemId));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
