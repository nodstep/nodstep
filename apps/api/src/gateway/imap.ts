import { ImapFlow } from 'imapflow';
import { config } from '../config';

/** The largest message read: one attachment of the largest size kept (25 MB), plus what mail encoding adds. */
const MAX_MESSAGE_BYTES = 40 * 1024 * 1024;

/** Whether the current company has an AI mailbox to read. */
export const imapConfigured = (): boolean => Boolean(config.IMAP_HOST && config.IMAP_USER);

export interface MailboxConnection {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  folder: string;
}

/** Where reading a mailbox has got to. */
export interface MailboxCursor {
  uidValidity: string | null;
  lastUid: number;
  /**
   * The message being read now, and how many times reading it has begun. Kept only while it
   * is being read: if the program stops in the middle, the next start finds it here.
   */
  trying?: { uid: number; attempts: number } | null;
}

/**
 * How many times reading one message is begun. A message that stops the program each time,
 * or that it never finishes reading, is left alone after that, so it cannot hold up the
 * mailbox for good.
 */
export const MAX_ATTEMPTS = 3;

/** The most messages taken from a mailbox in one pass; the rest wait for the next. */
const MAX_PER_PASS = 50;

async function openReadOnly<T>(conn: MailboxConnection, work: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: conn.host,
    port: conn.port,
    secure: conn.secure,
    auth: { user: conn.user, pass: conn.password },
    logger: false,
  });
  await client.connect();
  try {
    // Read-only: the server itself refuses any change to the mailbox on this connection.
    const lock = await client.getMailboxLock(conn.folder, { readOnly: true });
    try {
      return await work(client);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
}

/** Check that a mailbox can be opened. Returns how many messages it holds. */
export async function testMailbox(conn: MailboxConnection): Promise<number> {
  return openReadOnly(conn, async (client) => (client.mailbox ? client.mailbox.exists : 0));
}

/**
 * Read the messages that arrived in a mailbox (the AI mailbox or a shared
 * one) since the cursor,
 * oldest first, without changing the mailbox in any way: nothing is marked
 * as read, moved or deleted. The new cursor is saved after each message so
 * progress survives a stop, and before each message it is saved that the
 * message is being tried: one that stops the program is tried at most
 * MAX_ATTEMPTS times. The first pass over a mailbox only notes where it
 * ends: mail that was already there is left alone.
 */
export async function readNewMail(
  conn: MailboxConnection,
  cursor: MailboxCursor,
  handle: (raw: Buffer, uid: number) => Promise<unknown>,
  saveCursor: (cursor: MailboxCursor) => Promise<unknown>,
): Promise<number> {
  return openReadOnly(conn, async (client) => {
    const box = client.mailbox;
    if (!box) throw new Error('The mailbox folder could not be opened.');
    const uidValidity = String(box.uidValidity);
    if (cursor.uidValidity !== uidValidity) {
      // First pass, or the server renumbered the folder: start from its end.
      await saveCursor({ uidValidity, lastUid: box.uidNext - 1, trying: null });
      return 0;
    }
    const found = (await client.search({ uid: cursor.lastUid + 1 + ':*' }, { uid: true })) || [];
    // "n:*" always matches the newest message, even when it is older than n.
    const uids = found.filter((uid) => uid > cursor.lastUid).sort((a, b) => a - b).slice(0, MAX_PER_PASS);
    let handled = 0;
    let lastUid = cursor.lastUid;
    for (const uid of uids) {
      const attempts = cursor.trying?.uid === uid ? cursor.trying.attempts : 0;
      if (attempts >= MAX_ATTEMPTS) {
        console.error('Skipped message uid ' + uid + ' in ' + conn.folder + ': reading it was begun ' + attempts + ' times and never finished.');
        lastUid = uid;
        await saveCursor({ uidValidity, lastUid, trying: null });
        continue;
      }
      await saveCursor({ uidValidity, lastUid, trying: { uid, attempts: attempts + 1 } });
      // A message far larger than any real request is skipped before it is downloaded and read.
      const header = await client.fetchOne(String(uid), { size: true }, { uid: true });
      if (header && header.size && header.size > MAX_MESSAGE_BYTES) {
        console.error('Skipped message uid ' + uid + ' in ' + conn.folder + ': ' + Math.round(header.size / 1024 / 1024) + ' MB is more than ' + MAX_MESSAGE_BYTES / 1024 / 1024 + ' MB');
        lastUid = uid;
        await saveCursor({ uidValidity, lastUid, trying: null });
        continue;
      }
      const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (message && message.source) {
        try {
          await handle(message.source, uid);
        } catch (err) {
          // One bad message must not block the mailbox.
          console.error('Could not process message uid ' + uid + ' in ' + conn.folder, err);
        }
        handled++;
      }
      lastUid = uid;
      await saveCursor({ uidValidity, lastUid, trying: null });
    }
    return handled;
  });
}
