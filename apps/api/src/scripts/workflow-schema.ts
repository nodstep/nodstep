/** Write the published JSON Schema of a workflow file. Run with `pnpm schema:generate`. */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workflowJsonSchema } from '@nodstep/shared';

const target = fileURLToPath(new URL('../../../../docs/workflow.schema.json', import.meta.url));
writeFileSync(target, JSON.stringify(workflowJsonSchema(), null, 2) + '\n');
console.log(`Wrote ${target}`);
