import { StepError } from '../../engine/types';
import { keepFiles } from '../../services/job-files';
import { attachmentParamSchema, MADE_KINDS, madeFile } from '../files';
import type { BuiltinAction } from './types';

// What a made file is described by: an email's attachment, without the kinds that name a file that already exists.
const { reply: _reply, file: _file, type: _type, ...described } = attachmentParamSchema.properties;

export const makeFileAction: BuiltinAction = {
  definition: {
    name: 'make_file',
    description:
      'Make a file from the data of the job (a spreadsheet or CSV from a list, a Word document, a calendar invite or a text file) and keep it with the job, so a later step can give it to another system or attach it to a message.',
    paramSchema: {
      type: 'object',
      properties: { type: { enum: MADE_KINDS }, ...described },
      required: ['type'],
      additionalProperties: false,
    },
    class: 'read',
    repeatable: true,
  },
  guide: {
    title: 'Make a file',
    summary:
      'Makes a spreadsheet, a Word document, a calendar invite or a text file from the data of the job and keeps it with the job, so a later step can send it to another system, such as a quotation filed in the ERP or a report saved to a shared drive.',
    params: [
      { name: 'type', required: true, about: 'The kind of file: "spreadsheet", "document", "calendar" or "text".' },
      { name: 'filename', required: false, about: 'A name for the file, for example "quotation.docx". A spreadsheet named with .csv is made as a CSV file.' },
      { name: 'rows', required: false, about: 'For a spreadsheet: the list to put in it, for example {{nodes.x.output.items}}. Optionally "columns", the fields and their titles in order, and "sheet", the name of the sheet.' },
      { name: 'title', required: false, about: 'For a document or a calendar invite: its title.' },
      { name: 'content', required: false, about: 'For a document: its parts in order, written as for a document attached to "Email people inside the company": headings, text, fields and tables.' },
      { name: 'start', required: false, about: 'For a calendar invite: when it starts, such as "2026-12-03" or "2026-12-03 14:30". Optionally "end", "allDay", "description" and "location".' },
      { name: 'text', required: false, about: 'For a text file: what it says. For a document without "content": its text.' },
    ],
    returns: [
      {
        name: 'files',
        about:
          'The file kept, as a list of one: its id, name, type and size. Give it to a file parameter of another system\'s action, or attach it to a message, with "{{nodes.<step>.output.files.0.id}}".',
      },
    ],
    notes: [
      'To send a made file by email only, this step is not needed: describe the file in the email\'s "attachments".',
      "The file holds only what the step's parameters say, as plain text and numbers. It cannot hold a file that came with the request or from another system.",
      'It counts as the data of the job, as the body of an email does: it may go to any system or person the workflow may send that data to.',
      'It counts toward the size limits under Settings, and its contents are removed with the other files of the job.',
    ],
  },
  creatorHint:
    'To give another system a file made from the job\'s data (a spreadsheet, a Word document, a calendar invite, a text file), first make it with "make_file", whose params are the same as one made entry of an email\'s "attachments" ({"type": "document", "filename": …, …}), then pass "{{nodes.<that step>.output.files.0.id}}" to the file parameter. To email a made file, no "make_file" step is needed.',
  async run(params, identity, options) {
    const made = await madeFile(params);
    if (!made) throw new StepError('"Make a file" makes a ' + MADE_KINDS.slice(0, -1).join(', ') + ' or ' + MADE_KINDS.at(-1) + ' file.');
    const files = await keepFiles([made], {
      jobId: identity.jobId,
      nodeId: options.nodeId ?? '',
      source: 'made',
      origin: 'this job',
      connectorId: null,
      requester: { id: identity.userId, email: identity.email },
    });
    return { files };
  },
};
