import jsonLogic from 'json-logic-js';
import { logicPaths, type ConditionNode } from '@nodstep/shared';
import type { NodeRunner, StepResult } from '../types';

/** Code chooses the branch. No model call and no arbitrary code. */
export const conditionRunner: NodeRunner<ConditionNode> = {
  async start({ node, context }): Promise<StepResult> {
    const value: unknown = jsonLogic.apply(node.expression as jsonLogic.RulesLogic, context);
    const outcome = typeof value === 'string' ? value : value ? 'true' : 'false';
    // The values the test read, so the job shows why it went the way it did.
    const values = Object.fromEntries(logicPaths(node.expression).map((path) => [path, jsonLogic.apply({ var: path }, context) ?? null]));
    return { kind: 'completed', input: { expression: node.expression, values }, output: { value }, outcome };
  },
};
