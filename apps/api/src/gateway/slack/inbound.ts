/**
 * What happens to a message someone sends the bot in Slack. As with email,
 * who is writing is settled first: a Slack account that is not linked to an
 * active user gets a link to sign in with, and nothing it wrote is read.
 *
 * A direct conversation in Slack has no subject and never ends, so threads
 * stand in for email threads: a message on its own is a new request, the bot
 * answers in a thread under it, and a reply in that thread is about that
 * request or the job it started.
 */
import { and, count, desc, eq, gt, inArray, isNull, like, lt, or, sql } from 'drizzle-orm';
import { audit } from '../../audit';
import { authForUser, type AuthContext } from '../../auth/session';
import { db } from '../../db/client';
import { auditLog, chatEvents, escalations, jobs, messages, triggers } from '../../db/schema';
import type { ModelAdapter } from '../../model';
import { HttpError } from '../../errors';
import { answerEscalation, deliverEvent } from '../../services/jobs';
import { handleRequest } from '../../services/requests';
import { userOfChatAccount } from '../../services/chat-accounts';
import { offerSlackLink } from '../../services/slack-links';
import { deliverStarted } from '../deliver';
import { startedEmail } from '../notice-mail';
import { appUrl, itemLink, sendPlatformMail } from '../outbound';
import { postMessage, SLACK, slackConfigured, slackNameOf, typedText } from './api';
import { slackMessageId, slackPlace } from './notice-slack';
import { outcomeText } from './request-slack';
import { directMessage, type DirectMessage } from './verify';

export type SlackDisposition =
  | 'ignored'
  | 'duplicate'
  | 'link_offered'
  | 'link_already_offered'
  | 'refused'
  | 'limited'
  | 'job_started'
  | 'clarifying'
  | 'no_workflow'
  | 'not_a_job'
  | 'failed'
  | 'event_delivered'
  | 'escalation_answered'
  | 'recorded';

type MessageRow = typeof messages.$inferSelect;
type TriggerRow = typeof triggers.$inferSelect;

/** One person's messages the bot acts on in an hour. Each can cost a call to the AI. */
export const SLACK_MESSAGES_PER_HOUR = 60;
/** A message on its own answers the bot's last question only this long after the request it was about. */
const ANSWER_WINDOW_MS = 24 * 60 * 60_000;

/** Keep a delivery from Slack for the worker. A repeat of one already kept changes nothing. */
export async function queueSlackEvent(eventId: string, event: unknown): Promise<void> {
  await db.insert(chatEvents).values({ channel: SLACK, eventId, payload: event }).onConflictDoNothing();
}

export class SlackGateway {
  constructor(private readonly deps: { model: ModelAdapter }) {}

  async receive(event: unknown): Promise<SlackDisposition> {
    const dm = directMessage(event);
    if (!dm) return 'ignored';

    const linked = await userOfChatAccount(SLACK, dm.user);
    if (!linked) return this.offerLink(dm);

    const auth = await authForUser(linked);
    if (!auth) {
      // Disabled or expired. Said plainly, and nothing they wrote is acted on.
      await audit(db, { actor: null, action: 'slack.refused', object: 'user:' + linked, detail: { reason: 'account not active', slackUserId: dm.user } });
      await postMessage(dm.channel, 'Your Nodstep account is not active, so I cannot act on this. Ask your admin.');
      return 'refused';
    }

    const id = slackMessageId(dm.channel, dm.ts);
    const [seen] = await db.select({ id: messages.id }).from(messages).where(eq(messages.messageId, id));
    if (seen) return 'duplicate';
    if (await this.overLimit(auth, dm)) return 'limited';

    const [message] = await db
      .insert(messages)
      .values({
        direction: 'inbound',
        channel: 'slack',
        messageId: id,
        inReplyTo: dm.threadTs ? slackMessageId(dm.channel, dm.threadTs) : null,
        from: auth.user.email,
        authorText: typedText(dm.text),
        authResult: { disposition: 'accepted', slackUserId: dm.user },
      })
      .returning();

    let outcome: { disposition: SlackDisposition; jobId?: string; reason?: string };
    try {
      outcome = await this.route(dm, message!, auth);
    } catch (err) {
      console.error('Could not handle Slack message ' + id, err);
      await audit(db, { actor: auth.user, action: 'slack.failed', object: 'message:' + message!.id, detail: { error: String(err) } });
      outcome = { disposition: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    await db
      .update(messages)
      .set({ outcome: outcome.disposition, outcomeReason: outcome.reason ?? null, ...(outcome.jobId ? { jobId: outcome.jobId } : {}) })
      .where(eq(messages.id, message!.id));
    return outcome.disposition;
  }

  private async offerLink(dm: DirectMessage): Promise<SlackDisposition> {
    const url = await offerSlackLink({ userId: dm.user, name: await slackNameOf(dm.user), channel: dm.channel });
    if (!url) return 'link_already_offered';
    await postMessage(
      dm.channel,
      'I do not know who you are in Nodstep yet, so I have not read your message. Open this link while signed in to Nodstep to link this Slack account. It works once, for 15 minutes: ' + url,
    );
    return 'link_offered';
  }

  /** Too many messages in the last hour: said once, and the rest are left unread until the hour has passed. */
  private async overLimit(auth: AuthContext, dm: DirectMessage): Promise<boolean> {
    const since = new Date(Date.now() - 60 * 60_000);
    const [recent] = await db
      .select({ n: count() })
      .from(messages)
      .where(and(eq(messages.channel, 'slack'), eq(messages.direction, 'inbound'), eq(messages.from, auth.user.email), gt(messages.createdAt, since)));
    if (Number(recent?.n ?? 0) < SLACK_MESSAGES_PER_HOUR) return false;
    const [told] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, 'slack.limited'), eq(auditLog.actorUserId, auth.user.id), gt(auditLog.at, since)))
      .limit(1);
    if (!told) {
      await audit(db, { actor: auth.user, action: 'slack.limited', detail: { perHour: SLACK_MESSAGES_PER_HOUR } });
      await postMessage(dm.channel, 'That is more messages than I act on in an hour (' + SLACK_MESSAGES_PER_HOUR + '), so I am leaving the rest unread for now. Try again later, or use Nodstep in the browser.', { threadTs: dm.threadTs ?? dm.ts });
    }
    return true;
  }

  /** Decide what a message is about: the request or job of the thread it is in, the bot's last question, or something new. */
  private async route(dm: DirectMessage, message: MessageRow, auth: AuthContext) {
    if (dm.threadTs) {
      const rootId = slackMessageId(dm.channel, dm.threadTs);
      const [root] = await db.select().from(messages).where(eq(messages.messageId, rootId));
      // Under a notice the bot sent this person: an answer to what it asked.
      if (root?.direction === 'outbound') return root.itemId && root.to.includes(auth.user.email) ? this.noticeReply(root, dm, message, auth) : { disposition: 'recorded' as const };
      if (root?.jobId) return this.jobReply(root.jobId, dm, message, auth);
      const [about] = root ? await db.select().from(triggers).where(and(eq(triggers.messageId, root.id), eq(triggers.senderUserId, auth.user.id))) : [];
      if (about?.status === 'clarifying') return this.request(dm, message, auth, { trigger: about, original: root! });
    }
    // Not in such a thread. If the last thing between them was a question from the bot, this is the answer.
    const [last] = await db
      .select({ trigger: triggers, original: messages })
      .from(triggers)
      .innerJoin(messages, eq(messages.id, triggers.messageId))
      .where(and(eq(triggers.senderUserId, auth.user.id), eq(messages.channel, 'slack')))
      .orderBy(desc(triggers.createdAt))
      .limit(1);
    const asked = last?.trigger.status === 'clarifying' && last.trigger.createdAt.getTime() > Date.now() - ANSWER_WINDOW_MS ? last : undefined;
    return this.request(dm, message, auth, asked);
  }

  /** A new request, or the answer to the question the bot asked about an earlier one. */
  private async request(dm: DirectMessage, message: MessageRow, auth: AuthContext, asked?: { trigger: TriggerRow; original: MessageRow }) {
    let trigger: TriggerRow;
    let source = message;
    let text = message.authorText;
    if (asked) {
      trigger = asked.trigger;
      source = asked.original;
      text = asked.original.authorText + '\n\nIn answer to "' + ((asked.trigger.allocatorDecision as { question?: string } | null)?.question ?? '') + '":\n' + message.authorText;
    } else {
      [trigger] = (await db.insert(triggers).values({ messageId: message.id, senderUserId: auth.user.id }).returning()) as [TriggerRow];
      await audit(db, { actor: auth.user, action: 'request.asked', object: 'trigger:' + trigger.id, detail: { via: 'slack', request: text.length > 120 ? text.slice(0, 119) + '…' : text } });
    }
    // Answers go in the thread under the request itself, wherever the answer to a question was typed.
    const place = asked ? slackPlace(source.messageId)! : { channel: dm.channel, ts: dm.threadTs ?? dm.ts };
    const say = (words: string, blocks?: unknown[]) => postMessage(place.channel, words, { threadTs: place.ts, ...(blocks ? { blocks } : {}) });

    // A chat message has no subject; its first line is the nearest thing.
    const subject = (source.authorText.split('\n')[0] ?? '').slice(0, 80);
    const result = await handleRequest(this.deps.model, auth, trigger, { source: 'slack', subject, text, messageId: source.id });

    const answer = outcomeText(result, auth.permissions.workflows.start === '*');
    if (result.outcome === 'job_started') {
      // A notification each person may turn off, or have by email instead.
      const { job, workflow, allocation } = result;
      await deliverStarted(auth.user, { via: 'slack', thread: { channel: place.channel, threadTs: place.ts } }, {
        inSlack: async (where) => void (await postMessage(where.channel, answer, where.threadTs ? { threadTs: where.threadTs } : {})),
        byEmail: async () => {
          const started = startedEmail(job, workflow.name, allocation.interpretation);
          await sendPlatformMail({ to: [auth.user.email], subject: started.subject, text: started.lines.join('\n'), job });
        },
      });
    } else {
      await say(answer);
    }
    switch (result.outcome) {
      case 'job_started':
        await db.update(messages).set({ jobId: result.job.id }).where(inArray(messages.id, [message.id, source.id]));
        return { disposition: 'job_started' as const, jobId: result.job.id };
      case 'question':
        return { disposition: 'clarifying' as const };
      case 'failed':
        return { disposition: 'failed' as const, reason: result.reason };
      default:
        return { disposition: result.outcome };
    }
  }

  /**
   * A reply in the thread of a notice. A question from the AI is answered in
   * the person's own words. An approval is not decided by what someone
   * types: it has buttons, or is decided in Nodstep.
   */
  private async noticeReply(notice: MessageRow, dm: DirectMessage, message: MessageRow, auth: AuthContext) {
    const say = (words: string) => postMessage(dm.channel, words, { threadTs: dm.threadTs! });
    const jobId = notice.jobId ?? undefined;
    const [question] = await db.select({ id: escalations.id }).from(escalations).where(eq(escalations.id, notice.itemId!));
    if (!question) {
      await say('I have not taken that as a decision. Use the buttons above, or decide it in Nodstep: ' + (await itemLink(notice.itemId!)));
      return { disposition: 'recorded' as const, jobId };
    }
    if (!message.authorText) return { disposition: 'recorded' as const, jobId };
    try {
      await answerEscalation(auth, question.id, message.authorText);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      await say(err.message);
      return { disposition: 'recorded' as const, jobId, reason: err.message };
    }
    await say('Thanks. The job carries on with your decision.');
    return { disposition: 'escalation_answered' as const, jobId };
  }

  /**
   * A reply in the thread of a request that became a job: the requester's
   * answer to a question from the AI that was asked in this thread, or else
   * to a step that waits for a reply.
   */
  private async jobReply(jobId: string, dm: DirectMessage, message: MessageRow, auth: AuthContext) {
    const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
    if (!job || job.requesterUserId !== auth.user.id) return { disposition: 'recorded' as const, jobId };
    // The newest question still open that was asked of this person in this conversation.
    const [asked] = await db
      .select({ notice: messages })
      .from(messages)
      .innerJoin(escalations, eq(escalations.id, messages.itemId))
      .where(
        and(
          eq(messages.jobId, job.id),
          eq(messages.direction, 'outbound'),
          like(messages.messageId, slackMessageId(dm.channel, '') + '%'),
          sql`${messages.to} @> ${JSON.stringify([auth.user.email])}::jsonb`,
          isNull(escalations.decidedAt),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    if (asked) return this.noticeReply(asked.notice, dm, message, auth);
    const delivered = await deliverEvent(job.id, 'reply', { messageId: message.id, text: message.authorText, attachments: [] });
    if (delivered) return { disposition: 'event_delivered' as const, jobId };
    await postMessage(dm.channel, 'Your reply was added to JOB-' + job.number + ', but the job is not waiting for anything from you right now.\nSee the job: ' + appUrl('/jobs/' + job.id), { threadTs: dm.threadTs! });
    return { disposition: 'recorded' as const, jobId };
  }
}

/** One taken this long ago and never finished was cut off, for example by a restart. */
const STALE_MS = 5 * 60_000;

/** Work through what Slack has delivered. Returns how many were handled. */
export async function processSlackEvents(gateway: SlackGateway, onHandled?: (outcome: string) => void): Promise<number> {
  if (!slackConfigured()) return 0;
  let handled = 0;
  for (;;) {
    // Taken one at a time, in order, so a person's messages are read in the order they wrote them.
    const waiting = or(eq(chatEvents.status, 'pending'), and(eq(chatEvents.status, 'working'), lt(chatEvents.claimedAt, new Date(Date.now() - STALE_MS))));
    const [event] = await db
      .update(chatEvents)
      .set({ status: 'working', claimedAt: new Date() })
      .where(
        eq(
          chatEvents.id,
          sql`(select ${chatEvents.id} from ${chatEvents} where ${and(eq(chatEvents.channel, SLACK), waiting)} order by ${chatEvents.createdAt} limit 1 for update skip locked)`,
        ),
      )
      .returning();
    if (!event) return handled;
    let outcome: string;
    let status: 'done' | 'failed' = 'done';
    try {
      outcome = await gateway.receive(event.payload);
    } catch (err) {
      status = 'failed';
      outcome = err instanceof Error ? err.message : String(err);
      console.error('Could not handle a Slack message', err);
    }
    await db.update(chatEvents).set({ status, outcome }).where(eq(chatEvents.id, event.id));
    onHandled?.(status === 'done' ? outcome : 'failed (' + outcome + ')');
    handled += 1;
  }
}
