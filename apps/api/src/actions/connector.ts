/**
 * Connectors. Every external system is reached
 * through this one interface, and every call goes through the gate.
 */
export interface ActionDefinition {
  name: string;
  description: string;
  /** JSON Schema of the parameters. */
  paramSchema: Record<string, unknown>;
  /** A write changes an external system or sends external email, and needs an approval. */
  class: 'read' | 'write';
  /** False when a second call would repeat a visible effect, such as sending an email. */
  repeatable: boolean;
}

/** Who the call is made for: the employee who started the job. */
export interface ActionIdentity {
  userId: string;
  email: string;
  name: string;
  jobId: string;
  jobNumber: number;
}

export interface Connector {
  listActions(): ActionDefinition[];
  /** `options.nodeId` is the step calling: a file the action gets is kept as that step's. */
  call(action: string, params: Record<string, unknown>, identity: ActionIdentity, options?: { nodeId?: string }): Promise<unknown>;
}
