import { and, desc, eq, sql } from 'drizzle-orm';
import { mergePermissions } from '@nodstep/shared';
import { db } from '../../db/client';
import { jobs, workflowVersions, workflows } from '../../db/schema';
import { loadUserPermissions } from '../../services/users';
import type { ActionIdentity } from '../connector';
import type { BuiltinAction } from './types';

async function searchJobHistory(params: Record<string, unknown>, identity: ActionIdentity) {
  // Reads run with the requester's own permissions: they see what they could open themselves.
  const permissions = mergePermissions(await loadUserPermissions(db, identity.userId));
  const pattern = `%${String(params.query).replace(/[\\%_]/g, '\\$&')}%`;
  const rows = await db
    .select({ number: jobs.number, status: jobs.status, createdAt: jobs.createdAt, workflow: workflows.name, context: jobs.context })
    .from(jobs)
    .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .where(
      and(
        sql`${jobs.context}::text ilike ${pattern}`,
        sql`${jobs.id} <> ${identity.jobId}`,
        permissions.jobs.view === 'all' ? undefined : eq(jobs.requesterUserId, identity.userId),
      ),
    )
    .orderBy(desc(jobs.createdAt))
    .limit(Number(params.limit ?? 5));
  return {
    jobs: rows.map((r) => ({
      number: r.number,
      workflow: r.workflow,
      status: r.status,
      date: r.createdAt.toISOString().slice(0, 10),
      trigger: (r.context as { trigger?: unknown }).trigger ?? null,
    })),
  };
}

export const searchJobHistoryAction: BuiltinAction = {
  definition: {
    name: 'search_job_history',
    description: 'Find earlier jobs that mention a name, an address or a phrase.',
    paramSchema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 2 }, limit: { type: 'integer', minimum: 1, maximum: 20 } },
      required: ['query'],
      additionalProperties: false,
    },
    class: 'read',
    repeatable: true,
  },
  guide: {
    title: 'Look up earlier jobs',
    summary: 'Finds earlier jobs that mention a name, an email address, an invoice number or another phrase, so an AI step can take them into account.',
    params: [
      { name: 'query', required: true, about: 'What to look for, at least 2 characters, for example {{nodes.read.output.invoice_number}}.' },
      { name: 'limit', required: false, about: 'How many jobs at most, 1 to 20. Default 5.' },
    ],
    returns: [{ name: 'jobs', about: 'For each job: its number, workflow, status, date and the request that started it.' }],
    notes: ['Sees only the jobs the requester may see themselves.', 'Reads only, so it needs no approval and also runs in a test run.'],
  },
  run: searchJobHistory,
};
