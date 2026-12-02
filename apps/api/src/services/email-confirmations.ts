/**
 * Emails held until their sender confirms them: the sender's mail system
 * signed them, but not the To or Cc line naming the AI mailbox (see
 * `Gateway.askToConfirm`). The link goes to the sender's own address, the
 * page it opens confirms only when the button is pressed, and the worker then
 * handles the email as if it had just arrived.
 */
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { EmailConfirmationDto } from '@nodstep/shared';
import { audit } from '../audit';
import { hashToken } from '../auth/tokens';
import { db } from '../db/client';
import { emailConfirmations, messages } from '../db/schema';
import { HttpError } from '../errors';
import type { Gateway } from '../gateway/inbound';
import { isUsable, loadUser } from './users';

export const CONFIRM_LINK_GONE =
  'This link has expired or does not work. Nothing was done with your email. To make the request, send it to the AI again.';

/** One taken this long ago and never finished was cut off, for example by a restart. */
const STALE_MS = 5 * 60_000;
/** Finished and expired ones are kept this long, so a link opened again says what happened. */
const KEEP_MS = 30 * 24 * 3_600_000;

type Row = typeof emailConfirmations.$inferSelect;

async function describe(row: Row): Promise<EmailConfirmationDto> {
  const [message] = await db.select().from(messages).where(eq(messages.id, row.messageId));
  const words = message?.authorText.trim() ?? '';
  return {
    from: message?.from ?? '',
    subject: message?.subject ?? '',
    receivedAt: (message?.createdAt ?? row.createdAt).toISOString(),
    excerpt: words.length > 600 ? words.slice(0, 599) + '…' : words,
    status: row.status === 'waiting' ? 'waiting' : 'confirmed',
  };
}

/** A link that still works: waiting to be used, or used already, which the page says. */
async function byToken(token: string): Promise<Row | null> {
  const [row] = await db.select().from(emailConfirmations).where(eq(emailConfirmations.tokenHash, hashToken(token)));
  if (!row || row.status === 'expired' || (row.status === 'waiting' && row.expiresAt <= new Date())) return null;
  const user = await loadUser(db, row.userId);
  return user && isUsable(user) ? row : null;
}

/** What a link would confirm, so the page can show it before anything happens. */
export async function checkConfirmation(token: string): Promise<EmailConfirmationDto> {
  const row = await byToken(token);
  if (!row) throw new HttpError(400, CONFIRM_LINK_GONE);
  return describe(row);
}

/** The sender pressed Confirm: the worker handles the email next. Pressing it twice does nothing more. */
export async function confirmEmail(token: string): Promise<EmailConfirmationDto> {
  const row = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(emailConfirmations)
      .where(eq(emailConfirmations.tokenHash, hashToken(token)))
      .for('update');
    if (!row || row.status === 'expired' || (row.status === 'waiting' && row.expiresAt <= new Date())) throw new HttpError(400, CONFIRM_LINK_GONE);
    const user = await loadUser(tx, row.userId);
    if (!user || !isUsable(user)) throw new HttpError(400, CONFIRM_LINK_GONE);
    if (row.status !== 'waiting') return row;
    const [updated] = await tx
      .update(emailConfirmations)
      .set({ status: 'confirmed', confirmedAt: new Date() })
      .where(eq(emailConfirmations.id, row.id))
      .returning();
    await audit(tx, { actor: { id: user.id, email: user.email }, action: 'mail.confirmed', object: 'message:' + row.messageId });
    return updated!;
  });
  return describe(row);
}

/** Handle the emails that have been confirmed, one at a time, oldest first. Returns how many. */
export async function processConfirmedEmails(gateway: Gateway, onHandled?: (outcome: string) => void): Promise<number> {
  let handled = 0;
  for (;;) {
    const [row] = await db
      .update(emailConfirmations)
      .set({ status: 'working', claimedAt: new Date() })
      .where(
        eq(
          emailConfirmations.id,
          sql`(select ${emailConfirmations.id} from ${emailConfirmations} where ${or(
            eq(emailConfirmations.status, 'confirmed'),
            and(eq(emailConfirmations.status, 'working'), lt(emailConfirmations.claimedAt, new Date(Date.now() - STALE_MS))),
          )} order by ${emailConfirmations.confirmedAt} limit 1 for update skip locked)`,
        ),
      )
      .returning();
    if (!row) return handled;
    let status: 'done' | 'failed' = 'done';
    let outcome: string;
    try {
      const result = await gateway.receiveConfirmed(row);
      outcome = result.disposition + (result.reason ? ' (' + result.reason + ')' : '');
    } catch (err) {
      status = 'failed';
      outcome = 'failed (' + (err instanceof Error ? err.message : String(err)) + ')';
      console.error('Could not handle a confirmed email', err);
    }
    // The email itself is no longer needed: what it led to is on the message.
    await db.update(emailConfirmations).set({ status, raw: null }).where(eq(emailConfirmations.id, row.id));
    onHandled?.(outcome);
    handled += 1;
  }
}

/** Emails not confirmed in time are dropped, and the Received email page says so. Old records go. */
export async function expireConfirmations(now = new Date()): Promise<void> {
  const expired = await db
    .update(emailConfirmations)
    .set({ status: 'expired', raw: null })
    .where(and(eq(emailConfirmations.status, 'waiting'), lt(emailConfirmations.expiresAt, now)))
    .returning({ messageId: emailConfirmations.messageId });
  if (expired.length) {
    await db
      .update(messages)
      .set({ outcome: 'unconfirmed', outcomeReason: 'The sender did not confirm the email in time, so nothing was done.' })
      .where(inArray(messages.id, expired.map((e) => e.messageId)));
  }
  await db
    .delete(emailConfirmations)
    .where(and(inArray(emailConfirmations.status, ['done', 'failed', 'expired']), lt(emailConfirmations.createdAt, new Date(now.getTime() - KEEP_MS))));
}
