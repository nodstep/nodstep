/**
 * Which notifications people get, and where. A system admin decides for
 * everyone under Settings; each person may decide otherwise for themselves
 * on their account page, and their choice wins. The gateways ask here before
 * they tell anyone something on their own (see gateway/deliver.ts).
 */
import { eq, inArray } from 'drizzle-orm';
import {
  ADMIN_ONLY_NOTIFICATIONS,
  DEFAULT_NOTIFICATIONS,
  NOTIFICATION_EVENTS,
  NotificationSettingsSchema,
  PersonalNotificationsSchema,
  notificationChannels,
  type MyNotificationsDto,
  type NotificationChannel,
  type NotificationChoices,
  type NotificationEvent,
  type PersonalNotifications,
} from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import type { AuthContext } from '../auth/session';
import { db } from '../db/client';
import { users } from '../db/schema';
import { activeChannel } from '../channels/registry';
import { chatAccountOf } from './chat-accounts';
import { readSection, writeSection } from './settings-store';

/** What a system admin chose for everyone. Anything not saved, such as a notification added since, is on. */
export async function companyNotifications(): Promise<NotificationChoices> {
  const saved = (await readSection<Partial<NotificationChoices>>('notifications')) ?? {};
  return Object.fromEntries(NOTIFICATION_EVENTS.map((e) => [e, { ...DEFAULT_NOTIFICATIONS[e], ...saved[e] }])) as NotificationChoices;
}

export async function saveCompanyNotifications(actor: Actor, body: unknown): Promise<void> {
  const choices = NotificationSettingsSchema.parse(body);
  await db.transaction(async (tx) => {
    await writeSection(tx, 'notifications', choices);
    await audit(tx, { actor, action: 'settings.notifications_changed', detail: choices });
  });
}

/** Where each of these people is told of a notification. */
export async function channelsFor(userIds: string[], event: NotificationEvent): Promise<Map<string, Record<NotificationChannel, boolean>>> {
  if (userIds.length === 0) return new Map();
  const company = await companyNotifications();
  const rows = await db.select({ id: users.id, notifications: users.notifications }).from(users).where(inArray(users.id, userIds));
  const mine = new Map(rows.map((r) => [r.id, r.notifications]));
  return new Map(userIds.map((id) => [id, notificationChannels(company, mine.get(id), event)]));
}

/** Whether the company has connected a chat app, and whether this person has linked their account there. */
async function chatStatus(userId: string): Promise<{ connected: boolean; linked: boolean }> {
  const chat = activeChannel();
  return { connected: Boolean(chat), linked: chat ? Boolean(await chatAccountOf(userId, chat.id)) : false };
}

/** A person's notifications, for their account page. */
export async function myNotifications(auth: AuthContext): Promise<MyNotificationsDto> {
  const [row] = await db.select({ notifications: users.notifications }).from(users).where(eq(users.id, auth.user.id));
  const admin = auth.permissions.system.admin;
  return {
    events: NOTIFICATION_EVENTS.filter((e) => admin || !ADMIN_ONLY_NOTIFICATIONS.includes(e)),
    company: await companyNotifications(),
    mine: row?.notifications ?? {},
    // Named for Slack until the web UI is made general; it is whichever chat app the company connected.
    slack: await chatStatus(auth.user.id),
  };
}

/** Save where a person chose to be told. A channel left out follows the company's choice. */
export async function saveMyNotifications(auth: AuthContext, body: unknown): Promise<MyNotificationsDto> {
  const parsed = PersonalNotificationsSchema.parse(body);
  // Keep only what was chosen, so an empty choice reads as "as the company decides".
  const mine: PersonalNotifications = {};
  for (const event of NOTIFICATION_EVENTS) {
    const own = Object.fromEntries(Object.entries(parsed[event] ?? {}).filter(([, on]) => typeof on === 'boolean'));
    if (Object.keys(own).length) mine[event] = own;
  }
  await db.update(users).set({ notifications: mine }).where(eq(users.id, auth.user.id));
  await audit(db, { actor: auth.user, action: 'user.notifications_changed', object: 'user:' + auth.user.id, detail: mine });
  return myNotifications(auth);
}
