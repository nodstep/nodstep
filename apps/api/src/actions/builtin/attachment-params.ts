/** What the actions that read a file of the request share: which file, and how the guide describes it. */
export const attachmentParams = {
  type: 'object',
  properties: {
    filename: { type: 'string' },
    index: { type: 'integer', minimum: 0 },
    /** A stored message of this job. Default: the email that started it. */
    message: { type: 'string' },
  },
  additionalProperties: false,
};

export const attachmentGuideParams = (example: string) => [
  { name: 'filename', required: false, about: 'The file to read, for example "' + example + '". Usually taken from an AI step that chose the file.' },
  { name: 'index', required: false, about: 'Or its position among the attachments, counting from 0: 0 is the first, 1 the second. Without either, the first attachment is read.' },
];
