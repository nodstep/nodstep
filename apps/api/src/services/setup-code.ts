/**
 * The setup code: what proves that the person on the first-run setup page is
 * the person who installed the program. Without it, whoever reached a new
 * installation first could make themselves its system admin.
 *
 * The code is made at first start, written to the server log and kept in the
 * data directory until setup is done. It is useless afterwards: setup works
 * once.
 */
import { randomInt, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { config, privateFile, removePrivateFile } from '../config';
import { db, type DbOrTx } from '../db/client';
import { settings, users } from '../db/schema';
import { logPrefix, tenantKey } from '../tenancy';

/**
 * The installer is open until the admin presses Finish at the end of it. Until
 * then, closing the browser loses nothing: whoever holds the setup code can
 * come back and carry on.
 */
export async function needsSetup(dbOrTx: DbOrTx = db): Promise<boolean> {
  const [row] = await dbOrTx.select({ key: settings.key }).from(settings).where(eq(settings.key, 'setup'));
  return !row;
}

/** The system admins, oldest first. During setup, the admin who started it. */
export async function systemAdmins(dbOrTx: DbOrTx = db): Promise<{ id: string; email: string; createdAt: Date }[]> {
  return dbOrTx
    .select({ id: users.id, email: users.email, createdAt: users.createdAt })
    .from(users)
    .where(eq(users.isAdmin, true))
    .orderBy(users.createdAt);
}

/** Close the installer for good. */
export async function finishSetup(dbOrTx: DbOrTx): Promise<void> {
  await dbOrTx
    .insert(settings)
    .values({ key: 'setup', value: { finishedAt: new Date().toISOString() } })
    .onConflictDoNothing();
}

/** Whether the setup page asks for a code. */
export const setupCodeRequired = (): boolean => config.SETUP_CODE !== 'off';

// Letters and digits that are hard to mistake for one another.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const generate = () =>
  Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')).join('-');

const fileName = () => 'setup-code' + (tenantKey() ? '-' + tenantKey() : '');
/** Used only when the data directory cannot be written to: the code then lasts until the process stops. */
const inMemory = new Map<string, string>();

/** The current company's setup code, made the first time it is asked for. */
export function setupCode(): string {
  if (config.SETUP_CODE && config.SETUP_CODE !== 'off') return config.SETUP_CODE;
  const kept = privateFile(fileName(), generate);
  if (kept) return kept;
  let code = inMemory.get(tenantKey());
  if (!code) inMemory.set(tenantKey(), (code = generate()));
  return code;
}

/** Spaces, hyphens and letter case do not matter when the code is typed. */
const normal = (code: string) => code.replace(/[\s-]/g, '').toUpperCase();

export function setupCodeMatches(given: string | undefined): boolean {
  if (!setupCodeRequired()) return true;
  const a = Buffer.from(normal(given ?? ''));
  const b = Buffer.from(normal(setupCode()));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Setup is done: the code is of no further use. */
export function forgetSetupCode(): void {
  removePrivateFile(fileName());
  inMemory.delete(tenantKey());
}

/** At start-up: if this company's installation is not finished, write its code to the log. */
export async function announceSetupCode(): Promise<void> {
  if (!(await needsSetup())) return forgetSetupCode();
  if (!setupCodeRequired()) {
    console.log(logPrefix() + 'This installation has not been set up yet. Open ' + config.APP_URL + ' to create the first system admin.');
    return;
  }
  console.log(
    [
      '',
      '==============================================================',
      logPrefix() + 'Nodstep has not been set up yet.',
      'Open ' + config.APP_URL + ' and enter this setup code:',
      '',
      '    ' + setupCode(),
      '',
      'It proves you are the person who installed Nodstep.',
      '==============================================================',
      '',
    ].join('\n'),
  );
}
