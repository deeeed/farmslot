// What an eval trial worked on, and the keys that tell whether two trials did the same work.
import type { RunListRow } from '../runs/list-row.js';
import { evalRunDisplay } from '../runs/run-title.js';

import { evalRunProfile } from './live-rollup.js';
import { isFullCommit } from './suite-launch.js';

export type EvalTrialRow = Pick<
  RunListRow,
  | 'id'
  | 'project'
  | 'familyId'
  | 'ticketOrPr'
  | 'flowType'
  | 'completionPolicy'
  | 'archivedAt'
  | 'status'
  | 'createdAt'
  | 'engineState'
  | 'startRef'
>;

/** What a trial worked on, read from its list row. */
export interface EvalTrialTarget {
  project: string;
  taskProfile: string;
  repo: string | null;
  prNumber: number | null;
  baseSha: string | null;
  caseId: string | null;
  /** The dataset its launch named; null for most trials, which predate stored datasets. */
  datasetId: string | null;
  /** `base..head` of a review trial. */
  range: string | null;
}

const commit = (value: string | undefined) => (isFullCommit(value) ? value.toLowerCase() : null);
/** `base..head` of a review, in lower case; null without both ends. */
export const evalRangeKey = (range?: { baseCommit?: string; headCommit?: string }) =>
  range?.baseCommit && range.headCommit
    ? `${range.baseCommit}..${range.headCommit}`.toLowerCase()
    : null;

export function evalTrialTarget(run: EvalTrialRow): EvalTrialTarget {
  const display = evalRunDisplay(run);
  const experiment = run.engineState?.evalExperiment;
  return {
    project: run.project,
    taskProfile: evalRunProfile(run),
    repo: display?.sourceRepo?.toLowerCase() ?? null,
    prNumber: display?.sourcePrNumber ?? null,
    baseSha:
      commit(experiment?.blind?.baseSha) ??
      commit(run.startRef?.resolvedSha) ??
      commit(run.startRef?.requestedRef),
    caseId: display?.caseId ?? null,
    datasetId: experiment?.suiteId ?? null,
    range: evalRangeKey(display?.reviewRange),
  };
}

export type EvalTrialTargetFields = Omit<EvalTrialTarget, 'datasetId'>;

/**
 * Two records with a key in common are the same work. A merged PR is one case whatever base its
 * trials started from, as in the gateway's own case identity; a pinned ref is told by its base.
 */
export function evalTargetKeys(target: EvalTrialTargetFields): string[] {
  const { project, taskProfile, repo, prNumber, baseSha, caseId, range } = target;
  const key = (...parts: (string | number | null)[]) =>
    JSON.stringify([project, taskProfile, range, ...parts]);
  return [
    // The work itself comes last: `evalCaseKey` groups by it.
    // A launch records the stored id in lower case and cut to 80 characters.
    ...(caseId ? [key('case', caseId.toLowerCase().slice(0, 80))] : []),
    ...(repo && prNumber ? [key('pr', repo, prNumber)] : []),
    ...(repo && !prNumber && baseSha ? [key('ref', repo, baseSha)] : []),
  ];
}
