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
 */
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '../db/client';
import { messages, triggers, users } from '../db/schema';
import type { Notice, Person } from '../engine/actors';
import type { JobSummary } from '../engine/summary';
import type { JobRow } from '../engine/types';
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

/** Tell each person in Slack if they are linked and it works; everyone else, and anyone `emailOnly` names, in one email. */
async function tell(
  people: Person[],
  inSlack: (person: Person, slackUserId: string) => Promise<void>,
  byEmail: (people: Person[]) => Promise<void>,
  emailOnly: (person: Person) => boolean = () => false,
): Promise<void> {
  const linked = await slackAccounts(people);
  const emailed: Person[] = [];
  for (const person of people) {
    const slackUserId = emailOnly(person) ? undefined : linked.get(person.id);
    if (!slackUserId) {
      emailed.push(person);
      continue;
    }
    try {
      await inSlack(person, slackUserId);
    } catch (err) {
      console.error('Could not tell ' + person.email + ' in Slack, so they are emailed instead', err);
      emailed.push(person);
    }
  }
  if (emailed.length) await byEmail(emailed);
}

/**
 * Tell people that a job is waiting for them. A test run tells nobody, which
 * the email path knows. The requester of a job asked for in Slack is asked in
 * the thread of the request, so the whole job reads as one conversation, and
 * the requester of a job asked for by email is asked by email, linked to Slack
 * or not; everyone else in their own conversation with the bot.
 */
export async function deliverNotice(job: JobRow, people: Person[], notice: Notice): Promise<void> {
  if (job.dryRun) return emailNotice(job, people, notice);
  const origin = people.some((p) => p.id === job.requesterUserId) ? await jobOrigin(job.id) : null;
  const thread = origin?.via === 'slack' && origin.place ? { channel: origin.place.channel, threadTs: origin.place.ts } : null;
  await tell(
    people,
    async (person, slackUserId) => {
      if (thread && person.id === job.requesterUserId) {
        try {
          return await slackNotice(job, person, thread, notice);
        } catch (err) {
          // The request's thread may be gone; their own conversation with the bot still works.
          console.error('Could not ask ' + person.email + ' in the thread of their request, so they are asked directly', err);
        }
      }
      await slackNotice(job, person, { channel: slackUserId }, notice);
    },
    (rest) => emailNotice(job, rest, notice),
    (person) => origin?.via === 'email' && person.id === job.requesterUserId,
  );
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
 * Tell people about a job, by the rule above: each person in Slack where the
 * rule says and it works; everyone else in one email. Says how each was told.
 */
async function tellAboutJob(
  job: { id: string; requesterUserId: string },
  people: Person[],
  inSlack: (person: Person, where: SlackWhere) => Promise<void>,
  byEmail: (people: Person[]) => Promise<void>,
): Promise<{ person: Person; via: 'slack' | 'email' }[]> {
  const origin = people.some((p) => p.id === job.requesterUserId) ? await jobOrigin(job.id) : null;
  const linked = await slackAccounts(people);
  const told: { person: Person; via: 'slack' | 'email' }[] = [];
  const emailed: Person[] = [];
  for (const person of people) {
    const asked = person.id === job.requesterUserId ? origin : null;
    // The requester who asked by email hears back by email, linked to Slack or not.
    const where: SlackWhere | null =
      asked?.via === 'email' || !slackConfigured()
        ? null
        : asked?.via === 'slack' && asked.place
          ? { channel: asked.place.channel, threadTs: asked.place.ts }
          : linked.has(person.id)
            ? { channel: linked.get(person.id)! }
            : null;
    if (where) {
      try {
        await inSlack(person, where);
        told.push({ person, via: 'slack' });
        continue;
      } catch (err) {
        console.error('Could not tell ' + person.email + ' in Slack, so they are emailed instead', err);
      }
    }
    emailed.push(person);
  }
  if (emailed.length) {
    await byEmail(emailed);
    told.push(...emailed.map((person) => ({ person, via: 'email' as const })));
  }
  return told;
}

/** Tell the requester how their job ended, the way they asked for it. */
export async function deliverSummary(summary: JobSummary): Promise<void> {
  if (summary.job.dryRun) return emailSummary(summary);
  await tellAboutJob(summary.job, [summary.requester], (_person, where) => slackSummary(summary, where), () => emailSummary(summary));
}

/**
 * Say what a workflow step wrote to people inside the company, with files,
 * by the rule above. Those told by email get one email together, in the
 * job's thread. Says how each person was told.
 */
export async function deliverMessage(
  job: { id: string; number: number; requesterUserId: string },
  people: Person[],
  message: { subject: string; text: string; files: { filename: string; contentType: string; content: Buffer }[] },
): Promise<{ person: Person; via: 'slack' | 'email' }[]> {
  return tellAboutJob(
    job,
    people,
    (person, where) => slackMessage(job, person, where, message),
    async (rest) => {
      await sendPlatformMail({ to: rest.map((p) => p.email), subject: message.subject, text: message.text, attachments: message.files, job: { id: job.id, number: job.number } });
    },
  );
}

export async function deliverRuleProposal(people: Person[], proposal: RuleProposal): Promise<void> {
  await tell(people, (_person, slackUserId) => slackRuleProposal(slackUserId, proposal), (rest) => emailRuleProposal(rest, proposal));
}
