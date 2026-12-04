import { personFor } from '../../services/connector-oauth';
import { downloadFile } from '../../services/downloads';
import type { BuiltinAction } from './types';

export const downloadFileAction: BuiltinAction = {
  definition: {
    name: 'download_file',
    description:
      'Download a file from a link another system gave, such as a PDF or a storage link, and keep it with the job so a later step can attach it. Only from the hosts a system admin allowed for the connector named in "connector".',
    paramSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 1 },
        connector: { type: 'string', minLength: 1 },
        filename: { type: 'string' },
      },
      required: ['url', 'connector'],
      additionalProperties: false,
    },
    class: 'read',
    repeatable: true,
  },
  guide: {
    title: 'Download a file',
    summary: 'Downloads a file from a link another system gave, such as a label PDF or a signed storage link, and keeps it with the job, so a later step can email it.',
    params: [
      { name: 'url', required: true, about: 'The link, usually from an earlier step, for example {{nodes.labels.output.url}}.' },
      { name: 'connector', required: true, about: 'The name of the connector the link came from, for example "erp". Its settings on the Connectors page decide which hosts files may be downloaded from.' },
      { name: 'filename', required: false, about: 'A name for the file. Without it, the name the system gives, or the last part of the link.' },
    ],
    returns: [
      { name: 'files', about: 'The file kept, as a list of one: its id, name, type and size. Attach it to an email with {"type": "file", "file": "{{nodes.<step>.output.files.0.id}}"}.' },
      { name: 'from', about: 'The host the file came from.' },
    ],
    notes: [
      "Downloads only from the connector's own host and the hosts a system admin listed for it, over https unless plain http was allowed for that host.",
      "Never reaches addresses inside the company network unless that exact host was listed, and never the cloud's metadata address.",
      "The connector's credentials are sent only to its own server.",
      'The file is checked like any file from another system: documents, pictures and text only, within the size limits under Settings.',
      'Short-lived links (for example 30 minutes) work when the step that makes the link comes right before this one.',
    ],
  },
  // Which connector's rules a download follows is fixed when the workflow is approved, never filled in while it runs.
  async check({ written }) {
    const named = written.connector;
    if (typeof named === 'string' && !named.includes('{{')) return null;
    return {
      reason: '"Download a file" must name its connector as written, such as "erp", so the person approving the workflow sees where it may download from.',
    };
  },
  run: (params, identity, options) =>
    downloadFile(params as { url: unknown; connector: unknown; filename?: unknown }, {
      jobId: identity.jobId,
      nodeId: options.nodeId ?? '',
      requester: { id: identity.userId, email: identity.email, name: identity.name },
      keyOf: personFor(identity),
    }),
};
