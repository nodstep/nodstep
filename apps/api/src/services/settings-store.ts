/**
 * Settings a system admin saves in the web UI, instead of the server's
 * environment. Each group ("section") is one row in the company's own
 * `settings` table, with any secret in it encrypted. Sections are loaded
 * into memory as overrides of `config`, so the rest of the program reads a
 * setting the same way wherever it came from.
 */
import { eq, inArray } from 'drizzle-orm';
import { setSettingOverrides, type Settings } from '../config';
import { db, type DbOrTx } from '../db/client';
import { settings } from '../db/schema';
import { tenantKey } from '../tenancy';

// An older version also stored 'workflows' (whether a second admin approves each version). That row is no longer read.
// So the limits of writing workflows are stored as 'creator'.
// Which notifications people get is read where it is used, not through `config` (see notifications.ts).
// A chat channel's settings are kept as "channel.<id>" (Slack's were "slack" until the chat channels came).
export type Section = 'general' | 'model' | 'email' | 'files' | 'creator' | 'channel.slack' | 'updates' | 'notifications';
export const SECTIONS: Section[] = ['general', 'model', 'email', 'files', 'creator', 'channel.slack', 'updates', 'notifications'];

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
  const rows = await db.select().from(settings).where(inArray(settings.key, SECTIONS));
  const overrides: Partial<Settings> = {};
  for (const row of rows) {
    try {
      Object.assign(overrides, builders.get(row.key as Section)?.(row.value));
    } catch (err) {
      // For example the encryption key was changed. That section falls back to the environment.
      console.error('The saved ' + row.key + ' settings could not be read, so they are not in use: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  setSettingOverrides(overrides);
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
