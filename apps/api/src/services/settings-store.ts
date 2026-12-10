/**
 * Settings a system admin saves in the web UI, instead of the server's
 * environment. Each group ("section") is one row in the company's own
 * `settings` table, with any secret in it encrypted. Sections are loaded
 * into memory as overrides of `config`, so the rest of the program reads a
 * setting the same way wherever it came from.
 */
import { eq, inArray, like, or } from 'drizzle-orm';
import { setSettingOverrides, type Settings } from '../config';
import { db, type DbOrTx } from '../db/client';
import { settings } from '../db/schema';
import { decryptSecrets } from './secrets';
import { tenantKey } from '../tenancy';

// An older version also stored 'workflows' (whether a second admin approves each version). That row is no longer read.
// So the limits of writing workflows are stored as 'creator'.
// Which notifications people get is read where it is used, not through `config` (see notifications.ts).
// A chat channel's settings are kept as "channel.<id>" (Slack's were "slack" until the chat channels came), and read through channelSettings().
export type Section = 'general' | 'model' | 'email' | 'files' | 'creator' | 'updates' | 'notifications' | `channel.${string}`;
export const SECTIONS: Section[] = ['general', 'model', 'email', 'files', 'creator', 'updates', 'notifications'];

/**
 * A chat channel's saved settings: the fields it does not keep secret, and
 * those it does, encrypted together under "secret".
 */
export interface StoredChannelSettings {
  secret: string;
  [key: string]: string;
}

/** Each company's saved chat channel settings, secrets decrypted, by channel id. */
const channelSaved = new Map<string, Map<string, Record<string, string>>>();

/** The current company's saved settings for a chat channel, secrets decrypted, or null. */
export const channelSettings = (id: string): Record<string, string> | null => channelSaved.get(tenantKey())?.get(id) ?? null;

/** The chat channels the current company has saved settings for, installed or not. */
export const savedChannelIds = (): string[] => [...(channelSaved.get(tenantKey())?.keys() ?? [])];

/** How each section's stored value becomes settings. Registered by the module that owns the section. */
const builders = new Map<Section, (value: unknown) => Partial<Settings>>();
export function registerSection<T>(section: Section, toOverrides: (value: T) => Partial<Settings>): void {
  builders.set(section, toOverrides as (value: unknown) => Partial<Settings>);
}

export async function readSection<T>(section: Section): Promise<T | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, section));
  return row ? (row.value as T) : null;
}

export async function writeSection(tx: DbOrTx, section: Section, value: unknown): Promise<void> {
  await tx.insert(settings).values({ key: section, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

export async function deleteSection(tx: DbOrTx, section: Section): Promise<void> {
  await tx.delete(settings).where(eq(settings.key, section));
}

const loadedAt = new Map<string, number>();
const loading = new Map<string, Promise<void>>();

async function load(): Promise<void> {
  const rows = await db
    .select()
    .from(settings)
    .where(or(inArray(settings.key, SECTIONS), like(settings.key, 'channel.%')));
  const overrides: Partial<Settings> = {};
  const channels = new Map<string, Record<string, string>>();
  for (const row of rows) {
    try {
      if (row.key.startsWith('channel.')) {
        const { secret, ...plain } = row.value as StoredChannelSettings;
        channels.set(row.key.slice('channel.'.length), { ...plain, ...decryptSecrets<Record<string, string>>(secret) });
        continue;
      }
      Object.assign(overrides, builders.get(row.key as Section)?.(row.value));
    } catch (err) {
      // For example the encryption key was changed. That section falls back to the environment.
      console.error('The saved ' + row.key + ' settings could not be read, so they are not in use: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  setSettingOverrides(overrides);
  channelSaved.set(tenantKey(), channels);
}

/**
 * Load the current company's saved settings into memory. Called after a
 * save, and every so often by each process: the worker runs separately from
 * the web server and learns of a change this way.
 */
export function refreshSettings(): Promise<void> {
  const key = tenantKey();
  loadedAt.set(key, Date.now());
  const run = load().finally(() => {
    if (loading.get(key) === run) loading.delete(key);
  });
  loading.set(key, run);
  return run;
}

/**
 * Make sure the saved settings are in memory and younger than `maxAgeMs`
 * (so 0 always reloads, even within the same millisecond as the last load).
 * If another caller is loading them right now, wait for that to finish.
 */
export async function ensureSettings(maxAgeMs = 15_000): Promise<void> {
  if (Date.now() - (loadedAt.get(tenantKey()) ?? 0) >= maxAgeMs) await refreshSettings();
  else await loading.get(tenantKey());
}
