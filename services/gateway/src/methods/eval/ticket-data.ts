import {
  BLIND_EVAL_ISOLATION_OPENING,
  evalTitleText,
  type FlowType,
  type RunTicketData,
} from '@farmslot/protocol';

import { acceptanceCriteriaFromMarkdown } from '../../external/ticket-markdown.js';

const HEADING = /^\s{0,3}#{1,6}(?:\s+(.*))?$/;

/** The lines without an opening paragraph of isolation rules. */
function taskLines(lines: string[]): string[] {
  const start = lines.findIndex((line) => line.trim() && !HEADING.test(line));
  if (start < 0 || !BLIND_EVAL_ISOLATION_OPENING.test(lines[start].trim())) return lines;
  const length = lines.slice(start).findIndex((line) => !line.trim() || HEADING.test(line));
  return [...lines.slice(0, start), ...(length < 0 ? [] : lines.slice(start + length))];
}

/** The opening headings and first paragraph as authored. */
function openingText(lines: string[]): string {
  const statement: string[] = [];
  let inParagraph = false;
  for (const line of lines) {
    const heading = line.match(HEADING);
    if (inParagraph && (heading || !line.trim())) break;
    inParagraph ||= !heading && line.trim() !== '';
    const text = (heading ? (heading[1] ?? '') : line).trim();
    if (text) statement.push(text);
  }
  return statement.join('\n');
}

/**
 * The criterion of a problem that lists none: its opening text past any isolation rules, so the
 * ledger and the episode name this case instead of a generic sentence. A problem that has nothing
 * but those rules keeps them.
 */
function problemStatement(problem: string): string {
  const lines = problem.split(/\r?\n/);
  return openingText(taskLines(lines)) || openingText(lines);
}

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
        : [problemStatement(problem)],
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
