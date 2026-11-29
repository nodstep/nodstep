import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eachTenant, logPrefix } from '../tenancy';
import { db } from './client';

/** Find the `drizzle` migrations folder from source or from the built bundle. */
function migrationsFolder(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'drizzle');
    if (existsSync(join(candidate, 'meta', '_journal.json'))) return candidate;
    dir = resolve(dir, '..');
  }
  throw new Error('Migrations folder not found');
}

/** Bring the current company's database up to date. */
export async function runMigrations(): Promise<void> {
  await migrate(db, { migrationsFolder: migrationsFolder() });
}

/**
 * Bring every hosted company's database up to date, one after another.
 * A company whose database cannot be migrated stops the start-up: running
 * new code on an old schema is worse than not running.
 */
export async function migrateAll(after: () => Promise<void> = async () => {}): Promise<void> {
  await eachTenant(
    async () => {
      await runMigrations();
      await after();
    },
    {
      onError: (err, tenant) => {
        throw new Error(logPrefix(tenant) + 'Could not migrate the database: ' + (err instanceof Error ? err.message : String(err)));
      },
    },
  );
}
