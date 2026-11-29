import { buildApp } from './app';
import { baseConfig } from './config';
import { closeDatabases, db } from './db/client';
import { checkModelKey } from './model';
import { migrateAll } from './db/migrate';
import { refreshSettings } from './services/settings';
import { announceSetupCode } from './services/setup-code';
import { startUpdateChecks } from './services/updates';
import { ensureDefaultRoles } from './services/users';
import { allTenants, eachTenant, isMultiTenant } from './tenancy';

await migrateAll(() => ensureDefaultRoles(db));
// A company that has not been set up yet gets its setup code written to the log.
await eachTenant(async () => {
  await refreshSettings();
  await announceSetupCode();
});
if (isMultiTenant()) {
  console.log('Hosting ' + allTenants().length + ' companies: ' + allTenants().map((t) => t.id + ' (' + t.hosts.join(', ') + ')').join('; '));
}

const app = await buildApp();
await app.listen({ port: baseConfig.PORT, host: baseConfig.HOST });
// In the background: a refused AI key turns the AI off on the screens rather than failing later in a job.
void eachTenant(checkModelKey, { parallel: true, onError: () => undefined });
// Once a day: has a newer version of Nodstep been released?
startUpdateChecks();

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await app.close();
    await closeDatabases();
    process.exit(0);
  });
}
