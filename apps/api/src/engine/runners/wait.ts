import type { WaitNode } from '@nodstep/shared';
import { addDuration } from '../duration';
import type { NodeRunner, StepResult } from '../types';

export const waitRunner: NodeRunner<WaitNode> = {
  async start({ job, node }): Promise<StepResult> {
    // A test run does not wait: time passes and the awaited event arrives at once.
    if (job.dryRun) {
      return node.duration
        ? { kind: 'completed', output: { elapsed: true, testRun: true }, outcome: null }
        : { kind: 'completed', output: { event: node.event, payload: { text: '(test run)' }, testRun: true }, outcome: 'event' };
    }
    const now = new Date();
    if (node.duration) {
      const until = addDuration(now, node.duration);
      return { kind: 'waiting', wakeAt: until, input: { until: until.toISOString() } };
    }
    const timeoutAt = node.timeoutAfter ? addDuration(now, node.timeoutAfter) : null;
    return { kind: 'waiting', wakeAt: timeoutAt, input: { event: node.event, timeoutAt: timeoutAt?.toISOString() ?? null } };
  },

  async onTimer({ node }): Promise<StepResult> {
    // A timed wait has elapsed, or an event did not arrive in time.
    return node.duration
      ? { kind: 'completed', output: { elapsed: true }, outcome: null }
      : { kind: 'completed', output: { event: null, timedOut: true }, outcome: 'timeout' };
  },
};
