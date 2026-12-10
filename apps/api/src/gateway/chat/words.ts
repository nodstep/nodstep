/**
 * What Nodstep says in a chat app: the same facts the email gateway words as
 * emails, in the shorter form a chat wants. Plain text only: each chat channel
 * escapes it for its own chat app.
 */
import type { ChatContent, ChatLine } from '@nodstep/channel-sdk';
import { actsAsYouLines, fieldName, nextActionLines, plainText } from '@nodstep/shared';
import type { Notice } from '../../engine/actors';
import type { ApprovalStepInput } from '../../engine/runners/approval';
import type { JobSummary } from '../../engine/summary';
import { NO_AI_MODEL } from '../../model';
import type { RequestOutcome } from '../../services/requests';
import { appUrl } from '../outbound';
import { ruleProposalWords, type RuleProposal } from '../proposal-mail';
import { summaryWords } from '../summary';

/** The answer to a request. */
export function outcomeLines(result: RequestOutcome, anyWorkflow: boolean): ChatLine[] {
  switch (result.outcome) {
    case 'failed':
      return [
        result.reason === NO_AI_MODEL
          ? 'No AI model is connected to Nodstep yet, so I cannot read requests and nothing was started. Please ask a system admin to connect one under Settings, then send your request again.'
          : 'A technical problem stopped me from reading your request, so nothing was started. Please send it again in a little while.',
      ];
    case 'job_started':
      return [
        'I read this as ' + (result.allocation.interpretation || 'a request for the ' + result.workflow.name + ' workflow') + ' and started the ' + result.workflow.name + ' workflow as JOB-' + result.job.number + '.',
        'If I read it wrongly, open the job, cancel it, and send your request again with a little more detail.',
        { text: 'Follow it here: ', link: appUrl('/jobs/' + result.job.id) },
      ];
    case 'question':
      return [result.question, '', 'Reply in this thread and I will carry on.'];
    case 'no_workflow': {
      const understood = 'I understood your request' + (result.allocation.interpretation ? ' as ' + result.allocation.interpretation : '');
      return [
        anyWorkflow
          ? understood + ', but there is no workflow for it yet, so nothing was started. A business manager can add one.'
          : understood + ', but none of the workflows you may start handles it, so nothing was started. If you should be able to, ask a system admin.',
      ];
    }
    case 'not_a_job':
      return ['I did not find anything to do in that, so nothing was started. Tell me what you need done, as you would in an email to the AI mailbox.'];
  }
}

/** Whether an approval can be decided with a button in a chat app: a plain yes or no, not kept to the web UI. */
export const decidableInChat = (input: ApprovalStepInput): boolean => input.mode === 'approve' && !input.uiOnly;

function approvalLines(input: ApprovalStepInput, link: string): ChatLine[] {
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
    { bold: input.title },
    '',
    ...input.show.map((item) => item.label + ': ' + plainText(item.value)),
    ...nextActionLines(input.next),
    ...actsAsYouLines(input.actsAsYou),
    ...(input.editable
      ? ['', input.mode === 'approve' ? 'You can change:' : 'Already known:', ...Object.entries(input.editable).map(([k, v]) => '  ' + (properties[k]?.title ?? fieldName(k)) + ': ' + plainText(v, '  '))]
      : []),
    '',
    how,
    { text: '', link },
  ];
}

/**
 * That a job waits for someone: an approval, or a question from the AI.
 * `inThread`: said in the thread of their own request.
 */
export function noticeContent(job: { number: number }, notice: Notice, link: string, inThread: boolean): ChatContent {
  const head = 'JOB-' + job.number + ' · ';
  if (notice.kind === 'question') {
    return {
      lines: [
        head + 'The AI needs a decision before it can continue (' + notice.step + '):',
        notice.question,
        '',
        'Reply in ' + (inThread ? 'the thread of your request' : 'this thread') + ' with your decision, or answer in Nodstep:',
        { text: '', link: appUrl('/') },
      ],
      asks: { itemId: notice.item, buttons: false },
    };
  }
  const { input, why } = notice;
  const first =
    why === 'reminder'
      ? head + 'This is still waiting for you.'
      : why
        ? head + why.passedFrom + ' did not respond in time, so this is now with you.'
        : head + (input.mode === 'approve' ? 'Approval needed' : 'Information needed');
  return { lines: [first, '', ...approvalLines(input, link)], asks: { itemId: notice.item, buttons: decidableInChat(input) } };
}

/** How a job ended. */
export function summaryContent(summary: JobSummary): ChatContent {
  const { headline, lines } = summaryWords(summary);
  return { lines: [{ bold: 'JOB-' + summary.job.number + ' · ' + headline }, lines.join('\n')] };
}

/** What a workflow step wrote to people, with files. */
export function messageContent(job: { number: number }, message: { subject: string; text: string; files: { filename: string; contentType: string; content: Uint8Array }[] }): ChatContent {
  return { lines: [{ bold: 'JOB-' + job.number + ' · ' + message.subject }, message.text], files: message.files };
}

/** That a rule is proposed. */
export function ruleProposalContent(proposal: RuleProposal): ChatContent {
  const { headline, lines } = ruleProposalWords(proposal);
  return { lines: [{ bold: headline }, lines.join('\n')] };
}
