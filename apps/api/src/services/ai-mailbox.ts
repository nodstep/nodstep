/**
 * Reading the AI mailbox. Like a shared mailbox, it is read from where
 * reading last got to: the first time a mailbox is connected, only where it
 * ends is noted, so mail already in it (perhaps years of it) is left alone.
 * Nothing in the mailbox is changed: no message is marked as read.
 */
import { eq } from 'drizzle-orm';
import type { AiMailboxStatusDto } from '@nodstep/shared';
import { config } from '../config';
import { db } from '../db/client';
import { settings } from '../db/schema';
import { imapConfigured, readNewMail, type MailboxConnection, type MailboxCursor } from '../gateway/imap';

/** Where reading the AI mailbox has got to. Kept in the company's settings table, apart from the settings sections. */
export const AI_MAILBOX_CURSOR_KEY = 'ai-mailbox-cursor';
/** How the latest check of the AI mailbox went, for the Received email page. */
export const AI_MAILBOX_STATUS_KEY = 'ai-mailbox-status';

interface StoredStatus {
  mailbox: string;
  checkedAt: string;
  error: string | null;
}

interface StoredCursor extends MailboxCursor {
  /** Which mailbox the position belongs to. Another server, account or folder starts again from its end. */
  mailbox: string;
}

function connection(): MailboxConnection {
  return {
    host: config.IMAP_HOST!,
    port: config.IMAP_PORT,
    secure: config.IMAP_SECURE === 'true',
    user: config.IMAP_USER!,
    password: config.IMAP_PASSWORD ?? '',
    folder: config.IMAP_MAILBOX,
  };
}

/** The same mailbox, however its server and account names are capitalised. */
export function mailboxIdentity(conn: Pick<MailboxConnection, 'host' | 'user' | 'folder'>): string {
  return [conn.host.trim().toLowerCase(), conn.user.trim().toLowerCase(), conn.folder].join('|');
}

async function put(key: string, value: object): Promise<void> {
  await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** What the mail server said, in its own words where it gave any. */
export function describeMailError(err: unknown): string {
  const e = (err instanceof AggregateError ? err.errors[0] : err) as { responseText?: string; message?: string; code?: string };
  return e?.responseText || e?.message || e?.code || String(err);
}

/**
 * Read what is new in the AI mailbox and hand each message to `handle`.
 * Returns how many were handled. Whether the check worked is recorded, so
 * a system admin can see why nothing arrives; a failure is also thrown.
 */
export async function pollAiMailbox(handle: (raw: Buffer) => Promise<unknown>): Promise<number> {
  const conn = connection();
  const mailbox = mailboxIdentity(conn);
  const [row] = await db.select().from(settings).where(eq(settings.key, AI_MAILBOX_CURSOR_KEY));
  const stored = row?.value as StoredCursor | undefined;
  // No position yet, or one for a different mailbox: readNewMail starts from the end.
  const cursor: MailboxCursor = stored && stored.mailbox === mailbox ? stored : { uidValidity: null, lastUid: 0 };
  try {
    const handled = await readNewMail(conn, cursor, handle, (next) => put(AI_MAILBOX_CURSOR_KEY, { mailbox, ...next } satisfies StoredCursor));
    await put(AI_MAILBOX_STATUS_KEY, { mailbox, checkedAt: new Date().toISOString(), error: null } satisfies StoredStatus);
    return handled;
  } catch (err) {
    await put(AI_MAILBOX_STATUS_KEY, { mailbox, checkedAt: new Date().toISOString(), error: describeMailError(err) } satisfies StoredStatus).catch(() => undefined);
    throw err;
  }
}

/** Whether the AI mailbox is being read, and how the latest check of the mailbox now set up went. */
export async function aiMailboxStatus(): Promise<AiMailboxStatusDto> {
  if (!imapConfigured()) return { reading: false, checkedAt: null, error: null };
  const mailbox = mailboxIdentity(connection());
  const rows = await db.select().from(settings).where(eq(settings.key, AI_MAILBOX_STATUS_KEY));
  const status = rows[0]?.value as StoredStatus | undefined;
  // A status left by a mailbox set up earlier says nothing about this one.
  const current = status?.mailbox === mailbox ? status : undefined;
  return { reading: true, checkedAt: current?.checkedAt ?? null, error: current?.error ?? null };
}
