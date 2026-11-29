/**
 * The email that tells people a proposal from the AI waits for them: a rule
 * drafted from a decision.
 */
import type { RuleOrigin } from '@nodstep/shared';
import type { Person } from '../engine/actors';
import { appUrl, sendPlatformMail } from './outbound';

/** A rule the AI drafted from a person's decision, waiting for approval. */
export interface RuleProposal {
  /** The proposed rule, in words. */
  text: string;
  origin: RuleOrigin;
}

/** A proposed rule, in words: a headline and the lines under it. */
export function ruleProposalWords({ text, origin }: RuleProposal): { headline: string; lines: string[] } {
  return {
    headline: 'A rule is proposed from JOB-' + origin.jobNumber,
    lines: [
      origin.decidedBy + ' decided a question the AI could not answer in "' + origin.workflowName + '", at the step "' + origin.nodeName + '".',
      '',
      'Question: ' + origin.question,
      'Decision: ' + origin.decision,
      '',
      'Proposed rule: ' + text,
      ...(origin.conflicts.length ? ['', 'It may contradict ' + origin.conflicts.length + ' existing rule(s).'] : []),
      '',
      'Nothing changes until someone approves it. Review it here:',
      appUrl('/rules'),
    ],
  };
}

export async function emailRuleProposal(people: Person[], proposal: RuleProposal): Promise<void> {
  const { headline, lines } = ruleProposalWords(proposal);
  await sendPlatformMail({ to: people.map((p) => p.email), subject: headline, text: lines.join('\n') });
}
