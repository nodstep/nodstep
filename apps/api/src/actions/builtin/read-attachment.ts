import { readAttachment } from '../attachments';
import { attachmentGuideParams, attachmentParams } from './attachment-params';
import type { BuiltinAction } from './types';

export const readAttachmentAction: BuiltinAction = {
  definition: {
    name: 'read_attachment',
    description: 'Read the text of a text attachment (plain text, CSV, JSON, HTML) or a Word document (.docx) of this job.',
    paramSchema: attachmentParams,
    class: 'read',
    repeatable: true,
  },
  guide: {
    title: 'Read a Word document or text file',
    summary: 'Reads the text of a file attached to the email that started the job: a Word document (.docx), plain text, CSV, JSON or HTML.',
    params: attachmentGuideParams('order.docx'),
    returns: [
      { name: 'filename', about: 'The file that was read.' },
      { name: 'text', about: 'Its text. Very long files are cut off, with a note saying so.' },
    ],
    notes: [
      'A Word document comes through as plain text: headings, lists and tables are kept as text, formatting and pictures are not. Old .doc files cannot be read; ask for .docx or PDF.',
      'For spreadsheets use "Read a spreadsheet". PDFs and photos are not read by an action: an AI step reads them itself when it is set to include attachments.',
      'Reads only, so it needs no approval and also runs in a test run.',
    ],
  },
  run: (params, identity) => readAttachment(identity.jobId, params),
};
