/**
 * Tying a Slack account to a Nodstep user. Whoever holds the link can start
 * jobs and approve as that person, so it takes both sides: the bot hands the
 * Slack account a single-use link, and it counts only when opened by someone
 * signed in to Nodstep, and the Slack account's email address must be that
 * person's own. The email address alone never links an account: it only
 * stops a link that someone else's Slack account sent being used by a person
 * who opened it without reading whose account it was.
 */
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { MySlackDto, SlackLinkOwnerDto } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import type { AuthContext } from '../auth/session';
import { hashToken, newToken } from '../auth/tokens';
import { config } from '../config';
import { db } from '../db/client';
import { slackLinkTokens, users } from '../db/schema';
import { HttpError } from '../errors';
import { postMessage, slackConfigured, slackEmailOf } from '../gateway/slack/api';

/** How long a link from the bot can be used. */
const LINK_MINUTES = 15;
/** The bot offers one Slack account a new link at most this often, however much it writes. */
const OFFER_EVERY_MINUTES = 10;

const GONE = 'This link has expired or was already used. Send the Nodstep bot a message in Slack to get a new one.';

/**
 * A new link for a Slack account the bot does not know, or null when it was
 * given one a moment ago.
 */
export async function offerSlackLink(slack: { userId: string; name: string; channel: string }): Promise<string | null> {
  const [recent] = await db
    .select({ id: slackLinkTokens.id })
    .from(slackLinkTokens)
    .where(and(eq(slackLinkTokens.slackUserId, slack.userId), gt(slackLinkTokens.createdAt, new Date(Date.now() - OFFER_EVERY_MINUTES * 60_000))))
    .limit(1);
  if (recent) return null;
  const token = newToken();
  await db.insert(slackLinkTokens).values({
    tokenHash: hashToken(token),
    slackUserId: slack.userId,
    slackName: slack.name,
    slackChannel: slack.channel,
    expiresAt: new Date(Date.now() + LINK_MINUTES * 60_000),
  });
  await audit(db, { actor: null, action: 'slack.link_offered', detail: { slackUserId: slack.userId, slackName: slack.name } });
  // In the fragment, which browsers never send to a server, so it stays out of access logs.
  return config.APP_URL.replace(/\/$/, '') + '/account#slack=' + token;
}

const usable = (token: string) => and(eq(slackLinkTokens.tokenHash, hashToken(token)), isNull(slackLinkTokens.usedAt), gt(slackLinkTokens.expiresAt, new Date()));

/** Refuse a Slack account whose email address is not the signed-in person's own. */
async function assertYours(auth: AuthContext, slackUserId: string): Promise<void> {
  const email = await slackEmailOf(slackUserId);
  if (!email) {
    throw new HttpError(
      409,
      'Nodstep cannot read the email address of this Slack account, so it cannot check that the account is yours. A system admin can fix this by adding the users:read.email permission to the Slack app (Settings, Slack) and reinstalling it.',
    );
  }
  if (email !== auth.user.email.toLowerCase()) {
    throw new HttpError(
      403,
      'This Slack account belongs to ' + email + ', not to you (' + auth.user.email + '). Link only your own Slack account: send the Nodstep bot a message from it to get your own link.',
    );
  }
}

/** Whose Slack account a link would connect, without using it up. */
export async function slackLinkOwner(auth: AuthContext, token: string): Promise<SlackLinkOwnerDto> {
  const [row] = await db.select({ slackName: slackLinkTokens.slackName, slackUserId: slackLinkTokens.slackUserId }).from(slackLinkTokens).where(usable(token));
  if (!row) throw new HttpError(400, GONE);
  await assertYours(auth, row.slackUserId);
  return { slackName: row.slackName, teamName: config.SLACK_TEAM_NAME ?? null };
}

/** Use the link: the Slack account now speaks for the signed-in person. */
export async function linkSlack(auth: AuthContext, token: string): Promise<MySlackDto> {
  const [pending] = await db.select({ slackUserId: slackLinkTokens.slackUserId }).from(slackLinkTokens).where(usable(token));
  if (!pending) throw new HttpError(400, GONE);
  await assertYours(auth, pending.slackUserId);
  const link = await db.transaction(async (tx) => {
    const [used] = await tx.update(slackLinkTokens).set({ usedAt: new Date() }).where(usable(token)).returning();
    if (!used) throw new HttpError(400, GONE);
    const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.slackUserId, used.slackUserId));
    if (taken && taken.id !== auth.user.id) throw new HttpError(409, 'That Slack account is already linked to another Nodstep account.');
    await tx.update(users).set({ slackUserId: used.slackUserId, slackName: used.slackName, slackLinkedAt: new Date() }).where(eq(users.id, auth.user.id));
    await audit(tx, { actor: auth.user, action: 'slack.linked', object: 'user:' + auth.user.id, detail: { slackUserId: used.slackUserId, slackName: used.slackName } });
    return used;
  });
  await postMessage(link.slackChannel, 'This Slack account is now linked to ' + auth.user.name + ' (' + auth.user.email + ') in Nodstep. If that was not you, unlink it on your account page in Nodstep and tell your admin.').catch((err) =>
    console.error('Could not confirm a Slack link in Slack', err),
  );
  return mySlack(auth.user.id);
}

/** Remove a person's Slack link: their own, or by an admin. */
export async function unlinkSlack(actor: Actor, userId: string): Promise<void> {
  const [was] = await db.update(users).set({ slackUserId: null, slackName: null, slackLinkedAt: null }).where(eq(users.id, userId)).returning({ id: users.id });
  if (!was) throw new HttpError(404, 'User not found.');
  await audit(db, { actor, action: 'slack.unlinked', object: 'user:' + userId });
}

export async function mySlack(userId: string): Promise<MySlackDto> {
  const [row] = await db.select({ slackUserId: users.slackUserId, slackName: users.slackName }).from(users).where(eq(users.id, userId));
  return { available: slackConfigured(), teamName: config.SLACK_TEAM_NAME ?? null, linkedAs: row?.slackUserId ? (row.slackName ?? row.slackUserId) : null };
}
