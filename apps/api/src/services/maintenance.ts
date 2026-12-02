import { and, eq, isNotNull, lt, lte, or } from 'drizzle-orm';
import { audit } from '../audit';
import { db } from '../db/client';
import { loginTokens, sessions, users } from '../db/schema';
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
  await removeOldFileContents(now);
  return expired.map((u) => u.email);
}
