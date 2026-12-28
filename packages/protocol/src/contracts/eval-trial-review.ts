// How an eval trial is judged, and what its opted-in worker fix rounds left.
import { isRecord } from '../recipe/common.js';

import { type FamilyDiffProvenance, isFamilyDiffProvenance, type ReviewAttempt } from './runs.js';

/** Most worker fix rounds an eval trial can opt in to, as for a production review. */
export const MAX_EVAL_REVIEW_RETRIES = 5;

export const isEvalReviewMaxRetries = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_EVAL_REVIEW_RETRIES;

const isOptionalString = (value: unknown) => value == null || typeof value === 'string';

/** The judge choice of one trial, frozen at admission. */
export interface EvalTrialReviewChoice {
  /** Trial-level judging opt-out. */
  review?: false;
  /** Resolved judge override; omitted for trials using project review defaults. */
  reviewRunner?: string;
  reviewModel?: string;
  /** Opt-in worker fix rounds (1 to 5) after the judge reports issues; absent means none. */
  reviewMaxRetries?: number;
}

export function isEvalTrialReviewChoice(value: Record<string, unknown>): boolean {
  if (value.review === false)
    return (
      value.reviewRunner === undefined &&
      value.reviewModel === undefined &&
      value.reviewMaxRetries === undefined
    );
  return (
    value.review === undefined &&
    isOptionalString(value.reviewRunner) &&
    isOptionalString(value.reviewModel) &&
    (value.reviewMaxRetries === undefined ||
      (isEvalReviewMaxRetries(value.reviewMaxRetries) && value.reviewMaxRetries > 0))
  );
}

/** What the worker fix turn, one or more fix rounds, left. Kept apart from the first output the judge and scorers read. */
export interface EvalFixTurn {
  completedAt: string;
  /** The last re-review's verdict, or `issues` when the turn ended without one. */
  verdict: 'pass' | 'issues';
  /** Why the turn ended without a re-review verdict, or why its final output is not trusted. */
  reason?: string;
  /** Absent when no fix reached the worker or its output could not be captured. */
  finalOutput?: {
    headSha: string;
    capturedAt: string;
    diffSha256: string;
    patchId: string;
    diff: FamilyDiffProvenance;
  };
}

export function isEvalFixTurn(value: unknown): value is EvalFixTurn {
  if (!isRecord(value)) return false;
  const output = value.finalOutput;
  return (
    typeof value.completedAt === 'string' &&
    (value.verdict === 'pass' || value.verdict === 'issues') &&
    isOptionalString(value.reason) &&
    (output === undefined ||
      (isRecord(output) &&
        typeof output.headSha === 'string' &&
        typeof output.capturedAt === 'string' &&
        typeof output.diffSha256 === 'string' &&
        typeof output.patchId === 'string' &&
        isFamilyDiffProvenance(output.diff)))
  );
}

/** The run's record also keeps the judge and re-review attempts. */
export interface EvalFixTurnRecord extends EvalFixTurn {
  attempts: ReviewAttempt[];
  /** Findings are known to have reached the worker. A restart leaves only its completed rounds. */
  delivered: boolean;
  /** Fix rounds that reached the worker. Absent on older records, which had at most one. */
  retryCount?: number;
}

/** The fix turn's part of a blind trial's record; the trial's `firstOutput` never changes. */
export interface EvalFixTurnState {
  /** Saved before anything is sent. Without a `fixTurn`, the turn is open or was interrupted. */
  fixTurnStartedAt?: string;
  /** Rounds completed so far, saved before a later round is sent; dropped once `fixTurn` is recorded. */
  fixTurnRounds?: { attempts: ReviewAttempt[]; retryCount: number };
  /** The opted-in fix turn after the judge's first verdict. */
  fixTurn?: EvalFixTurnRecord;
}

/** What the result package carries: the attempts stay on the run. */
export function evalFixTurnForPackage(turn: EvalFixTurnRecord): EvalFixTurn {
  const { completedAt, verdict, reason, finalOutput } = turn;
  return {
    completedAt,
    verdict,
    ...(reason ? { reason } : {}),
    ...(finalOutput ? { finalOutput } : {}),
  };
}
