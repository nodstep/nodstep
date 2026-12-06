/**
 * The one place that decides how a person is told something by Nodstep:
 *
 * - The requester hears back the way they asked: in the email thread of a
 *   request made by email, in the Slack thread of one made in Slack.
 * - Everyone else, and a requester who asked in the web UI, by API or on a
 *   schedule, is told in Slack if they have linked their Slack account,
 *   otherwise by email.
 *
 * If Slack cannot deliver, the email is sent instead, so nothing is lost by
 * having linked.
 *
 * A notification goes only where the person may be told of it: as a system
 * admin set it for everyone, or as they chose for themselves (see
 * services/notifications.ts). Where the usual way is turned off, the other is
 * used; where both are, they are not told. What a workflow step says to
 * people is not a notification, and always goes.
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { NotificationChannel, NotificationEvent } from '@nodstep/shared';
import { db } from '../db/client';
import { messages, triggers, users } from '../db/schema';
import type { Notice, Person } from '../engine/actors';
import type { JobSummary } from '../engine/summary';
import type { JobRow } from '../engine/types';
import { channelsFor } from '../services/notifications';
import { emailNotice } from './notice-mail';
import { emailRuleProposal, type RuleProposal } from './proposal-mail';
import { slackConfigured } from './slack/api';
import { slackMessage, slackNotice, slackPlace, slackRuleProposal, slackSummary, type SlackWhere } from './slack/notice-slack';
import { sendPlatformMail } from './outbound';
import { emailSummary } from './summary';

/** The Slack accounts of these people, for those who have linked one. Nobody, while Slack is not connected. */
async function slackAccounts(people: Person[]): Promise<Map<string, string>> {
  if (!slackConfigured() || people.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, slackUserId: users.slackUserId })
    .from(users)
    .where(and(inArray(users.id, people.map((p) => p.id)), isNotNull(users.slackUserId)));
  return new Map(rows.map((r) => [r.id, r.slackUserId!]));
}

/** How one person can be reached: where in Slack, if anywhere, and whether email is the usual way even so. */
interface Route {
  slack: SlackWhere | null;
  /** Their own conversation with the bot, if they have linked Slack. */
  dm: string | null;
  emailFirst: boolean;
}

type Told = { person: Person; via: 'slack' | 'email' };

/**
 * Tell each person the usual way for them, or the other way where the usual
 * one is turned off for this notification or Slack fails. Those told by email
 * get one email together. `event` null: not a notification, so it always goes.
 * Says how each was told; someone who turned off both is left out.
 */
async function reach(
  people: Person[],
  event: NotificationEvent | null,
  route: (person: Person) => Route,
  inSlack: (person: Person, where: SlackWhere, route: Route) => Promise<void>,
  byEmail: (people: Person[]) => Promise<void>,
): Promise<Told[]> {
  const allowed = event ? await channelsFor(people.map((p) => p.id), event) : null;
  const told: Told[] = [];
  const emailed: Person[] = [];
  for (const person of people) {
    const may = allowed?.get(person.id) ?? { email: true, slack: true };
    const way = route(person);
    const order: NotificationChannel[] = way.emailFirst ? ['email', 'slack'] : ['slack', 'email'];
    for (const channel of order.filter((c) => may[c])) {
      if (channel === 'email') {
        emailed.push(person);
        break;
      }
      if (!way.slack) continue;
      try {
        await inSlack(person, way.slack, way);
        told.push({ person, via: 'slack' });
        break;
      } catch (err) {
        console.error('Could not tell ' + person.email + ' in Slack' + (may.email ? ', so they are emailed instead' : ''), err);
      }
    }
  }
  if (emailed.length) {
    await byEmail(emailed);
    told.push(...emailed.map((person) => ({ person, via: 'email' as const })));
  }
  return told;
}

/** How the request behind a job arrived: by email, in Slack (and where), or neither (the web UI, the API, a schedule). */
async function jobOrigin(jobId: string): Promise<{ via: 'email' | 'slack' | 'other'; place: { channel: string; ts: string } | null }> {
  const [row] = await db
    .select({ channel: messages.channel, messageId: messages.messageId })
    .from(triggers)
    .innerJoin(messages, eq(messages.id, triggers.messageId))
    .where(eq(triggers.jobId, jobId))
    .limit(1);
  if (!row) return { via: 'other', place: null };
  if (row.channel === 'slack') return { via: 'slack', place: slackPlace(row.messageId) };
  return { via: 'email', place: null };
}

/**
 * How each person is reached about a job, by the rule above: the requester
 * the way they asked; everyone else in Slack if they have linked it.
 */
async function jobRoutes(job: { id: string; requesterUserId: string }, people: Person[]): Promise<(person: Person) => Route> {
  const origin = people.some((p) => p.id === job.requesterUserId) ? await jobOrigin(job.id) : null;
  const linked = await slackAccounts(people);
  return (person) => {
    const dm = linked.get(person.id) ?? null;
    const asked = person.id === job.requesterUserId ? origin : null;
    if (!slackConfigured()) return { slack: null, dm: null, emailFirst: true };
    // The requester who asked by email hears back by email, linked to Slack or not.
    if (asked?.via === 'email') return { slack: dm ? { channel: dm } : null, dm, emailFirst: true };
    if (asked?.via === 'slack' && asked.place) return { slack: { channel: asked.place.channel, threadTs: asked.place.ts }, dm, emailFirst: false };
    return { slack: dm ? { channel: dm } : null, dm, emailFirst: false };
  };
}

/** The notification a notice is: something newly waiting for them, or a reminder that it still is. */
const noticeEvent = (notice: Notice): NotificationEvent => (notice.kind === 'approval' && notice.why === 'reminder' ? 'reminder' : 'waiting');

/**
 * Tell people that a job is waiting for them. A test run tells nobody, which
 * the email path knows. The requester of a job asked for in Slack is asked in
 * the thread of the request, so the whole job reads as one conversation, and
 * the requester of a job asked for by email is asked by email, linked to Slack
 * or not; everyone else in their own conversation with the bot.
 */
export async function deliverNotice(job: JobRow, people: Person[], notice: Notice): Promise<void> {
  if (job.dryRun) return emailNotice(job, people, notice);
  await reach(
    people,
    noticeEvent(notice),
    await jobRoutes(job, people),
    async (person, where, way) => {
      if (where.threadTs && way.dm) {
        try {
          return await slackNotice(job, person, where, notice);
        } catch (err) {
          // The request's thread may be gone; their own conversation with the bot still works.
          console.error('Could not ask ' + person.email + ' in the thread of their request, so they are asked directly', err);
        }
        return slackNotice(job, person, { channel: way.dm }, notice);
      }
      await slackNotice(job, person, where, notice);
    },
    (rest) => emailNotice(job, rest, notice),
  );
}

/** Tell the requester how their job ended, the way they asked for it. */
export async function deliverSummary(summary: JobSummary): Promise<void> {
  if (summary.job.dryRun) return emailSummary(summary);
  const people = [summary.requester];
  await reach(people, 'job_finished', await jobRoutes(summary.job, people), (_person, where) => slackSummary(summary, where), () => emailSummary(summary));
}

/**
 * Tell the requester that their request started a job, in the thread of the
 * request: by email or in Slack, as they asked. `say` words it for each.
 */
export async function deliverStarted(
  requester: Person,
  asked: { via: 'email' } | { via: 'slack'; thread: SlackWhere },
  say: { byEmail: () => Promise<void>; inSlack: (where: SlackWhere) => Promise<void> },
): Promise<void> {
  const dm = (await slackAccounts([requester])).get(requester.id) ?? null;
  const route: Route = asked.via === 'slack' ? { slack: asked.thread, dm, emailFirst: false } : { slack: dm ? { channel: dm } : null, dm, emailFirst: true };
  await reach([requester], 'job_started', () => route, (_person, where) => say.inSlack(where), say.byEmail);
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
  return reach(
    people,
    null,
    await jobRoutes(job, people),
    (person, where) => slackMessage(job, person, where, message),
    async (rest) => {
      await sendPlatformMail({ to: rest.map((p) => p.email), subject: message.subject, text: message.text, attachments: message.files, job: { id: job.id, number: job.number } });
    },
  );
}

export async function deliverRuleProposal(people: Person[], proposal: RuleProposal): Promise<void> {
  const linked = await slackAccounts(people);
  await reach(
    people,
    'rule_proposal',
    (person) => {
      const dm = linked.get(person.id) ?? null;
      return { slack: dm ? { channel: dm } : null, dm, emailFirst: false };
    },
    (_person, where) => slackRuleProposal(where.channel, proposal),
    (rest) => emailRuleProposal(rest, proposal),
  );
}
