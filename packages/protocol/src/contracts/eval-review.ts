// The `review` eval profile: a reviewer reads a frozen `baseCommit..headCommit` change and reports
// findings. The checkout is supplied material; the report and its line comments are the answer.
import { type EvalProofSource, isEvalProofSource } from './eval-proof.js';

/** What a review trial's worker leaves, relative to its task directory. */
export const EVAL_REVIEW_REPORT = 'artifacts/review-report.md';
export const EVAL_REVIEW_COMMENTS = 'artifacts/line-comments.json';

/** The change a review case pins. Both ends are full commit ids, never refs. */
export interface EvalReviewRange {
  baseCommit: string;
  headCommit: string;
}

/** Frozen review input: the verified range and the neutral commits its reviewer reads. */
export interface EvalReviewInput {
  version: 1;
  source: EvalProofSource;
}

/** A review trial's frozen findings, counted for its scorecard. */
export interface EvalReviewOutputSummary {
  /** Digest of the frozen report and line comments the judge scored. */
  sha256: string;
  findings: number;
  /** Findings per severity, as the reviewer named it, in lower case. */
  severities: Record<string, number>;
}

const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Why a range cannot be reviewed; null when it can. */
export function evalReviewRangeProblem(range: {
  baseCommit?: unknown;
  headCommit?: unknown;
}): string | null {
  for (const [key, what] of [
    ['baseCommit', 'the commit the change starts from'],
    ['headCommit', 'the last commit to review'],
  ] as const) {
    const commit = range[key];
    if (typeof commit !== 'string' || !COMMIT_RE.test(commit))
      return `A review case needs ${key}: the full id of ${what}.`;
  }
  return String(range.baseCommit).toLowerCase() === String(range.headCommit).toLowerCase()
    ? 'A review case needs a baseCommit that differs from its headCommit.'
    : null;
}

/** Review cases carry a whole range; every other profile carries none of it. */
export function hasEvalReviewRange(
  taskProfile: unknown,
  value: { baseCommit?: unknown; headCommit?: unknown },
): boolean {
  return taskProfile === 'review'
    ? evalReviewRangeProblem(value) === null
    : value.baseCommit == null && value.headCommit == null;
}

export function isEvalReviewInput(value: unknown): value is EvalReviewInput {
  return isObject(value) && value.version === 1 && isEvalProofSource(value.source);
}

export function isEvalReviewOutputSummary(value: unknown): value is EvalReviewOutputSummary {
  return (
    isObject(value) &&
    typeof value.sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    isCount(value.findings) &&
    isObject(value.severities) &&
    Object.values(value.severities).every(isCount)
  );
}

/** `3 findings · 1 critical, 2 minor`, the scorecard line of a review trial. */
export function evalReviewOutputText({ findings, severities }: EvalReviewOutputSummary): string {
  const total = `${findings} finding${findings === 1 ? '' : 's'}`;
  const parts = Object.entries(severities).map(([severity, count]) => `${count} ${severity}`);
  return parts.length ? `${total} · ${parts.join(', ')}` : total;
}
