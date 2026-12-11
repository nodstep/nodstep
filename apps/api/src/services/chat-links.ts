/**
 * Tying a chat account to a Nodstep user. Whoever holds the link can start
 * jobs and approve as that person, so it takes both sides: the bot hands the
 * chat account a single-use link, and it counts only when opened by someone
 * signed in to Nodstep, and the chat account's email address must be that
 * person's own. The email address alone never links an account: it only
 * stops a link that someone else's chat account sent being used by a person
 * who opened it without reading whose account it was.
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { ChatLinkOwnerDto, MyChatDto } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import type { AuthContext } from '../auth/session';
import { hashToken, newToken } from '../auth/tokens';
import type { InstalledChannel } from '../channels/registry';
import { config } from '../config';
import { db } from '../db/client';
import { chatLinkTokens, users } from '../db/schema';
import { HttpError } from '../errors';
import { chatAccountOf, removeChatAccounts, setChatAccount, userOfChatAccount } from './chat-accounts';

/** How long a link from the bot can be used. */
const LINK_MINUTES = 15;
/** The bot offers one chat account a new link at most this often, however much it writes. */
const OFFER_EVERY_MINUTES = 10;

const gone = (chat: InstalledChannel): string => 'This link has expired or was already used. Send the Nodstep bot a message in ' + chat.name + ' to get a new one.';

/**
 * A new link for a chat account the bot does not know, or null when it was
 * given one a moment ago.
 */
export async function offerChatLink(chat: InstalledChannel, account: { externalUserId: string; name: string; conversation: string }): Promise<string | null> {
  const [recent] = await db
    .select({ id: chatLinkTokens.id })
    .from(chatLinkTokens)
    .where(
      and(
        eq(chatLinkTokens.channel, chat.id),
        eq(chatLinkTokens.externalUserId, account.externalUserId),
        gt(chatLinkTokens.createdAt, new Date(Date.now() - OFFER_EVERY_MINUTES * 60_000)),
      ),
    )
    .limit(1);
  if (recent) return null;
  const token = newToken();
  await db.insert(chatLinkTokens).values({
    channel: chat.id,
    tokenHash: hashToken(token),
    externalUserId: account.externalUserId,
    displayName: account.name,
    conversation: account.conversation,
    expiresAt: new Date(Date.now() + LINK_MINUTES * 60_000),
  });
  await audit(db, { actor: null, action: chat.id + '.link_offered', detail: { account: account.externalUserId, name: account.name } });
  // In the fragment, which browsers never send to a server, so it stays out of access logs.
  return config.APP_URL.replace(/\/$/, '') + '/account#' + chat.id + '=' + token;
}

const usable = (chat: InstalledChannel, token: string) =>
  and(eq(chatLinkTokens.channel, chat.id), eq(chatLinkTokens.tokenHash, hashToken(token)), isNull(chatLinkTokens.usedAt), gt(chatLinkTokens.expiresAt, new Date()));

/** Refuse a chat account whose email address is not the signed-in person's own. */
async function assertYours(chat: InstalledChannel, auth: AuthContext, externalUserId: string): Promise<void> {
  const person = await chat.channel.person(externalUserId);
  const email = person.email?.trim().toLowerCase();
  if (!email) {
    // In the server's log too, as a person linking may not pass on what they were told.
    console.warn(chat.name + ' gave no email address for account ' + externalUserId + (person.emailProblem ? ': ' + person.emailProblem : '.'));
    const help = person.emailProblem ?? chat.channel.noEmailHelp;
    throw new HttpError(409, 'Nodstep cannot read the email address of this ' + chat.name + ' account, so it cannot check that the account is yours.' + (help ? ' ' + help : ''));
  }
  if (email !== auth.user.email.toLowerCase()) {
    throw new HttpError(
      403,
      'This ' + chat.name + ' account belongs to ' + email + ', not to you (' + auth.user.email + '). Link only your own ' + chat.name + ' account: send the Nodstep bot a message from it to get your own link.',
    );
  }
}

/** Whose chat account a link would connect, without using it up. */
export async function chatLinkOwner(chat: InstalledChannel, auth: AuthContext, token: string): Promise<ChatLinkOwnerDto> {
  const [row] = await db.select({ name: chatLinkTokens.displayName, externalUserId: chatLinkTokens.externalUserId }).from(chatLinkTokens).where(usable(chat, token));
  if (!row) throw new HttpError(400, gone(chat));
  await assertYours(chat, auth, row.externalUserId);
  return { name: row.name, workspace: chat.channel.workspace()?.name ?? null };
}

/** Use the link: the chat account now speaks for the signed-in person. */
export async function linkChat(chat: InstalledChannel, auth: AuthContext, token: string): Promise<MyChatDto> {
  const [pending] = await db.select({ externalUserId: chatLinkTokens.externalUserId }).from(chatLinkTokens).where(usable(chat, token));
  if (!pending) throw new HttpError(400, gone(chat));
  await assertYours(chat, auth, pending.externalUserId);
  const link = await db.transaction(async (tx) => {
    const [used] = await tx.update(chatLinkTokens).set({ usedAt: new Date() }).where(usable(chat, token)).returning();
    if (!used) throw new HttpError(400, gone(chat));
    const taken = await userOfChatAccount(chat.id, used.externalUserId, tx);
    if (taken && taken !== auth.user.id) throw new HttpError(409, 'That ' + chat.name + ' account is already linked to another Nodstep account.');
    await setChatAccount(tx, auth.user.id, chat.id, { externalUserId: used.externalUserId, displayName: used.displayName });
    await audit(tx, { actor: auth.user, action: chat.id + '.linked', object: 'user:' + auth.user.id, detail: { account: used.externalUserId, name: used.displayName } });
    return used;
  });
  await chat.channel
    .send(
      { conversation: link.conversation },
      {
        lines: [
          'This ' + chat.name + ' account is now linked to ' + auth.user.name + ' (' + auth.user.email + ') in Nodstep. If that was not you, unlink it on your account page in Nodstep and tell your admin.',
        ],
      },
    )
    .catch((err) => console.error('Could not confirm a ' + chat.name + ' link in ' + chat.name, err));
  return myChat(chat, auth.user.id);
}

/** Remove a person's link in a chat channel: their own, or by an admin. */
export async function unlinkChat(chat: InstalledChannel, actor: Actor, userId: string): Promise<void> {
  const [person] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
  if (!person) throw new HttpError(404, 'User not found.');
  await db.transaction(async (tx) => {
    await removeChatAccounts(tx, userId, chat.id);
    await audit(tx, { actor, action: chat.id + '.unlinked', object: 'user:' + userId });
  });
}

/** Remove a person's links in every chat app, by an admin. */
export async function unlinkAllChats(actor: Actor, userId: string): Promise<void> {
  const [person] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId));
  if (!person) throw new HttpError(404, 'User not found.');
  await db.transaction(async (tx) => {
    for (const channel of await removeChatAccounts(tx, userId)) await audit(tx, { actor, action: channel + '.unlinked', object: 'user:' + userId });
  });
}

/** A person's account in the chat app the company has connected, if any. */
export async function myChat(chat: InstalledChannel | null, userId: string): Promise<MyChatDto> {
  if (!chat) return { channel: null, workspace: null, linkedAs: null };
  const account = await chatAccountOf(userId, chat.id);
  return { channel: { id: chat.id, name: chat.name }, workspace: chat.channel.workspace()?.name ?? null, linkedAs: account ? (account.displayName ?? account.externalUserId) : null };
}
