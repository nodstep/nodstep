import { eq } from 'drizzle-orm';
import { ActorSchema, readableDate, type Actor } from '@nodstep/shared';
import { db } from '../../db/client';
import { jobs } from '../../db/schema';
import { resolveActor, type Person } from '../../engine/actors';
import { StepError } from '../../engine/types';
import { deliverMessage } from '../../gateway/deliver';
import { OutsideEmailError } from '../../gateway/outbound';
import { emailSendingOn } from '../../mailer';
import type { ActionIdentity } from '../connector';
import { attachmentParamSchema, buildAttachments } from '../files';
import { withoutEmptyLines } from './email';
import type { BuiltinAction } from './types';

const actorParam = {
  type: 'object',
  properties: {
    role: { type: 'string' },
    user: { type: 'string' },
    requester: { const: true },
    direct_manager: { const: true },
    manager: { const: true, description: 'The old spelling of direct_manager. Write direct_manager.' },
    otherwise: { type: 'string' },
  },
  additionalProperties: false,
};

/**
 * Tell people inside the company, where each is told.
 * They are named as approvers are, never by a typed address, so only people
 * with an active account, who count as inside the company, can be reached.
 */
async function tellPeople(params: Record<string, unknown>, identity: ActionIdentity) {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, identity.jobId));
  if (!job) throw new StepError('The job could not be found.');
  const named = (Array.isArray(params.to) ? params.to : [params.to]).map((given) => {
    const parsed = ActorSchema.safeParse(given);
    if (!parsed.success) {
      throw new StepError('"to" names people as {"requester": true}, {"role": "<group>"}, {"user": "<their email>"} or {"direct_manager": true, "otherwise": "<group>"}. Not: ' + JSON.stringify(given) + '.');
    }
    return parsed.data as Actor;
  });
  const people = new Map<string, Person>();
  for (const actor of named) for (const person of (await resolveActor(actor, job)).people) people.set(person.id, person);
  if (people.size === 0) throw new StepError('Nobody to tell: the people this step names have no account that can sign in.');
  const files = await buildAttachments(params.attachments, identity.jobId);
  const told = await deliverMessage(job, [...people.values()], {
    // Read by people: dates in it read "7 Dec 2026", not "2026-12-07".
    subject: String(readableDate(String(params.subject))),
    text: withoutEmptyLines(String(readableDate(String(params.message)))),
    files,
  }).catch((err) => {
    if (err instanceof OutsideEmailError) throw new StepError(err.message);
    throw err;
  });
  const attached = files.map((f) => f.filename);
  const emailed = told.some((t) => t.via === 'email');
  return {
    told: told.map((t) => ({ email: t.person.email, via: t.via })),
    attached,
    ...(emailed && !emailSendingOn() ? { note: 'Email sending is turned off, so the people to be told by email were not.' } : {}),
  };
}

export const tellPeopleAction: BuiltinAction = {
  definition: {
    name: 'tell_people',
    description:
      'Tell people inside the company something, with files if any: the requester, a group, a named user or the requester\'s manager. Nodstep chooses how: the requester hears back the way they asked (by email, or in the company\'s chat app); everyone else in the chat app if they linked it there, otherwise by email. Attaches files like notify_internal.',
    paramSchema: {
      type: 'object',
      properties: {
        to: { anyOf: [actorParam, { type: 'array', items: actorParam, minItems: 1, maxItems: 20 }] },
        subject: { type: 'string', minLength: 1 },
        message: { type: 'string', minLength: 1 },
        attachments: { type: 'array', items: attachmentParamSchema, maxItems: 10 },
      },
      required: ['to', 'subject', 'message'],
      additionalProperties: false,
    },
    class: 'read',
    repeatable: false,
  },
  guide: {
    title: 'Tell people',
    summary:
      'Tells people inside the company something, with files if any, wherever each of them is told: the way the requester asked (by email, or in the company\'s chat app), and for everyone else in the chat app if they linked it there, otherwise by email. The workflow says who and what, never how.',
    params: [
      {
        name: 'to',
        required: true,
        about: 'Who, as approvers are named: {"requester": true}, {"role": "warehouse"}, {"user": "sam@example.com"} or {"direct_manager": true, "otherwise": "managers"}. Or a list of them.',
      },
      { name: 'subject', required: true, about: 'A short heading: the email subject, or the first line in the chat app. The job number is added in front.' },
      { name: 'message', required: true, about: 'What to say.' },
      { name: 'attachments', required: false, about: 'Files, as for "Email people inside the company": the request\'s files, files from other systems such as a label PDF, spreadsheets, Word documents, calendar invites, text.' },
    ],
    returns: [
      { name: 'told', about: 'Each person told, and how: "email", or the id of the chat app, such as "slack".' },
      { name: 'attached', about: 'The names of the files sent.' },
    ],
    notes: [
      'Reaches only people with an account here, inside the company, so it needs no approval.',
      'The requester hears back the way they asked: a request by email gets a reply in its email thread even if they linked a chat account, a request in the chat app a reply in its thread.',
      'If the chat app cannot take it, for example because it was set up without permission to upload files, that person is emailed instead.',
      'Files sent in the chat app or by email are copies there: removing old file contents under Settings does not remove them.',
      'Tells nobody twice when a job is retried. In a test run nobody is told.',
    ],
  },
  creatorHint:
    'To tell people inside the company something (the requester, a group, a colleague, the manager), with or without files, prefer "tell_people" over an email: it names them as approvers are, { "requester": true } or { "role": "<group>" }, and Nodstep reaches each one where they are told, in the company\'s chat app or by email. Its "attachments" are the same as an email\'s. Use the email actions when the people are named by address, or are outside the company.',
  run: tellPeople,
};
