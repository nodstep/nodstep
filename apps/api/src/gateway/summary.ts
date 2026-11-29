import type { JobSummary } from '../engine/summary';
import { appUrl, sendPlatformMail } from './outbound';

const HEADLINE = {
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed: 'Failed',
} as const;

/** How a job ended, in words: a headline and the lines under it. */
export function summaryWords(summary: JobSummary): { headline: string; lines: string[] } {
  const { job, status } = summary;
  const outcome =
    status === 'completed'
      ? 'Your request is complete.'
      : status === 'cancelled'
        ? 'Your request was cancelled. ' + (job.error ?? '')
        : 'Your request could not be finished. ' + (job.error ? job.error + ' ' : '') + 'Open the job to see what happened; you can retry the failed step there, or cancel the job.';

  return {
    headline: HEADLINE[status] + ': ' + summary.workflowName,
    lines: [
      outcome.trim(),
      summary.request ? 'Request: ' + summary.request : '',
      '',
      'What happened:',
      ...summary.steps.map((step, i) => i + 1 + '. ' + step.name + ': ' + step.result),
      '',
      'Full timeline: ' + appUrl('/jobs/' + job.id),
    ].filter((line, i) => line !== '' || i > 1),
  };
}

/** Email the requester how their job ended, with a link to the full timeline. */
export async function emailSummary(summary: JobSummary): Promise<void> {
  const { headline, lines } = summaryWords(summary);
  await sendPlatformMail({ to: [summary.requester.email], subject: headline, job: summary.job, text: lines.join('\n') });
}
