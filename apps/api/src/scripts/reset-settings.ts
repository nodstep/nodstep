/**
 * Forget settings saved in the web UI, so the server's environment applies
 * again. For getting back in when a saved setting is wrong and the Settings
 * page cannot be reached, for example a model key that no longer works.
 *
 * Run with `pnpm settings:reset <group> [...]`, or in Docker with
 * `docker compose exec app node dist/scripts/reset-settings.js <group>`.
 * Groups: general, model, email, files, creator, updates, notifications, and channel.<id> for a chat
 * channel such as channel.slack (or just slack). With several companies hosted, say
 * which one with TENANT=<id>.
 */
import { audit } from '../audit';
import { closeDatabases, db } from '../db/client';
import { deleteSection, SECTIONS, type Section } from '../services/settings-store';
import { enterTenantFromEnv } from '../tenancy';

/** Older names of groups, still accepted. */
const ALIASES: Record<string, Section> = { slack: 'channel.slack' };
const groups = process.argv.slice(2).map((g) => ALIASES[g] ?? g);
const known = (group: string): boolean => SECTIONS.includes(group as Section) || /^channel\.[a-z][a-z0-9-]{0,39}$/.test(group);
if (groups.length === 0 || groups.some((g) => !known(g))) {
  console.error('Usage: settings:reset <group> [...]. Groups: ' + SECTIONS.join(', ') + ', and channel.<id> for a chat channel, such as channel.slack.');
  process.exit(1);
}
enterTenantFromEnv();
for (const group of groups as Section[]) {
  await db.transaction(async (tx) => {
    await deleteSection(tx, group);
    await audit(tx, { actor: null, action: 'settings.' + group.replace(/^channel\./, '') + '_cleared', detail: { by: 'reset script' } });
  });
  console.log('The saved ' + group + ' settings are forgotten. The server\'s own values apply again within a minute.');
}
await closeDatabases();
