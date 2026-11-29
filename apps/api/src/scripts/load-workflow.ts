/**
 * Load workflow JSON files into the database. Each file becomes a workflow,
 * or a new version of the workflow with the same name.
 * Run with `pnpm workflow:load <file.json> [...]`. With several companies
 * hosted, say which one with TENANT=<id>.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { WorkflowInvalidError } from '@nodstep/shared';
import { closeDatabases } from '../db/client';
import { runMigrations } from '../db/migrate';
import { saveWorkflow } from '../services/workflows';
import { enterTenantFromEnv } from '../tenancy';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('Usage: pnpm workflow:load <file.json> [...]');
  process.exit(1);
}

enterTenantFromEnv();
await runMigrations();
let failed = false;
for (const file of files) {
  try {
    const saved = await saveWorkflow(JSON.parse(readFileSync(resolve(process.env.INIT_CWD ?? process.cwd(), file), 'utf8')), null);
    console.log(`${file}: ${saved.created ? 'created' : 'updated'}, now at version ${saved.version}.`);
  } catch (err) {
    failed = true;
    console.error(`${file}: ${err instanceof WorkflowInvalidError || err instanceof SyntaxError ? err.message : String(err)}`);
  }
}
await closeDatabases();
process.exit(failed ? 1 : 0);
