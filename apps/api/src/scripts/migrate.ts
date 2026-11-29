/**
 * Apply pending database migrations. Run with `pnpm db:migrate`. With several
 * companies hosted, every company's database is migrated; TENANT=<id> does one.
 */
import { closeDatabases } from '../db/client';
import { migrateAll, runMigrations } from '../db/migrate';
import { enterTenantFromEnv } from '../tenancy';

if (process.env.TENANT) {
  enterTenantFromEnv();
  await runMigrations();
} else {
  await migrateAll();
}
console.log('Migrations applied.');
await closeDatabases();
