import { and, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { audit } from '../audit';
import { db } from '../db/client';
import { loginTokens, messages, sessions, users } from '../db/schema';
import { expireConfirmations } from './email-confirmations';
import { removeOldFileContents } from './job-files';

/**
 * Housekeeping run by the worker: disable accounts past their expiry date,
 * remove dead sessions and sign-in tokens, drop emails to the AI that were
 * never confirmed, and remove the contents of old
 * files from other systems when a system admin asked for that. Returns the
 * accounts it disabled.
 */
export async function runMaintenance(now = new Date()): Promise<string[]> {
  const expired = await db.transaction(async (tx) => {
    const rows = await tx
      .update(users)
      .set({ status: 'disabled' })
      .where(and(eq(users.status, 'active'), isNotNull(users.expiresAt), lte(users.expiresAt, now)))
      .returning({ id: users.id, email: users.email, expiresAt: users.expiresAt });
    for (const user of rows) {
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await audit(tx, {
        actor: null,
        action: 'user.expired',
        object: `user:${user.id}`,
        detail: { email: user.email, expiresAt: user.expiresAt },
      });
    }
    return rows;
  });
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
  await db.delete(loginTokens).where(or(lt(loginTokens.expiresAt, now), isNotNull(loginTokens.usedAt)));
  await expireConfirmations(now);
  await removeRefusedMailText(now);
  await removeOldFileContents(now);
  return expired.map((u) => u.email);
}

/** How long the words of an email that was not accepted are kept. */
export const REFUSED_MAIL_KEEP_DAYS = 30;

/**
 * Anyone can write to the AI mailbox. An email that was refused or left alone started nothing,
 * so its words are needed only while someone may still look into why. After that they are
 * removed. The line on the Received email page stays, and so does the Message-ID, by which a
 * second copy of the same email is recognised.
 */
export async function removeRefusedMailText(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - REFUSED_MAIL_KEEP_DAYS * 24 * 3600 * 1000);
  const cleared = await db
    .update(messages)
    .set({ authorText: '', quotedData: '' })
    .where(
      and(
        eq(messages.direction, 'inbound'),
        isNull(messages.jobId),
        inArray(messages.outcome, ['quarantined', 'ignored', 'unconfirmed', 'not_a_job']),
        lt(messages.createdAt, before),
        sql`(${messages.authorText} <> '' or ${messages.quotedData} <> '')`,
      ),
    )
    .returning({ id: messages.id });
  return cleared.length;
}
