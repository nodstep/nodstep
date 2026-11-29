import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { baseConfig } from '../config';
import { currentTenant, isMultiTenant } from '../tenancy';
import * as schema from './schema';

function connect(url: string) {
  const pool = new pg.Pool({ connectionString: url });
  return { url, pool, db: drizzle(pool, { schema }) };
}

/** The database of the one company, when only one is hosted. A pool connects only when first used. */
const single = connect(baseConfig.DATABASE_URL);
export const pool = single.pool;

/** One connection pool per hosted company, opened when the company is first worked on. */
const perTenant = new Map<string, ReturnType<typeof connect>>();

/** The database of the company the running code is working for. */
function currentDb(): typeof single.db {
  const tenant = currentTenant();
  if (!tenant) {
    // With several companies there is no "default" database to fall back on.
    if (isMultiTenant()) throw new Error('The database was used outside any company\'s context.');
    return single.db;
  }
  const url = String(tenant.settings.DATABASE_URL);
  let entry = perTenant.get(tenant.id);
  if (!entry || entry.url !== url) {
    void entry?.pool.end();
    entry = connect(url);
    perTenant.set(tenant.id, entry);
  }
  return entry.db;
}

/**
 * The database. Every use goes to the current company's own database, so
 * code written for one company cannot read another's.
 */
export const db = new Proxy(single.db, {
  get(_target, prop) {
    const real = currentDb();
    const value: unknown = Reflect.get(real, prop, real);
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(real) : value;
  },
});

/** Close every connection. For shutting down. */
export async function closeDatabases(): Promise<void> {
  await Promise.all([single.pool.end(), ...[...perTenant.values()].map((e) => e.pool.end())]);
  perTenant.clear();
}

export type Db = typeof single.db;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Anything a query can run on: the pool or an open transaction. */
export type DbOrTx = Db | Tx;

export { schema };
