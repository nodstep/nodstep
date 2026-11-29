import { spreadsheetToText } from '../attachments';
import { attachmentGuideParams, attachmentParams } from './attachment-params';
import type { BuiltinAction } from './types';

export const spreadsheetToTextAction: BuiltinAction = {
  definition: {
    name: 'spreadsheet_to_text',
    description: 'Convert an .xlsx or .csv attachment of this job to CSV text, one block per sheet.',
    paramSchema: attachmentParams,
    class: 'read',
    repeatable: true,
  },
  guide: {
    title: 'Read a spreadsheet',
    summary: 'Turns an attached .xlsx or .csv file into text, one block per sheet, so an AI step can work with its rows.',
    params: attachmentGuideParams('order.xlsx'),
    returns: [
      { name: 'filename', about: 'The file that was read.' },
      { name: 'sheets', about: "Each sheet's name and its rows as CSV text." },
    ],
    notes: ['Reads .xlsx and .csv. Older .xls files must be saved as .xlsx first.', 'Reads only, so it needs no approval and also runs in a test run.'],
  },
  run: (params, identity) => spreadsheetToText(identity.jobId, params),
};
