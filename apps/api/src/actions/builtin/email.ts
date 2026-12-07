/** What the actions that write to people share: an email's parameters and guide, and how one is sent. */
import { readableDate } from '@nodstep/shared';
import { StepError } from '../../engine/types';
import { AddressError, isBareAddress, OutsideEmailError, outsideAddresses, sendPlatformMail } from '../../gateway/outbound';
import { emailSendingOn } from '../../mailer';
import { filesKeptInside } from '../../services/job-files';
import type { ActionIdentity } from '../connector';
import { attachmentParamSchema, buildAttachments } from '../files';
import type { ActionGuide } from './types';

export const emailParams = {
  type: 'object',
  properties: {
    to: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }] },
    cc: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
    subject: { type: 'string', minLength: 1 },
    body: { type: 'string', minLength: 1 },
    attachments: { type: 'array', items: attachmentParamSchema, maxItems: 10 },
  },
  required: ['to', 'subject', 'body'],
  additionalProperties: false,
};

const list = (value: unknown): string[] =>
  (Array.isArray(value) ? value : value ? [value] : []).map((v) => String(v).trim().toLowerCase()).filter(Boolean);

/** Everyone an email step writes to, as the step gives them. */
export const recipientsOf = (params: Record<string, unknown>): string[] => [params.to, params.cc].flat().filter((a): a is string => typeof a === 'string');

async function assertInternal(addresses: string[]): Promise<void> {
  const outside = await outsideAddresses(addresses);
  if (outside.length) {
    throw new StepError(`notify_internal only emails people inside the company. Outside addresses: ${outside.join(', ')}.`);
  }
}

/**
 * An email's text without labelled lines left empty, such as "Comment: " when
 * the approver wrote none. A label followed by more lines, such as a list
 * under "Order lines:", stays.
 */
export function withoutEmptyLines(text: string): string {
  return text
    .replace(/^[^\n:]{1,40}:[ \t]*$(?=\n[ \t]*\n|\n?$(?![\s\S]))/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function sendJobEmail(params: Record<string, unknown>, identity: ActionIdentity, internalOnly: boolean) {
  const to = list(params.to);
  const cc = list(params.cc);
  const invalid = [...to, ...cc].filter((a) => !isBareAddress(a));
  if (invalid.length) throw new StepError(new AddressError(invalid).message);
  if (internalOnly) await assertInternal([...to, ...cc]);
  else if ((await outsideAddresses([...to, ...cc])).length) {
    // Checked by the gate already; checked again here as the last guard before the email leaves.
    const kept = await filesKeptInside(identity.jobId, params.attachments);
    if (kept) throw new StepError(kept);
  }
  const attachments = await buildAttachments(params.attachments, identity.jobId);
  const messageId = await sendPlatformMail({
    to,
    cc,
    // An email is read by people: dates in it read "7 Dec 2026", not "2026-12-07".
    subject: String(readableDate(String(params.subject))),
    text: withoutEmptyLines(String(readableDate(String(params.body)))),
    attachments,
    job: { id: identity.jobId, number: identity.jobNumber },
  }).catch((err) => {
    if (err instanceof OutsideEmailError) throw new StepError(err.message);
    throw err;
  });
  const attached = attachments.map((a) => a.filename);
  // With sending turned off the job carries on, but its record must not claim the email went out.
  if (!emailSendingOn()) {
    return { sent: false, note: 'Email sending is turned off, so this email was not sent.', to, cc, attached };
  }
  return { sent: true, messageId, to, cc, attached };
}

export const emailGuide: Pick<ActionGuide, 'params' | 'returns'> = {
  params: [
    { name: 'to', required: true, about: 'One address, or a list of addresses.' },
    { name: 'cc', required: false, about: 'Addresses to copy in, for example {{requester.email}}.' },
    { name: 'subject', required: true, about: 'The subject. The job number is added in front, so replies come back to the job.' },
    { name: 'body', required: true, about: 'The text of the email.' },
    {
      name: 'attachments',
      required: false,
      about:
        [
          'Files to attach: up to 10 files, 15 MB together. Each is one of these:',
          '• The files that came with the request: {"type": "received"}. Add "filename" to attach only that one. For the files that came with the requester\'s reply instead, add "reply", the id of the wait step that received it: {"type": "received", "reply": "wait_for_receipt"}.',
          '• A file another system returned to an earlier step, such as a PDF: {"type": "file", "file": "{{nodes.labels.output.files.0.id}}"}, or "{{nodes.labels.output.files}}" for all the files that step got. Optionally "filename", a new name. Files from a system go to people outside the company only if a system admin allowed it for that system on the Connectors page.',
          '• A spreadsheet made from a list: {"type": "spreadsheet", "filename": "order.xlsx", "rows": {{nodes.x.output.items}}}. Optionally "columns", the fields and their titles in order (without it, the columns are in alphabetical order), and "sheet", the name of the sheet. A file name ending in .csv makes a CSV file instead.',
          '• A Word document: {"type": "document", "filename": "quotation.docx", "title": "Quotation", "content": […]}. "content" is its parts in order, each one of: {"heading": "…"}, {"text": "…"} (an empty line starts a new paragraph), {"fields": [{"label": "Customer", "value": "…"}]} for a list of labelled values, or {"rows": {{nodes.x.output.items}}, "columns": […]} for a table, with "columns" as in a spreadsheet. For a short letter, "text" in place of "content" is enough. Everything is put in as plain text. Only .docx is made, not PDF.',
          '• A calendar invite (.ics): {"type": "calendar", "title": …, "start": "2026-12-03", "end": …}. Dates make an all-day event; times such as "2026-12-03 14:30" are in the company\'s time zone.',
          '• A text file: {"type": "text", "filename": "notes.txt", "text": …}.',
        ].join('\n'),
    },
  ],
  returns: [
    { name: 'sent', about: 'True once it is sent.' },
    { name: 'to', about: 'Who it went to.' },
    { name: 'attached', about: 'The names of the files attached.' },
  ],
};
