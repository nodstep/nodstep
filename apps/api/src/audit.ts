import type { DbOrTx } from './db/client';
import { auditLog } from './db/schema';

export interface Actor {
  id: string;
  email: string;
}

export interface AuditEvent {
  /** The user who acted, or null for the system itself. */
  actor: Actor | null;
  /** Dotted name, for example "user.roles_changed". */
  action: string;
  /** For example "user:<id>". */
  object?: string;
  detail?: unknown;
}

/** Append one entry to the audit log. The table rejects updates and deletes. */
export async function audit(dbOrTx: DbOrTx, event: AuditEvent): Promise<void> {
  await dbOrTx.insert(auditLog).values({
    actorUserId: event.actor?.id ?? null,
    actor: event.actor?.email ?? 'system',
    action: event.action,
    object: event.object ?? null,
    detail: event.detail ?? null,
  });
}
