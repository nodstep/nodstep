import { outsideAddresses } from '../../gateway/outbound';
import { emailGuide, emailParams, recipientsOf, sendJobEmail } from './email';
import type { BuiltinAction } from './types';

export const notifyInternal: BuiltinAction = {
  definition: {
    name: 'notify_internal',
    description:
      'Email people inside the company, for example the requester or the accounts address. Refuses any outside address. Can attach files: those that came with the request, files another system returned to an earlier step (such as a PDF), a spreadsheet made from a list, a Word document made from the data of the job (such as a quotation or a letter), a calendar invite (.ics) or a text file.',
    paramSchema: emailParams,
    class: 'read',
    repeatable: false,
  },
  guide: {
    title: 'Email people inside the company',
    summary: 'Sends an email from the AI address to users or company addresses: the requester, a manager, the accounts mailbox. The usual way a workflow tells people something.',
    ...emailGuide,
    notes: [
      'Refuses any address outside the company, whatever the settings say.',
      'Needs no approval, because it cannot reach customers or suppliers.',
      'Can attach files, such as a calendar invite for approved leave or a spreadsheet of a checked order.',
      'In a test run nothing is sent.',
    ],
  },
  // Never reaches people outside the company, whatever the settings say. Sending checks it again as the last guard.
  async check({ params }) {
    const outside = await outsideAddresses(recipientsOf(params));
    if (!outside.length) return null;
    return {
      reason: '"Email people inside the company" only emails people inside the company. Outside addresses: ' + outside.join(', ') + '. Use "Email people outside the company" for them.',
      detail: { outside },
    };
  },
  run: (params, identity) => sendJobEmail(params, identity, true),
};
