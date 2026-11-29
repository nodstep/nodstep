/**
 * What Nodstep says in Slack about a request: the same facts the email
 * gateway words as emails, in the shorter form a chat wants.
 */
import { NO_AI_MODEL } from '../../model';
import type { RequestOutcome } from '../../services/requests';
import { appUrl } from '../outbound';
import { plain } from './api';

/** Slack shows at most 3000 characters in one block of text. */
const fit = (text: string): string => (text.length > 2900 ? text.slice(0, 2899) + '…' : text);

export const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text: fit(text) } });

/** The answer to a request. */
export function outcomeText(result: RequestOutcome, anyWorkflow: boolean): string {
  switch (result.outcome) {
    case 'failed':
      return result.reason === NO_AI_MODEL
        ? 'No AI model is connected to Nodstep yet, so I cannot read requests and nothing was started. Please ask a system admin to connect one under Settings, then send your request again.'
        : 'A technical problem stopped me from reading your request, so nothing was started. Please send it again in a little while.';
    case 'job_started':
      return [
        'I read this as ' + plain(result.allocation.interpretation || 'a request for the ' + result.workflow.name + ' workflow') + ' and started the ' + plain(result.workflow.name) + ' workflow as JOB-' + result.job.number + '.',
        'If I read it wrongly, open the job, cancel it, and send your request again with a little more detail.',
        'Follow it here: ' + appUrl('/jobs/' + result.job.id),
      ].join('\n');
    case 'question':
      return plain(result.question) + '\n\nReply in this thread and I will carry on.';
    case 'no_workflow': {
      const understood = 'I understood your request' + (result.allocation.interpretation ? ' as ' + plain(result.allocation.interpretation) : '');
      return anyWorkflow
        ? understood + ', but there is no workflow for it yet, so nothing was started. A business manager can add one.'
        : understood + ', but none of the workflows you may start handles it, so nothing was started. If you should be able to, ask a system admin.';
    }
    case 'not_a_job':
      return 'I did not find anything to do in that, so nothing was started. Tell me what you need done, as you would in an email to the AI mailbox.';
  }
}
