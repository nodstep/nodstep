/**
 * Who may work on workflows. Writing and changing drafts, running tests,
 * putting versions into use, retiring and deleting workflows, and setting up
 * the triggers that start them are for system admins only. Groups only give
 * the right to start a workflow and to decide its approval steps.
 */
import { audit } from '../audit';
import type { AuthContext } from '../auth/session';
import { db } from '../db/client';
import { HttpError } from '../errors';

export const NOT_A_WORKFLOW_ADMIN = 'Only a system admin may write workflows, test them and put them into use.';

/** Refuse, and record the refusal, unless the person is a system admin. */
export async function requireWorkflowAdmin(auth: AuthContext, workflowId: string | null, path?: string): Promise<void> {
  if (auth.permissions.system.admin) return;
  await audit(db, { actor: auth.user, action: 'permission.denied', detail: { required: 'system.admin', workflowId, ...(path ? { path } : {}) } });
  throw new HttpError(403, NOT_A_WORKFLOW_ADMIN);
}
