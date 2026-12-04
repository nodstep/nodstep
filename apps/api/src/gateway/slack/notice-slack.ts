/**
 * What Nodstep starts saying in Slack itself: that a job waits for someone
 * (an approval, a question from the AI), how a job ended, and that a
 * proposal waits. The same facts the email gateway words as emails.
 *
 * Each goes to one person, in their direct conversation with the bot (for
 * the requester of a job asked for in Slack, in the request's thread). An
 * approval that can be decided with a plain yes or no has buttons; anything
 * that needs values typed or changed is decided in Nodstep itself.
 */
import { actsAsYouLines, fieldName, nextActionLines, plainText } from '@nodstep/shared';
import { db } from '../../db/client';
import { messages } from '../../db/schema';
import type { Notice, Person } from '../../engine/actors';
import type { ApprovalStepInput } from '../../engine/runners/approval';
import type { JobSummary } from '../../engine/summary';
import type { JobRow } from '../../engine/types';
import { appUrl, itemLink } from '../outbound';
import { ruleProposalWords, type RuleProposal } from '../proposal-mail';
import { summaryWords } from '../summary';
import { plain, post, shareFiles, uploadFiles, type SlackFile } from './api';
import { section } from './request-slack';

/** The buttons under an approval. Their value is the approval's id. */
export const APPROVE = 'approval_approve';
export const REJECT = 'approval_reject';

/** A Slack message's id among the stored messages. */
export const slackMessageId = (channel: string, ts: string): string => 'slack.' + channel + '.' + ts;
/** Where a stored Slack message is in Slack. */
export function slackPlace(messageId: string | null): { channel: string; ts: string } | null {
  const [, channel, ts] = messageId?.match(/^slack\.([^.]+)\.(.+)$/) ?? [];
  return channel && ts ? { channel, ts } : null;
}

/** Whether an approval can be decided by a button: a plain yes or no, not kept to the web UI. */
export const decidableBySlack = (input: ApprovalStepInput): boolean => input.mode === 'approve' && !input.uiOnly;

function approvalLines(input: ApprovalStepInput, link: string): string[] {
  const properties = (input.inputSchema?.properties ?? {}) as Record<string, { title?: string }>;
  const changeable = input.mode === 'approve' && input.editable && Object.keys(input.editable).length > 0;
  const how = input.uiOnly
    ? 'This decision can only be made in Nodstep. Open it here:'
    : input.mode !== 'approve'
      ? 'Answer it in Nodstep:'
      : changeable
        ? 'Press Approve or Reject. To approve with changes, or to give a reason, open it in Nodstep:'
        : 'Press Approve or Reject. To give a reason, open it in Nodstep:';
  return [
    '*' + plain(input.title) + '*',
    '',
    ...input.show.map((item) => plain(item.label + ': ' + plainText(item.value))),
    ...nextActionLines(input.next).map(plain),
    ...actsAsYouLines(input.actsAsYou).map(plain),
    ...(input.editable
      ? ['', input.mode === 'approve' ? 'You can change:' : 'Already known:', ...Object.entries(input.editable).map(([k, v]) => plain('  ' + (properties[k]?.title ?? fieldName(k)) + ': ' + plainText(v, '  ')))]
      : []),
    '',
    how,
    link,
  ];
}

/**
 * Tell one person that a job waits for them. The message is kept with the
 * item it asks about, so an answer in its thread is matched to it.
 *
 * For the requester of a job asked for in Slack, `where` is the request's
 * thread: the notice goes there only, so the whole job stays in one thread.
 * A reply typed in that thread reaches the job (see the Slack
 * inbound gateway). Everyone else gets it in their own conversation with the bot.
 */
export async function slackNotice(job: JobRow, person: Person, where: SlackWhere, notice: Notice): Promise<void> {
  const head = 'JOB-' + job.number + ' · ';
  let lines: string[];
  let buttons: unknown[] = [];
  if (notice.kind === 'question') {
    lines = [head + 'The AI needs a decision before it can continue (' + plain(notice.step) + '):', plain(notice.question), '', 'Reply in ' + (where.threadTs ? 'the thread of your request' : 'this thread') + ' with your decision, or answer in Nodstep:', appUrl('/')];
  } else {
    const { input, why } = notice;
    const first =
      why === 'reminder'
        ? head + 'This is still waiting for you.'
        : why
          ? head + plain(why.passedFrom) + ' did not respond in time, so this is now with you.'
          : head + (input.mode === 'approve' ? 'Approval needed' : 'Information needed');
    lines = [first, '', ...approvalLines(input, await itemLink(notice.item))];
    if (decidableBySlack(input)) {
      buttons = [
        {
          type: 'actions',
          elements: [
            { type: 'button', style: 'primary', action_id: APPROVE, value: notice.item, text: { type: 'plain_text', text: 'Approve' } },
            { type: 'button', style: 'danger', action_id: REJECT, value: notice.item, text: { type: 'plain_text', text: 'Reject' } },
          ],
        },
      ];
    }
  }
  const text = lines.join('\n');
  const sent = await post(where.channel, text, { blocks: [section(text), ...buttons], ...(where.threadTs ? { threadTs: where.threadTs } : {}) });
  await db.insert(messages).values({
    direction: 'outbound',
    channel: 'slack',
    messageId: slackMessageId(sent.channel, sent.ts),
    from: 'Nodstep',
    to: [person.email],
    authorText: text,
    jobId: job.id,
    itemId: notice.item,
  });
}

/** Where in Slack to say something: a person (their conversation with the bot), or a conversation and the thread in it. */
export interface SlackWhere {
  channel: string;
  threadTs?: string;
}

/** Tell the requester how their job ended, where the delivery rule says. */
export async function slackSummary(summary: JobSummary, where: SlackWhere): Promise<void> {
  const { headline, lines } = summaryWords(summary);
  const text = '*JOB-' + summary.job.number + ' · ' + plain(headline) + '*\n' + plain(lines.join('\n'));
  await post(where.channel, text, where.threadTs ? { threadTs: where.threadTs } : {});
}

/**
 * Say something a workflow step wrote to one person, with files. The files
 * are handed to Slack first: should Slack refuse them, nothing has been
 * posted, and the person is emailed instead. The message is kept with the
 * job, so a reply in its thread comes back to it.
 */
export async function slackMessage(
  job: { id: string; number: number },
  person: Person,
  where: SlackWhere,
  message: { subject: string; text: string; files: SlackFile[] },
): Promise<void> {
  const uploaded = await uploadFiles(message.files);
  const text = '*JOB-' + job.number + ' · ' + plain(message.subject) + '*\n' + plain(message.text);
  const sent = await post(where.channel, text, where.threadTs ? { threadTs: where.threadTs } : {});
  await shareFiles(sent.channel, uploaded, where.threadTs);
  await db.insert(messages).values({
    direction: 'outbound',
    channel: 'slack',
    messageId: slackMessageId(sent.channel, sent.ts),
    from: 'Nodstep',
    to: [person.email],
    authorText: message.text,
    jobId: job.id,
  });
}

export async function slackRuleProposal(slackUserId: string, proposal: RuleProposal): Promise<void> {
  const { headline, lines } = ruleProposalWords(proposal);
  await post(slackUserId, '*' + plain(headline) + '*\n' + plain(lines.join('\n')));
}
