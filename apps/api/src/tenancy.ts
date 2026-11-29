/**
 * Hosting several companies in one deployment.
 *
 * Each company (a "tenant") has its own database and its own settings: its
 * web address, its AI mailbox, its email domains, its Slack workspace. No
 * table is shared, so no query can reach another company's data. Which
 * company a piece of work belongs to is carried in an async context: a web
 * request gets it from the address it arrived on, and the worker enters it
 * for each company in turn.
 *
 * With no tenants file there is one company, exactly as before, and nothing
 * in this module changes how the program behaves.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface Tenant {
  /** Short name used in logs and by scripts, for example "acme". */
  id: string;
  name: string;
  /** The web addresses this company is reached on, lower-case, for example "acme.example.com". */
  hosts: string[];
  /** The company's complete settings: the same names as the environment variables. */
  settings: Record<string, unknown>;
}

const storage = new AsyncLocalStorage<Tenant>();
let registry: Tenant[] | null = null;

/** Whether this deployment hosts several companies. */
export const isMultiTenant = (): boolean => registry !== null;

/** Every hosted company. Empty when there is only the one. */
export const allTenants = (): Tenant[] => registry ?? [];

/** Replace the list of companies. Null goes back to a single company. */
export function setTenants(tenants: Tenant[] | null): void {
  registry = tenants;
}

/** The company the running code is working for, or null. */
export const currentTenant = (): Tenant | null => storage.getStore() ?? null;

/** A key for per-company caches. Empty for the single company. */
export const tenantKey = (): string => currentTenant()?.id ?? '';

/** Run code for one company. Everything it awaits stays in that company. */
export function runInTenant<T>(tenant: Tenant, fn: () => T): T {
  return storage.run(tenant, fn);
}

/** The company reached on a web address, for example "acme.example.com" or "localhost:3001". */
export function tenantForHost(host: string | undefined): Tenant | null {
  if (!registry || !host) return null;
  const full = host.trim().toLowerCase();
  const name = full.replace(/:\d+$/, '');
  return registry.find((t) => t.hosts.includes(full)) ?? registry.find((t) => t.hosts.includes(name)) ?? null;
}

export const tenantById = (id: string): Tenant | null => registry?.find((t) => t.id === id) ?? null;

/**
 * Do something for every hosted company, or once when there is only one.
 * A failure for one company is reported and does not stop the others.
 */
export async function eachTenant(
  fn: () => Promise<void>,
  options: { parallel?: boolean; onError?: (err: unknown, tenant: Tenant | null) => void } = {},
): Promise<void> {
  const report = options.onError ?? ((err, tenant) => console.error(logPrefix(tenant) + 'failed', err));
  if (!registry) {
    await fn().catch((err: unknown) => report(err, null));
    return;
  }
  const one = (tenant: Tenant) => runInTenant(tenant, fn).catch((err: unknown) => report(err, tenant));
  if (options.parallel) await Promise.all(registry.map(one));
  else for (const tenant of registry) await one(tenant);
}

/** "[acme] " in front of a log line when several companies are hosted. */
export const logPrefix = (tenant: Tenant | null = currentTenant()): string => (tenant ? '[' + tenant.id + '] ' : '');

/**
 * For command-line scripts. With several companies hosted, a script works on
 * one of them, named by the TENANT environment variable; the rest of the
 * script then runs for that company. With one company this does nothing.
 */
export function enterTenantFromEnv(): void {
  if (!registry) return;
  const tenant = tenantById(process.env.TENANT ?? '');
  if (!tenant) {
    console.error('Several companies are hosted. Say which one with TENANT=<id>. Known ids: ' + registry.map((t) => t.id).join(', ') + '.');
    process.exit(1);
  }
  storage.enterWith(tenant);
}
