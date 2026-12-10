import { z } from 'zod';

/**
 * What Nodstep tells people of on its own, and where. A system admin decides
 * for everyone, under Settings; each person may decide otherwise for
 * themselves, on their account page. What a workflow step itself says to
 * people, and the answers to a request that started nothing, are not
 * notifications: they are always sent.
 */
export const NOTIFICATION_EVENTS = ['job_started', 'job_finished', 'waiting', 'reminder', 'rule_proposal'] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** "chat" is the company's chat app, such as Slack, for those who have linked their account there. */
export const NOTIFICATION_CHANNELS = ['email', 'chat'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** What each notification is, in words for the settings pages. */
export const NOTIFICATION_TEXT: Record<NotificationEvent, { label: string; about: string }> = {
  job_started: {
    label: 'Your request was started',
    about: 'The reply to a request sent by email or in the company\'s chat app, saying which workflow it started and its job number.',
  },
  job_finished: {
    label: 'Your job ended',
    about: 'How a job you asked for ended (completed, cancelled or failed) and what each step did.',
  },
  waiting: {
    label: 'A job waits for you',
    about: 'An approval, a request for information, or a question from the AI. Turned off, it waits in the Inbox in Nodstep, unseen until someone looks.',
  },
  reminder: {
    label: 'Reminders',
    about: 'A job has been waiting for you for a while.',
  },
  rule_proposal: {
    label: 'A rule is proposed',
    about: 'The AI proposes a rule from a decision someone made. Only system admins are told.',
  },
};

/** The notifications only system admins receive. */
export const ADMIN_ONLY_NOTIFICATIONS: readonly NotificationEvent[] = ['rule_proposal'];

const Channels = z.object({ email: z.boolean(), chat: z.boolean() }).strict();

/** Where everyone is told of each notification, as a system admin sets it. */
export const NotificationSettingsSchema = z.object(Object.fromEntries(NOTIFICATION_EVENTS.map((e) => [e, Channels])) as Record<NotificationEvent, typeof Channels>).strict();
export type NotificationChoices = z.infer<typeof NotificationSettingsSchema>;

/** Until a system admin decides otherwise, everyone is told of everything, as before these settings. */
export const DEFAULT_NOTIFICATIONS: NotificationChoices = Object.fromEntries(
  NOTIFICATION_EVENTS.map((e) => [e, { email: true, chat: true }]),
) as NotificationChoices;

/**
 * Where one person chose to be told, where it differs from the company's
 * choice. A channel left out follows the company's choice, now and after a
 * system admin changes it.
 */
const PersonalChannels = z.object({ email: z.boolean().optional(), chat: z.boolean().optional() }).strict();
export const PersonalNotificationsSchema = z
  .object(Object.fromEntries(NOTIFICATION_EVENTS.map((e) => [e, PersonalChannels.optional()])) as Record<NotificationEvent, z.ZodOptional<typeof PersonalChannels>>)
  .strict();
export type PersonalNotifications = z.infer<typeof PersonalNotificationsSchema>;

/** Where one person is told of a notification: their own choice where they made one, otherwise the company's. */
export function notificationChannels(company: NotificationChoices, mine: PersonalNotifications | null | undefined, event: NotificationEvent): Record<NotificationChannel, boolean> {
  const own = mine?.[event];
  return { email: own?.email ?? company[event].email, chat: own?.chat ?? company[event].chat };
}

/** A person's notification settings, for their account page. */
export interface MyNotificationsDto {
  /** The notifications that concern them, in order. */
  events: NotificationEvent[];
  /** What a system admin chose for everyone. */
  company: NotificationChoices;
  /** What they chose for themselves, where it differs. */
  mine: PersonalNotifications;
  /** The chat app the company has connected, by name, and whether they have linked their account there. Null for none. */
  chat: { name: string; linked: boolean } | null;
}
