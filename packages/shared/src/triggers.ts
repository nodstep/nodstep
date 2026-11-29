/**
 * Triggers: ways to start a workflow other than an email to the AI mailbox.
 * A schedule starts it at set times. An event starts it when one of the
 * company's own systems reports something, for example a new order. A
 * mailbox trigger starts it for each new message in a shared mailbox.
 *
 * The job runs as the person who set the trigger up, with their permissions.
 * Whatever an event or an outside email carries is data for the workflow,
 * never an instruction.
 */
import { z } from 'zod';

const common = {
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().max(300).default(''),
  /** The request the workflow receives each time, in the owner's words. */
  text: z.string().trim().min(1).max(10_000),
};

export const CreateTriggerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('schedule'),
      ...common,
      /** Five fields: minute, hour, day of month, month, day of week. */
      cron: z.string().trim().min(9).max(100),
      /** For example Europe/London. Default: the instance's time zone. */
      timezone: z.string().trim().min(1).max(60).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      ...common,
      /** JSONLogic over { "event": <the payload> }. The job starts only when it is true. */
      filter: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('mailbox'),
      ...common,
      /** The shared mailbox to read. */
      mailboxId: z.string().uuid(),
      /** JSONLogic over { "email": { from, to, subject, text, attachments } }. The job starts only when it is true. */
      filter: z.unknown().optional(),
    })
    .strict(),
]);

export const UpdateTriggerSchema = z
  .object({
    name: common.name,
    subject: z.string().trim().max(300),
    text: common.text,
    status: z.enum(['active', 'paused']),
    cron: z.string().trim().min(9).max(100),
    timezone: z.string().trim().min(1).max(60),
    filter: z.unknown(),
  })
  .partial()
  .strict();

export interface TriggerDto {
  id: string;
  kind: 'schedule' | 'event' | 'mailbox';
  name: string;
  workflowId: string;
  /** The person the jobs run as. */
  owner: { name: string; email: string };
  status: 'active' | 'paused';
  subject: string;
  text: string;
  cron: string | null;
  timezone: string | null;
  nextRunAt: string | null;
  /** Events: where the sending system posts to. */
  eventUrl: string | null;
  filter: unknown;
  /**
   * Mailbox triggers: the shared mailbox that is read. `alsoStarts` names the
   * workflows of the other active triggers on it: each email starts a job in
   * every one of them as well.
   */
  mailbox: { id: string; name: string; address: string; alsoStarts: { workflowId: string; workflowName: string }[] } | null;
  lastFiredAt: string | null;
  lastError: string | null;
}

/** The parts of an email the trigger form can filter on. */
export type MailFilterField = 'subject' | 'from' | 'text';

/**
 * The condition the trigger form writes: the chosen part of the email contains
 * the words, whatever the capitals. `lower` is an operation the API adds.
 */
export function mailFilter(field: MailFilterField, words: string): unknown {
  return { in: [words.trim().toLowerCase(), { lower: { var: 'email.' + field } }] };
}

/** Reads back a condition written by `mailFilter`. Null for any other condition, such as one set through the API. */
export function readMailFilter(filter: unknown): { field: MailFilterField; words: string } | null {
  const args = (filter as { in?: unknown } | null)?.in;
  if (!Array.isArray(args) || args.length !== 2 || typeof args[0] !== 'string') return null;
  const path = (args[1] as { lower?: { var?: unknown } } | null)?.lower?.var;
  const field = (['subject', 'from', 'text'] as const).find((f) => path === 'email.' + f);
  return field ? { field, words: args[0] } : null;
}

/** The comparisons the trigger form offers for an event: equal, contains, a number above or below. */
export type EventFilterOp = 'is' | 'contains' | 'more' | 'less';

export interface EventFilter {
  /** Where the value is in the event, for example `status` or `order.status`. */
  field: string;
  op: EventFilterOp;
  value: string;
}

/**
 * The condition the trigger form writes for an event. Text is compared
 * whatever the capitals. An event without the field never matches.
 */
export function eventFilter({ field, op, value }: EventFilter): unknown {
  const path = { var: 'event.' + field.trim().replace(/^event\./, '') };
  const words = value.trim().toLowerCase();
  if (op === 'is') return { '==': [{ lower: path }, words] };
  if (op === 'contains') return { in: [words, { lower: path }] };
  // A missing field reads as null, which counts as 0 in a comparison: rule it out first.
  return { and: [{ '!=': [path, null] }, { [op === 'more' ? '>' : '<']: [path, Number(value)] }] };
}

/** Reads back a condition written by `eventFilter`. Null for any other condition, such as one set through the API. */
export function readEventFilter(filter: unknown): EventFilter | null {
  const fieldOf = (path: unknown): string | null => {
    const name = (path as { var?: unknown } | null)?.var;
    return typeof name === 'string' && name.startsWith('event.') ? name.slice('event.'.length) : null;
  };
  const lowered = (arg: unknown): string | null => fieldOf((arg as { lower?: unknown } | null)?.lower);
  const pair = (args: unknown): unknown[] | null => (Array.isArray(args) && args.length === 2 ? args : null);
  const rule = (filter ?? {}) as Record<string, unknown>;

  const is = pair(rule['==']);
  if (is && typeof is[1] === 'string' && lowered(is[0])) return { field: lowered(is[0])!, op: 'is', value: is[1] };
  const contains = pair(rule.in);
  if (contains && typeof contains[0] === 'string' && lowered(contains[1])) return { field: lowered(contains[1])!, op: 'contains', value: contains[0] };

  const both = pair(rule.and);
  const present = pair((both?.[0] as Record<string, unknown> | undefined)?.['!=']);
  const compare = (both?.[1] ?? {}) as Record<string, unknown>;
  const op = '>' in compare ? 'more' : '<' in compare ? 'less' : null;
  const numbers = op ? pair(compare[op === 'more' ? '>' : '<']) : null;
  const field = numbers ? fieldOf(numbers[0]) : null;
  if (op && numbers && field && typeof numbers[1] === 'number' && present && fieldOf(present[0]) === field && present[1] === null) {
    return { field, op, value: String(numbers[1]) };
  }
  return null;
}
