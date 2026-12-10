/**
 * People's accounts in the company's chat app, by chat channel. A chat
 * channel's messages and clicks are matched to a person here, and nowhere
 * else. How an account comes to be linked is in the channel's link service.
 */
import { and, count, eq, inArray } from 'drizzle-orm';
import { db, type DbOrTx } from '../db/client';
import { chatAccounts } from '../db/schema';

/** The person a chat account is linked to, or null. */
export async function userOfChatAccount(channel: string, externalUserId: string, tx: DbOrTx = db): Promise<string | null> {
  const [row] = await tx
    .select({ userId: chatAccounts.userId })
    .from(chatAccounts)
    .where(and(eq(chatAccounts.channel, channel), eq(chatAccounts.externalUserId, externalUserId)));
  return row?.userId ?? null;
}

/** One person's account in a chat channel, or null. */
export async function chatAccountOf(userId: string, channel: string): Promise<{ externalUserId: string; displayName: string | null } | null> {
  const [row] = await db
    .select({ externalUserId: chatAccounts.externalUserId, displayName: chatAccounts.displayName })
    .from(chatAccounts)
    .where(and(eq(chatAccounts.userId, userId), eq(chatAccounts.channel, channel)));
  return row ?? null;
}

/** The chat accounts of these people in a channel, by person, for those who have linked one. */
export async function chatAccountsOf(channel: string, userIds: string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select({ userId: chatAccounts.userId, externalUserId: chatAccounts.externalUserId })
    .from(chatAccounts)
    .where(and(eq(chatAccounts.channel, channel), inArray(chatAccounts.userId, userIds)));
  return new Map(rows.map((r) => [r.userId, r.externalUserId]));
}

/** How many people have linked an account in a chat channel. */
export async function linkedCount(channel: string): Promise<number> {
  const [row] = await db.select({ n: count() }).from(chatAccounts).where(eq(chatAccounts.channel, channel));
  return Number(row?.n ?? 0);
}

/** Link a person's account in a chat channel, replacing any account they had linked there before. */
export async function setChatAccount(tx: DbOrTx, userId: string, channel: string, account: { externalUserId: string; displayName: string }): Promise<void> {
  await tx
    .insert(chatAccounts)
    .values({ userId, channel, externalUserId: account.externalUserId, displayName: account.displayName })
    .onConflictDoUpdate({
      target: [chatAccounts.userId, chatAccounts.channel],
      set: { externalUserId: account.externalUserId, displayName: account.displayName, linkedAt: new Date() },
    });
}

/** Remove a person's chat accounts: in one channel, or in all of them. Says whether there was any. */
export async function removeChatAccounts(tx: DbOrTx, userId: string, channel?: string): Promise<string[]> {
  const removed = await tx
    .delete(chatAccounts)
    .where(and(eq(chatAccounts.userId, userId), channel ? eq(chatAccounts.channel, channel) : undefined))
    .returning({ channel: chatAccounts.channel });
  return removed.map((r) => r.channel);
}

/** Remove every link in a chat channel, as when it is connected to another workspace. */
export async function removeAllChatAccounts(tx: DbOrTx, channel: string): Promise<void> {
  await tx.delete(chatAccounts).where(eq(chatAccounts.channel, channel));
}
