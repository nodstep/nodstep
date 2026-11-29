/**
 * Button clicks in Slack. A click says which Slack account pressed which
 * button; what that person may do is decided here exactly as it is for the
 * web UI, by the same services. A button's value is only an id: pressing a
 * button one was never shown, or one that is out of date, decides nothing.
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '../../audit';
import { authForUser } from '../../auth/session';
import { config } from '../../config';
import { db } from '../../db/client';
import { users } from '../../db/schema';
import { HttpError } from '../../errors';
import { decideApproval } from '../../services/jobs';
import { plain, postMessage, updateMessage } from './api';
import { APPROVE, REJECT } from './notice-slack';
import { section } from './request-slack';

const Click = z.object({
  type: z.literal('block_actions'),
  team: z.object({ id: z.string() }),
  user: z.object({ id: z.string() }),
  channel: z.object({ id: z.string() }),
  message: z.object({ ts: z.string(), thread_ts: z.string().optional(), blocks: z.array(z.unknown()).optional() }),
  actions: z.array(z.object({ action_id: z.string(), value: z.string().optional() })).min(1),
});

/** Handle one click. Returns what it led to, for the log. */
export async function handleSlackClick(payload: unknown): Promise<string> {
  const parsed = Click.safeParse(payload);
  if (!parsed.success) return 'ignored';
  const click = parsed.data;
  if (click.team.id !== config.SLACK_TEAM_ID) return 'ignored';

  const [linked] = await db.select({ id: users.id }).from(users).where(eq(users.slackUserId, click.user.id));
  const auth = linked ? await authForUser(linked.id) : null;
  if (!auth) {
    await audit(db, { actor: null, action: 'slack.refused', detail: { reason: 'click from an account that is not linked to an active user', slackUserId: click.user.id } });
    return 'refused';
  }

  const { action_id: action, value } = click.actions[0]!;
  const thread = click.message.thread_ts ?? click.message.ts;
  // What the message said stays; its buttons are replaced by what happened.
  const shown = click.message.blocks?.find((b) => (b as { type?: string }).type === 'section');
  const close = (words: string) => updateMessage(click.channel.id, click.message.ts, words, [...(shown ? [shown] : []), section('*' + plain(words) + '*')]);

  if ((action === APPROVE || action === REJECT) && z.string().uuid().safeParse(value).success) {
    try {
      // The same check as in the web UI: is it theirs to decide, is it still waiting, may it be decided outside the web UI.
      await decideApproval(auth, value!, { decision: action === APPROVE ? 'approved' : 'rejected' }, 'slack');
      await close(action === APPROVE ? 'You approved this.' : 'You rejected this.');
      return action === APPROVE ? 'approval_approved' : 'approval_rejected';
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      await postMessage(click.channel.id, plain(err.message), { threadTs: thread });
      if (err.statusCode === 409 || err.statusCode === 404) await close('This is no longer waiting for a decision.');
      return 'refused';
    }
  }
  return 'ignored';
}
