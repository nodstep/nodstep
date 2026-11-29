import type { Actor, RuleRefDto, WorkflowDefinition, WorkflowNode } from '@nodstep/shared';
import type { jobs, stepRuns } from '../db/schema';
import type { ModelAdapter } from '../model';

export type JobRow = typeof jobs.$inferSelect;
export type StepRow = typeof stepRuns.$inferSelect;

/** The JSON document that accumulates each node's output. Later nodes read from it. */
export interface JobContext {
  /** What started the job: the request text and any data that came with it. */
  trigger: unknown;
  requester: { id: string; name: string; email: string };
  job: { id: string; number: number };
  nodes: Record<string, { output: unknown; outcome: string | null }>;
  /** Named values from hard rules, added for each step. Not stored with the job. */
  rules?: Record<string, string | number | boolean>;
}

export interface EngineDeps {
  model: ModelAdapter;
}

/** What a node runner is given. */
export interface StepInput<N extends WorkflowNode = WorkflowNode> {
  job: JobRow;
  workflowId: string;
  def: WorkflowDefinition;
  node: N;
  context: JobContext;
  /** The step run being executed. */
  step: StepRow;
  /** The attempt before this one, if any. */
  previous: StepRow | null;
  deps: EngineDeps;
}

interface StepRecord {
  /** Resolved inputs, shown on the job timeline. */
  input?: unknown;
  trace?: unknown;
  tokens?: number;
  cost?: number | null;
  /** Rules that applied to this step. */
  rules?: RuleRefDto[];
}

export type StepResult =
  /** Done. `outcome` selects the next edge. */
  | (StepRecord & { kind: 'completed'; output: unknown; outcome?: string | null })
  /** Paused until a person acts, an event arrives, or `wakeAt`. */
  | (StepRecord & { kind: 'waiting'; wakeAt: Date | null })
  /** The AI needs a human decision before it can go on. */
  | (StepRecord & { kind: 'escalated'; question: string; missing: string; assignee: Actor })
  | (StepRecord & { kind: 'failed'; error: string; retryable: boolean; retryDelayMs?: number });

export interface NodeRunner<N extends WorkflowNode = WorkflowNode> {
  /** Run a new attempt of the node. */
  start(input: StepInput<N>): Promise<StepResult>;
  /** The step was waiting and its wake time arrived. */
  onTimer?(input: StepInput<N>): Promise<StepResult>;
}

/** A failure that should not be retried automatically. */
export class StepError extends Error {}
