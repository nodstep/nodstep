/**
 * Button clicks in the company's chat app. A click says which chat account
 * pressed which button; what that person may do is decided here exactly as it
 * is for the web UI, by the same services. A button's value is only an id:
 * pressing a button one was never shown, or one that is out of date, decides
 * nothing.
 */
import { z } from 'zod';
import type { ChatClick } from '@nodstep/channel-sdk';
import { audit } from '../../audit';
import { authForUser } from '../../auth/session';
import type { InstalledChannel } from '../../channels/registry';
import { db } from '../../db/client';
import { HttpError } from '../../errors';
import { userOfChatAccount } from '../../services/chat-accounts';
import { decideApproval } from '../../services/jobs';

/** Handle one click. Returns what it led to, for the log. */
export async function handleChatClick(chat: InstalledChannel, click: ChatClick): Promise<string> {
  if (!z.string().uuid().safeParse(click.itemId).success) return 'ignored';

  const linked = await userOfChatAccount(chat.id, click.person);
  const auth = linked ? await authForUser(linked) : null;
  if (!auth) {
    await audit(db, { actor: null, action: chat.id + '.refused', detail: { reason: 'click from an account that is not linked to an active user', account: click.person } });
    return 'refused';
  }

  const approve = click.action === 'approve';
  try {
    // The same check as in the web UI: is it theirs to decide, is it still waiting, may it be decided outside the web UI.
    await decideApproval(auth, click.itemId, { decision: approve ? 'approved' : 'rejected' }, chat.id);
    await chat.channel.closeButtons(click, approve ? 'You approved this.' : 'You rejected this.');
    return approve ? 'approval_approved' : 'approval_rejected';
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    await chat.channel.send({ conversation: click.conversation, thread: click.thread ?? click.message }, { lines: [err.message] });
    if (err.statusCode === 409 || err.statusCode === 404) await chat.channel.closeButtons(click, 'This is no longer waiting for a decision.');
    return 'refused';
  }
}
