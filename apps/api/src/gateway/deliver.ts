/**
 * The one place that decides how a person is told something by Nodstep:
 *
 * - The requester hears back the way they asked: in the email thread of a
 *   request made by email, in the chat thread of one made in the company's
 *   chat app (such as Slack).
 * - Everyone else, and a requester who asked in the web UI, by API or on a
 *   schedule, is told in the chat app if they have linked their account
 *   there, otherwise by email.
 *
 * If the chat app cannot deliver, the email is sent instead, so nothing is
 * lost by having linked.
 *
 * A notification goes only where the person may be told of it: as a system
 * admin set it for everyone, or as they chose for themselves (see
 * services/notifications.ts). Where the usual way is turned off, the other is
 * used; where both are, they are not told. What a workflow step says to
 * people is not a notification, and always goes.
 */
import { eq } from 'drizzle-orm';
import type { ChatTarget } from '@nodstep/channel-sdk';
import type { NotificationChannel, NotificationEvent } from '@nodstep/shared';
import { activeChannel, type InstalledChannel } from '../channels/registry';
import { db } from '../db/client';
import { messages, triggers } from '../db/schema';
import type { Notice, Person } from '../engine/actors';
import type { JobSummary } from '../engine/summary';
import type { JobRow } from '../engine/types';
import { chatAccountsOf } from '../services/chat-accounts';
import { channelsFor } from '../services/notifications';
import { chatPlace } from './chat/ids';
import { chatMessage, chatNotice, chatRuleProposal, chatSummary } from './chat/notices';
import { emailNotice } from './notice-mail';
import { emailRuleProposal, type RuleProposal } from './proposal-mail';
import { sendPlatformMail } from './outbound';
import { emailSummary } from './summary';

/** The chat accounts of these people, for those who have linked one. Nobody, while no chat app is connected. */
async function chatAccounts(chat: InstalledChannel | null, people: Person[]): Promise<Map<string, string>> {
  if (!chat) return new Map();
  return chatAccountsOf(
    chat.id,
    people.map((p) => p.id),
  );
}

/** How one person can be reached: where in the chat app, if anywhere, and whether email is the usual way even so. */
interface Route {
  chat: ChatTarget | null;
  /** Their chat account, for their own conversation with the bot, if they have linked one. */
  dm: string | null;
  emailFirst: boolean;
}

/** How each person was told: by email, or by the id of the chat channel. */
type Told = { person: Person; via: string };

/**
 * Tell each person the usual way for them, or the other way where the usual
 * one is turned off for this notification or the chat app fails. Those told
 * by email get one email together. `event` null: not a notification, so it
 * always goes. Says how each was told; someone who turned off both is left out.
 */
async function reach(
  chat: InstalledChannel | null,
  people: Person[],
  event: NotificationEvent | null,
  route: (person: Person) => Route,
  inChat: (chat: InstalledChannel, person: Person, where: ChatTarget, route: Route) => Promise<void>,
  byEmail: (people: Person[]) => Promise<void>,
): Promise<Told[]> {
  const allowed = event ? await channelsFor(people.map((p) => p.id), event) : null;
  const told: Told[] = [];
  const emailed: Person[] = [];
  for (const person of people) {
    const may = allowed?.get(person.id) ?? { email: true, chat: true };
    const way = route(person);
    const order: NotificationChannel[] = way.emailFirst ? ['email', 'chat'] : ['chat', 'email'];
    for (const channel of order.filter((c) => may[c])) {
      if (channel === 'email') {
        emailed.push(person);
        break;
      }
      if (!chat || !way.chat) continue;
      try {
        await inChat(chat, person, way.chat, way);
        told.push({ person, via: chat.id });
        break;
      } catch (err) {
        console.error('Could not tell ' + person.email + ' in ' + chat.name + (may.email ? ', so they are emailed instead' : ''), err);
      }
    }
  }
  if (emailed.length) {
    await byEmail(emailed);
    told.push(...emailed.map((person) => ({ person, via: 'email' })));
  }
  return told;
}

/**
 * How the request behind a job arrived: by email, in the company's chat app
 * (and where), or neither (the web UI, the API, a schedule). A request made in
 * a chat app the company no longer uses counts as neither.
 */
async function jobOrigin(chat: InstalledChannel | null, jobId: string): Promise<{ via: 'email' | 'chat' | 'other'; thread: ChatTarget | null }> {
  const [row] = await db
    .select({ channel: messages.channel, messageId: messages.messageId })
    .from(triggers)
    .innerJoin(messages, eq(messages.id, triggers.messageId))
    .where(eq(triggers.jobId, jobId))
    .limit(1);
  if (!row) return { via: 'other', thread: null };
  if (row.channel === 'email') return { via: 'email', thread: null };
  const place = chatPlace(row.messageId);
  if (chat && row.channel === chat.id && place) return { via: 'chat', thread: { conversation: place.conversation, thread: place.message } };
  return { via: 'other', thread: null };
}

/**
 * How each person is reached about a job, by the rule above: the requester
 * the way they asked; everyone else in the chat app if they have linked it.
 */
async function jobRoutes(chat: InstalledChannel | null, job: { id: string; requesterUserId: string }, people: Person[]): Promise<(person: Person) => Route> {
  const origin = people.some((p) => p.id === job.requesterUserId) ? await jobOrigin(chat, job.id) : null;
  const linked = await chatAccounts(chat, people);
  return (person) => {
    const dm = linked.get(person.id) ?? null;
    const asked = person.id === job.requesterUserId ? origin : null;
    if (!chat) return { chat: null, dm: null, emailFirst: true };
    // The requester who asked by email hears back by email, linked or not.
    if (asked?.via === 'email') return { chat: dm ? { person: dm } : null, dm, emailFirst: true };
    if (asked?.via === 'chat' && asked.thread) return { chat: asked.thread, dm, emailFirst: false };
    return { chat: dm ? { person: dm } : null, dm, emailFirst: false };
  };
}

/** The notification a notice is: something newly waiting for them, or a reminder that it still is. */
const noticeEvent = (notice: Notice): NotificationEvent => (notice.kind === 'approval' && notice.why === 'reminder' ? 'reminder' : 'waiting');

/**
 * Tell people that a job is waiting for them. A test run tells nobody, which
 * the email path knows. The requester of a job asked for in the chat app is
 * asked in the thread of the request, so the whole job reads as one
 * conversation, and the requester of a job asked for by email is asked by
 * email, linked or not; everyone else in their own conversation with the bot.
 */
export async function deliverNotice(job: JobRow, people: Person[], notice: Notice): Promise<void> {
  if (job.dryRun) return emailNotice(job, people, notice);
  const chat = activeChannel();
  await reach(
    chat,
    people,
    noticeEvent(notice),
    await jobRoutes(chat, job, people),
    async (chat, person, where, way) => {
      if ('thread' in where && where.thread && way.dm) {
        try {
          return await chatNotice(chat, job, person, where, notice);
        } catch (err) {
          // The request's thread may be gone; their own conversation with the bot still works.
          console.error('Could not ask ' + person.email + ' in the thread of their request, so they are asked directly', err);
        }
        return chatNotice(chat, job, person, { person: way.dm }, notice);
      }
      await chatNotice(chat, job, person, where, notice);
    },
    (rest) => emailNotice(job, rest, notice),
  );
}

/** Tell the requester how their job ended, the way they asked for it. */
export async function deliverSummary(summary: JobSummary): Promise<void> {
  if (summary.job.dryRun) return emailSummary(summary);
  const chat = activeChannel();
  const people = [summary.requester];
  await reach(chat, people, 'job_finished', await jobRoutes(chat, summary.job, people), (chat, _person, where) => chatSummary(chat, summary, where), () => emailSummary(summary));
}

/**
 * Tell the requester that their request started a job, in the thread of the
 * request: by email or in the chat app, as they asked. `say` words it for each.
 */
export async function deliverStarted(
  requester: Person,
  asked: { via: 'email' } | { via: 'chat'; thread: ChatTarget },
  say: { byEmail: () => Promise<void>; inChat: (chat: InstalledChannel, where: ChatTarget) => Promise<void> },
): Promise<void> {
  const chat = activeChannel();
  const dm = (await chatAccounts(chat, [requester])).get(requester.id) ?? null;
  const route: Route = asked.via === 'chat' ? { chat: asked.thread, dm, emailFirst: false } : { chat: dm ? { person: dm } : null, dm, emailFirst: true };
  await reach(chat, [requester], 'job_started', () => route, (chat, _person, where) => say.inChat(chat, where), say.byEmail);
}

/**
 * Say what a workflow step wrote to people inside the company, with files,
 * by the rule above. Those told by email get one email together, in the
 * job's thread. Says how each person was told. Not a notification: it always goes.
 */
export async function deliverMessage(
  job: { id: string; number: number; requesterUserId: string },
  people: Person[],
  message: { subject: string; text: string; files: { filename: string; contentType: string; content: Buffer }[] },
): Promise<Told[]> {
  const chat = activeChannel();
  return reach(
    chat,
    people,
    null,
    await jobRoutes(chat, job, people),
    (chat, person, where) => chatMessage(chat, job, person, where, message),
    async (rest) => {
      await sendPlatformMail({ to: rest.map((p) => p.email), subject: message.subject, text: message.text, attachments: message.files, job: { id: job.id, number: job.number } });
    },
  );
}

export async function deliverRuleProposal(people: Person[], proposal: RuleProposal): Promise<void> {
  const chat = activeChannel();
  const linked = await chatAccounts(chat, people);
  await reach(
    chat,
    people,
    'rule_proposal',
    (person) => {
      const dm = linked.get(person.id) ?? null;
      return { chat: dm ? { person: dm } : null, dm, emailFirst: false };
    },
    (chat, _person, where) => chatRuleProposal(chat, where, proposal),
    (rest) => emailRuleProposal(rest, proposal),
  );
}
