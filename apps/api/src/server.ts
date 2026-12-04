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
await eachTenant(refreshSettings);
if (isMultiTenant()) {
  console.log('Hosting ' + allTenants().length + ' companies: ' + allTenants().map((t) => t.id + ' (' + t.hosts.join(', ') + ')').join('; '));
}

const app = await buildApp();
await app.listen({ port: baseConfig.PORT, host: baseConfig.HOST });
// Once the address works: a company that has not been set up yet gets its
// setup code written to the log, last, so it is easy to find. The server's
// own "listening" lines are written in the background, one per network
// address; wait for them first, or one can land after the code.
await new Promise<void>((resolve) => {
  const log = app.log as { flush?: (done: () => void) => void };
  if (log.flush) log.flush(() => resolve());
  else resolve();
});
await eachTenant(announceSetupCode);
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
