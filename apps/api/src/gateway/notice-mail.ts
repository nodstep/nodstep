/**
 * The emails that tell people a job is waiting for them: an approval, a
 * request for information, or a question from the AI. A reply to one of
 * these is how a person decides or answers by email.
 */
import { actsAsYouLines, fieldName, nextActionLines, plainText } from '@nodstep/shared';
import type { Notice, Person } from '../engine/actors';
import type { ApprovalStepInput } from '../engine/runners/approval';
import type { JobRow } from '../engine/types';
import { appUrl, itemLink, sendPlatformMail } from './outbound';

/** The body of an approval email: what is to be decided, how to reply, and the link. */
function describe(input: ApprovalStepInput, link: string): string[] {
  // Name what is asked for, so a reply can give exactly that.
  const properties = (input.inputSchema?.properties ?? {}) as Record<string, { title?: string }>;
  // For information, the answers already known are shown, and only the rest asked for.
  const known = input.mode === 'provide_input' ? (input.editable ?? {}) : {};
  const wanted = Object.entries(properties)
    .filter(([key]) => !(key in known))
    .map(([key, p]) => p.title ?? fieldName(key));
  const how = input.uiOnly
    ? 'This decision can only be made in Nodstep. Open it here:'
    : input.mode === 'approve'
      ? input.editable && Object.keys(input.editable).length
        ? 'To decide, reply to this email with "Approve" or "Reject". To approve with changes, give the new values for the fields under "You can change". Or open it here:'
        : 'To decide, reply to this email with "Approve" or "Reject". Or open it here:'
      : wanted.length
        ? 'To answer, reply to this email with: ' + wanted.join(', ') + '. Or open it here:'
        : 'To answer, reply to this email with the information. Or open it here:';
  return [
    input.title,
    '',
    ...input.show.map((item) => item.label + ': ' + plainText(item.value)),
    ...nextActionLines(input.next),
    ...actsAsYouLines(input.actsAsYou),
    ...(input.editable
      ? ['', input.mode === 'approve' ? 'You can change:' : 'Already known:', ...Object.entries(input.editable).map(([k, v]) => '  ' + (properties[k]?.title ?? fieldName(k)) + ': ' + plainText(v, '  '))]
      : []),
    '',
    how,
    link,
  ];
}

/** The email that tells a requester their request started a job: the workflow, how the AI read it, and the job number. */
export function startedEmail(job: { id: string; number: number }, workflowName: string, interpretation: string): { subject: string; lines: string[] } {
  return {
    subject: 'Started: ' + workflowName,
    lines: [
      'The AI read this as ' + (interpretation || 'a request for the ' + workflowName + ' workflow') + ' and started the ' + workflowName + ' workflow.',
      '',
      'Your job number is JOB-' + job.number + '. If the AI read it wrongly, open the job, cancel it, and send your request again with a little more detail.',
      'Follow it here: ' + appUrl('/jobs/' + job.id),
    ],
  };
}

/** The subject and body of a notice, as an email. */
async function worded(notice: Notice): Promise<{ subject: string; lines: string[] }> {
  if (notice.kind === 'question') {
    return {
      subject: 'Decision needed: ' + notice.step,
      lines: ['The AI needs a decision before it can continue:', notice.question, '', 'Reply to this email with your decision, or answer in your inbox:', appUrl('/')],
    };
  }
  const { input, why } = notice;
  const body = describe(input, await itemLink(notice.item));
  if (why === 'reminder') return { subject: 'Reminder: ' + input.title, lines: ['This is still waiting for you.', '', ...body] };
  if (why) return { subject: 'Passed to you: ' + input.title, lines: [why.passedFrom + ' did not respond in time, so this is now with you.', '', ...body] };
  return { subject: (input.mode === 'approve' ? 'Approval needed: ' : 'Information needed: ') + input.title, lines: body };
}

/**
 * Email a notice to the people it is for. The email is threaded with the
 * job, and carries the item it asks about, so a reply comes back to it.
 */
export async function emailNotice(job: JobRow, people: Person[], notice: Notice): Promise<void> {
  const { subject, lines } = await worded(notice);
  await sendPlatformMail({ to: people.map((p) => p.email), subject, text: lines.join('\n'), job, item: notice.item });
}
