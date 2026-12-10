/**
 * What happens to a message someone sends the bot in the company's chat app.
 * As with email, who is writing is settled first: a chat account that is not
 * linked to an active user gets a link to sign in with, and nothing it wrote
 * is read.
 *
 * A direct conversation has no subject and never ends, so threads stand in
 * for email threads: a message on its own is a new request, the bot answers
 * in a thread under it, and a reply in that thread is about that request or
 * the job it started.
 */
import { and, count, desc, eq, gt, inArray, isNull, like, lt, or, sql } from 'drizzle-orm';
import type { ChatInbound, ChatLine } from '@nodstep/channel-sdk';
import { audit } from '../../audit';
import { authForUser, type AuthContext } from '../../auth/session';
import { activeChannel, type InstalledChannel } from '../../channels/registry';
import { db } from '../../db/client';
import { auditLog, chatEvents, escalations, jobs, messages, triggers } from '../../db/schema';
import type { ModelAdapter } from '../../model';
import { HttpError } from '../../errors';
import { userOfChatAccount } from '../../services/chat-accounts';
import { offerChatLink } from '../../services/chat-links';
import { answerEscalation, deliverEvent } from '../../services/jobs';
import { handleRequest } from '../../services/requests';
import { deliverStarted } from '../deliver';
import { startedEmail } from '../notice-mail';
import { appUrl, itemLink, sendPlatformMail } from '../outbound';
import { chatMessageId, chatPlace, startingWith } from './ids';
import { outcomeLines } from './words';

export type ChatDisposition =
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
export const CHAT_MESSAGES_PER_HOUR = 60;
/** A message on its own answers the bot's last question only this long after the request it was about. */
const ANSWER_WINDOW_MS = 24 * 60 * 60_000;

/** Keep a delivery from a chat app for the worker. A repeat of one already kept changes nothing. */
export async function queueChatEvent(channel: string, eventId: string, payload: unknown): Promise<void> {
  await db.insert(chatEvents).values({ channel, eventId, payload }).onConflictDoNothing();
}

export class ChatGateway {
  constructor(private readonly deps: { model: ModelAdapter }) {}

  async receive(chat: InstalledChannel, payload: unknown): Promise<ChatDisposition> {
    const dm = chat.channel.message(payload);
    if (!dm) return 'ignored';
    const say = (lines: ChatLine[], thread?: string) => chat.channel.send({ conversation: dm.conversation, ...(thread ? { thread } : {}) }, { lines });

    const linked = await userOfChatAccount(chat.id, dm.person);
    if (!linked) return this.offerLink(chat, dm);

    const auth = await authForUser(linked);
    if (!auth) {
      // Disabled or expired. Said plainly, and nothing they wrote is acted on.
      await audit(db, { actor: null, action: chat.id + '.refused', object: 'user:' + linked, detail: { reason: 'account not active', account: dm.person } });
      await say(['Your Nodstep account is not active, so I cannot act on this. Ask your admin.']);
      return 'refused';
    }

    const id = chatMessageId(chat.id, dm.conversation, dm.message);
    const [seen] = await db.select({ id: messages.id }).from(messages).where(eq(messages.messageId, id));
    if (seen) return 'duplicate';
    if (await this.overLimit(chat, auth, dm)) return 'limited';

    const [message] = await db
      .insert(messages)
      .values({
        direction: 'inbound',
        channel: chat.id,
        messageId: id,
        inReplyTo: dm.thread ? chatMessageId(chat.id, dm.conversation, dm.thread) : null,
        from: auth.user.email,
        authorText: dm.text,
        authResult: { disposition: 'accepted', account: dm.person },
      })
      .returning();

    let outcome: { disposition: ChatDisposition; jobId?: string; reason?: string };
    try {
      outcome = await this.route(chat, dm, message!, auth);
    } catch (err) {
      console.error('Could not handle ' + chat.name + ' message ' + id, err);
      await audit(db, { actor: auth.user, action: chat.id + '.failed', object: 'message:' + message!.id, detail: { error: String(err) } });
      outcome = { disposition: 'failed', reason: err instanceof Error ? err.message : String(err) };
    }
    await db
      .update(messages)
      .set({ outcome: outcome.disposition, outcomeReason: outcome.reason ?? null, ...(outcome.jobId ? { jobId: outcome.jobId } : {}) })
      .where(eq(messages.id, message!.id));
    return outcome.disposition;
  }

  private async offerLink(chat: InstalledChannel, dm: ChatInbound): Promise<ChatDisposition> {
    const url = await offerChatLink(chat, { externalUserId: dm.person, name: (await chat.channel.person(dm.person)).name, conversation: dm.conversation });
    if (!url) return 'link_already_offered';
    await chat.channel.send(
      { conversation: dm.conversation },
      {
        lines: [
          {
            text: 'I do not know who you are in Nodstep yet, so I have not read your message. Open this link while signed in to Nodstep to link this ' + chat.name + ' account. It works once, for 15 minutes: ',
            link: url,
          },
        ],
      },
    );
    return 'link_offered';
  }

  /** Too many messages in the last hour: said once, and the rest are left unread until the hour has passed. */
  private async overLimit(chat: InstalledChannel, auth: AuthContext, dm: ChatInbound): Promise<boolean> {
    const since = new Date(Date.now() - 60 * 60_000);
    const [recent] = await db
      .select({ n: count() })
      .from(messages)
      .where(and(eq(messages.channel, chat.id), eq(messages.direction, 'inbound'), eq(messages.from, auth.user.email), gt(messages.createdAt, since)));
    if (Number(recent?.n ?? 0) < CHAT_MESSAGES_PER_HOUR) return false;
    const action = chat.id + '.limited';
    const [told] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, action), eq(auditLog.actorUserId, auth.user.id), gt(auditLog.at, since)))
      .limit(1);
    if (!told) {
      await audit(db, { actor: auth.user, action, detail: { perHour: CHAT_MESSAGES_PER_HOUR } });
      await chat.channel.send(
        { conversation: dm.conversation, thread: dm.thread ?? dm.message },
        { lines: ['That is more messages than I act on in an hour (' + CHAT_MESSAGES_PER_HOUR + '), so I am leaving the rest unread for now. Try again later, or use Nodstep in the browser.'] },
      );
    }
    return true;
  }

  /** Decide what a message is about: the request or job of the thread it is in, the bot's last question, or something new. */
  private async route(chat: InstalledChannel, dm: ChatInbound, message: MessageRow, auth: AuthContext) {
    if (dm.thread) {
      const rootId = chatMessageId(chat.id, dm.conversation, dm.thread);
      const [root] = await db.select().from(messages).where(eq(messages.messageId, rootId));
      // Under a notice the bot sent this person: an answer to what it asked.
      if (root?.direction === 'outbound') return root.itemId && root.to.includes(auth.user.email) ? this.noticeReply(chat, root, dm, message, auth) : { disposition: 'recorded' as const };
      if (root?.jobId) return this.jobReply(chat, root.jobId, dm, message, auth);
      const [about] = root ? await db.select().from(triggers).where(and(eq(triggers.messageId, root.id), eq(triggers.senderUserId, auth.user.id))) : [];
      if (about?.status === 'clarifying') return this.request(chat, dm, message, auth, { trigger: about, original: root! });
    }
    // Not in such a thread. If the last thing between them was a question from the bot, this is the answer.
    const [last] = await db
      .select({ trigger: triggers, original: messages })
      .from(triggers)
      .innerJoin(messages, eq(messages.id, triggers.messageId))
      .where(and(eq(triggers.senderUserId, auth.user.id), eq(messages.channel, chat.id)))
      .orderBy(desc(triggers.createdAt))
      .limit(1);
    const asked = last?.trigger.status === 'clarifying' && last.trigger.createdAt.getTime() > Date.now() - ANSWER_WINDOW_MS ? last : undefined;
    return this.request(chat, dm, message, auth, asked);
  }

  /** A new request, or the answer to the question the bot asked about an earlier one. */
  private async request(chat: InstalledChannel, dm: ChatInbound, message: MessageRow, auth: AuthContext, asked?: { trigger: TriggerRow; original: MessageRow }) {
    let trigger: TriggerRow;
    let source = message;
    let text = message.authorText;
    if (asked) {
      trigger = asked.trigger;
      source = asked.original;
      text = asked.original.authorText + '\n\nIn answer to "' + ((asked.trigger.allocatorDecision as { question?: string } | null)?.question ?? '') + '":\n' + message.authorText;
    } else {
      [trigger] = (await db.insert(triggers).values({ messageId: message.id, senderUserId: auth.user.id }).returning()) as [TriggerRow];
      await audit(db, { actor: auth.user, action: 'request.asked', object: 'trigger:' + trigger.id, detail: { via: chat.id, request: text.length > 120 ? text.slice(0, 119) + '…' : text } });
    }
    // Answers go in the thread under the request itself, wherever the answer to a question was typed.
    const original = asked ? chatPlace(source.messageId) : null;
    const thread = { conversation: original?.conversation ?? dm.conversation, thread: original?.message ?? dm.thread ?? dm.message };

    // A chat message has no subject; its first line is the nearest thing.
    const subject = (source.authorText.split('\n')[0] ?? '').slice(0, 80);
    const result = await handleRequest(this.deps.model, auth, trigger, { source: chat.id, subject, text, messageId: source.id });

    const answer = outcomeLines(result, auth.permissions.workflows.start === '*');
    if (result.outcome === 'job_started') {
      // A notification each person may turn off, or have by email instead.
      const { job, workflow, allocation } = result;
      await deliverStarted(auth.user, { via: 'chat', thread }, {
        inChat: async (chat, where) => void (await chat.channel.send(where, { lines: answer })),
        byEmail: async () => {
          const started = startedEmail(job, workflow.name, allocation.interpretation);
          await sendPlatformMail({ to: [auth.user.email], subject: started.subject, text: started.lines.join('\n'), job });
        },
      });
    } else {
      await chat.channel.send(thread, { lines: answer });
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
  private async noticeReply(chat: InstalledChannel, notice: MessageRow, dm: ChatInbound, message: MessageRow, auth: AuthContext) {
    const say = (words: ChatLine) => chat.channel.send({ conversation: dm.conversation, thread: dm.thread! }, { lines: [words] });
    const jobId = notice.jobId ?? undefined;
    const [question] = await db.select({ id: escalations.id }).from(escalations).where(eq(escalations.id, notice.itemId!));
    if (!question) {
      await say({ text: 'I have not taken that as a decision. Use the buttons above, or decide it in Nodstep: ', link: await itemLink(notice.itemId!) });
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
  private async jobReply(chat: InstalledChannel, jobId: string, dm: ChatInbound, message: MessageRow, auth: AuthContext) {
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
          like(messages.messageId, startingWith(chatMessageId(chat.id, dm.conversation, ''))),
          sql`${messages.to} @> ${JSON.stringify([auth.user.email])}::jsonb`,
          isNull(escalations.decidedAt),
        ),
      )
      .orderBy(desc(messages.createdAt))
      .limit(1);
    if (asked) return this.noticeReply(chat, asked.notice, dm, message, auth);
    const delivered = await deliverEvent(job.id, 'reply', { messageId: message.id, text: message.authorText, attachments: [] });
    if (delivered) return { disposition: 'event_delivered' as const, jobId };
    await chat.channel.send(
      { conversation: dm.conversation, thread: dm.thread! },
      { lines: ['Your reply was added to JOB-' + job.number + ', but the job is not waiting for anything from you right now.', { text: 'See the job: ', link: appUrl('/jobs/' + job.id) }] },
    );
    return { disposition: 'recorded' as const, jobId };
  }
}

/** One taken this long ago and never finished was cut off, for example by a restart. */
const STALE_MS = 5 * 60_000;

/** Work through what the company's chat app has delivered. Returns how many were handled. */
export async function processChatEvents(gateway: ChatGateway, onHandled?: (outcome: string) => void): Promise<number> {
  const chat = activeChannel();
  if (!chat) return 0;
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
          sql`(select ${chatEvents.id} from ${chatEvents} where ${and(eq(chatEvents.channel, chat.id), waiting)} order by ${chatEvents.createdAt} limit 1 for update skip locked)`,
        ),
      )
      .returning();
    if (!event) return handled;
    let outcome: string;
    let status: 'done' | 'failed' = 'done';
    try {
      outcome = await gateway.receive(chat, event.payload);
    } catch (err) {
      status = 'failed';
      outcome = err instanceof Error ? err.message : String(err);
      console.error('Could not handle a ' + chat.name + ' message', err);
    }
    await db.update(chatEvents).set({ status, outcome }).where(eq(chatEvents.id, event.id));
    onHandled?.(status === 'done' ? outcome : 'failed (' + outcome + ')');
    handled += 1;
  }
}
