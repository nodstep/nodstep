import { config } from '../../config';
import { OutsideEmailError, outsideAddresses } from '../../gateway/outbound';
import { filesKeptInside } from '../../services/job-files';
import { emailGuide, emailParams, recipientsOf, sendJobEmail } from './email';
import type { BuiltinAction } from './types';

export const sendEmail: BuiltinAction = {
  definition: {
    name: 'send_email',
    description:
      'Send an email to customers, suppliers or anyone else. Needs an approval first. People outside the company are emailed only if a system admin has allowed it in Settings; otherwise the step fails. Can attach files like notify_internal.',
    paramSchema: emailParams,
    class: 'write',
    repeatable: false,
  },
  guide: {
    title: 'Email people outside the company',
    summary: 'Sends an email from the AI address to anyone, including people outside the company, copying whoever the workflow says.',
    ...emailGuide,
    notes: [
      'It changes something outside Nodstep, so a person must approve before this step, on every path. A rule on the Rules page can let it run on its own in one workflow.',
      'Email to people outside the company is off until a system admin allows it under Settings, in Email. Until then the step stops with a note.',
      'The customer sees the AI address as the sender. If you would rather staff send from their own mailbox, email them the finished text with "Email people inside the company" instead.',
      'Can attach files the same way, such as the invoice that came with the request.',
      'In a test run nothing is sent.',
    ],
  },
  async check({ params, identity }) {
    const outside = await outsideAddresses(recipientsOf(params));
    if (!outside.length) return null;
    // People outside the company are emailed only when a system admin allows it. Sending checks it again as the last guard.
    if (config.OUTSIDE_EMAIL !== 'on') return { reason: new OutsideEmailError(outside).message, detail: { outside } };
    // A file another system returned leaves the company only when a system admin
    // has said that system's files may.
    let kept: string | null;
    try {
      kept = await filesKeptInside(identity.jobId, params.attachments);
    } catch (err) {
      // A file the email names that this job does not have.
      kept = err instanceof Error ? err.message : String(err);
    }
    return kept ? { reason: kept, detail: { files: 'kept_inside' } } : null;
  },
  run: (params, identity) => sendJobEmail(params, identity, false),
};
