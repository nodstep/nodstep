/**
 * Who may work on which workflow. Drafting (writing and changing drafts,
 * running tests) is separate from putting versions into use (approving a
 * version, retiring a workflow, and setting up the triggers that start it),
 * and each can be limited to chosen workflows.
 */
import { mayWorkOnWorkflow } from '@nodstep/shared';
import { audit } from '../audit';
import type { AuthContext } from '../auth/session';
import { db } from '../db/client';
import { HttpError } from '../errors';

export type WorkflowWork = 'draft' | 'publish';

const REFUSED: Record<WorkflowWork, (isNew: boolean) => string> = {
  draft: (isNew) => (isNew ? 'None of your groups may write new workflows.' : 'None of your groups may draft or test this workflow.'),
  publish: (isNew) => (isNew ? 'None of your groups may put new workflows into use.' : 'None of your groups may put versions of this workflow into use.'),
};

/**
 * Refuse, and record the refusal, unless the person may do every kind of
 * work named on this workflow (or, without an id, on a new one).
 */
export async function requireWorkflowWork(auth: AuthContext, kinds: WorkflowWork[], workflowId: string | null, path?: string): Promise<void> {
  const missing = kinds.find((kind) => !mayWorkOnWorkflow(auth.permissions, kind, workflowId));
  if (!missing) return;
  await audit(db, { actor: auth.user, action: 'permission.denied', detail: { required: 'workflows.' + missing, workflowId, ...(path ? { path } : {}) } });
  throw new HttpError(403, REFUSED[missing](!workflowId));
}

/** Refuse unless the person may draft or put into use this workflow: what looking at its versions and testing it need. */
export async function requireAnyWorkflowWork(auth: AuthContext, workflowId: string, path?: string): Promise<void> {
  if (mayWorkOnWorkflow(auth.permissions, 'draft', workflowId) || mayWorkOnWorkflow(auth.permissions, 'publish', workflowId)) return;
  await requireWorkflowWork(auth, ['draft'], workflowId, path);
}
