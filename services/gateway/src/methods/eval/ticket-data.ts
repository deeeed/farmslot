import { evalTitleText, type FlowType, type RunTicketData } from '@farmslot/protocol';

import { acceptanceCriteriaFromMarkdown } from '../../external/ticket-markdown.js';

export function buildBlindTicketData(
  problem: string,
  acceptanceCriteria?: string[],
): RunTicketData {
  const criteria = acceptanceCriteria ?? acceptanceCriteriaFromMarkdown(problem);
  return {
    source: 'manual',
    // Workers read this title, so it stays as authored: rewording it could form a blind marker
    // that admission never checked. The clean title is display-only, in the run summary.
    title: problem.split('\n')[0].slice(0, 200),
    description: problem,
    acceptanceCriteria:
      acceptanceCriteria !== undefined || criteria.length
        ? [...criteria]
        : ['Satisfy the supplied problem statement and retain local artifacts.'],
    affectedArea: 'eval',
    stepsToReproduce: [],
    screenshots: [],
    labels: ['eval', 'artifact-only'],
  };
}

const EVAL_REPLAY_FLOW_NAMES: Record<FlowType, string> = {
  'fix-bug': 'Bugfix',
  qa: 'QA',
  'review-pr': 'Review',
  dev: 'Dev',
  'pr-complete': 'PR Complete',
  'update-branch': 'Update Branch',
};

/** The problem's clean title, or a synthetic replay label when the problem has none. */
export function evalReplaySummary(
  flowType: FlowType,
  candidateStrategyFingerprint: string,
  experiment: { experimentId: string },
  problem: string,
): string {
  const title = evalTitleText(problem, 200);
  if (title) return title;
  return `${EVAL_REPLAY_FLOW_NAMES[flowType]} eval replay ${candidateStrategyFingerprint.slice(0, 8)} for ${experiment.experimentId}`;
}
