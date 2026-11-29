/**
 * A built-in action: one of the actions that ship with Nodstep. Each lives
 * in one file of this folder, with everything about it: what it takes, how it
 * runs, what the Actions page says, and any check of its own.
 */
import type { ActionDefinition, ActionIdentity } from '../connector';

/** What the Actions page says about an action. */
export interface ActionGuide {
  /** A plain name, such as "Email people inside the company". */
  title: string;
  summary: string;
  params: { name: string; required: boolean; about: string }[];
  returns: { name: string; about: string }[];
  notes: string[];
}

export interface ActionCheckCall {
  /** The step's parameters, with every {{path}} filled in. */
  params: Record<string, unknown>;
  /** The same parameters as the workflow has them, before any {{path}} is filled in. */
  written: Record<string, unknown>;
  identity: ActionIdentity;
}

/** Why a call is refused, and what the audit log keeps with it. */
export interface ActionRefusal {
  reason: string;
  detail?: Record<string, unknown>;
}

export interface BuiltinAction {
  definition: ActionDefinition;
  guide: ActionGuide;
  /** A paragraph for the workflow creator's prompt, on when to use this action. */
  creatorHint?: string;
  /**
   * A check of the action's own, made by the gate after its general checks
   * and before the action runs, in a test run too, so a test stops where a
   * real run would.
   */
  check?(call: ActionCheckCall): Promise<ActionRefusal | null>;
  run(params: Record<string, unknown>, identity: ActionIdentity, options: { nodeId?: string }): Promise<unknown>;
}
