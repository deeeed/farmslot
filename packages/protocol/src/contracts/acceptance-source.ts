import { isRecord, isRelativeArtifactPath } from '../recipe/common.js';

import type { AcceptanceCriterionStatus, AcceptanceStatusLedger } from './acceptance.js';

/** What a recorded proof must have run on to prove the commit under review. */
export interface AcceptanceProofTarget {
  /** Full reviewed commit; absent while no commit is selected for review. */
  headSha?: string | null;
  /** The output is the uncommitted working tree (a blind eval trial), so a dirty run is expected. */
  uncommittedOutput?: boolean;
}

const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

/** One recipe execution behind a criterion, by the task-relative summary its runner wrote. */
interface ProofExecution {
  summary: string;
  /** A repair's retained original: it proved the earlier package head, which its own gate checked. */
  original: boolean;
}

function proofExecutions(row: AcceptanceCriterionStatus): ProofExecution[] {
  return row.evidence
    .filter((file) => file.endsWith('/trace.json') && isRelativeArtifactPath(file))
    .flatMap((file) => {
      const attempt = file.slice(0, -'/trace.json'.length);
      const own = { summary: `${attempt}/summary.json`, original: false };
      const original = `${attempt}/comparison-dependencies/${row.retainedFrom}/summary.json`;
      return row.retainedFrom && isRelativeArtifactPath(original)
        ? [own, { summary: original, original: true }]
        : [own];
    });
}

/** Task-relative `summary.json` of every recipe execution these rows' evidence names. */
export function acceptanceProofSummaryPaths(rows: readonly AcceptanceCriterionStatus[]): string[] {
  return [...new Set(rows.flatMap((row) => proofExecutions(row).map(({ summary }) => summary)))];
}

/**
 * Why a recipe attempt does not prove the target commit, from the checkout its runner observed.
 * Undefined when it does, or when the attempt recorded no Git source (a legacy or non-Git run).
 */
function acceptanceProofSourceIssue(
  summary: unknown,
  target: AcceptanceProofTarget,
): string | undefined {
  if (!isRecord(summary)) return 'Recipe summary is not a JSON object, so its commit is unknown.';
  if (!('sourceCommit' in summary) && !('sourceDirty' in summary)) return undefined;
  const commit =
    typeof summary.sourceCommit === 'string' ? summary.sourceCommit.toLowerCase() : undefined;
  if (!commit || !COMMIT.test(commit)) return 'Recipe run recorded no valid source commit.';
  const head = target.headSha?.toLowerCase();
  if (head && commit !== head)
    return `Recipe ran on commit ${commit.slice(0, 12)}, not the reviewed commit ${head.slice(0, 12)}.`;
  if (summary.sourceDirty !== false && !target.uncommittedOutput)
    return `Recipe ran with uncommitted changes on commit ${commit.slice(0, 12)}, so it proves no commit.`;
  return undefined;
}

/**
 * Why a row's proof does not count for the target commit, or undefined when it does. `summaries`
 * holds the parsed documents {@link acceptanceProofSummaryPaths} names; a missing one is absent.
 */
export function acceptanceRowSourceIssue(
  ledger: Pick<AcceptanceStatusLedger, 'schemaVersion'>,
  row: AcceptanceCriterionStatus,
  summaries: ReadonlyMap<string, unknown>,
  target: AcceptanceProofTarget,
): string | undefined {
  const executions = proofExecutions(row);
  for (const { summary, original } of executions) {
    if (!summaries.has(summary)) continue;
    const issue = acceptanceProofSourceIssue(
      summaries.get(summary),
      original ? { ...target, headSha: undefined } : target,
    );
    if (issue) return issue;
  }
  // The engine writes a summary beside every trace; schema 1 rows are worker-authored history.
  if (ledger.schemaVersion !== 2) return undefined;
  const lost =
    executions.some(({ summary, original }) => !original && !summaries.has(summary)) ||
    (executions.some(({ original }) => original) &&
      !executions.some(({ summary, original }) => original && summaries.has(summary)));
  return lost ? 'Recipe summary is missing, so the commit it ran on is unknown.' : undefined;
}

/**
 * The ledger with every `proven` row whose recipe ran on other source shown as `weak`, with the
 * reason in its note. A projection: the engine's recorded ledger bytes stay unchanged.
 */
export function qualifyAcceptanceProofSources(
  ledger: AcceptanceStatusLedger,
  summaries: ReadonlyMap<string, unknown>,
  target: AcceptanceProofTarget,
): AcceptanceStatusLedger {
  return {
    ...ledger,
    criteria: ledger.criteria.map((row) => {
      if (row.verdict !== 'proven') return row;
      const issue = acceptanceRowSourceIssue(ledger, row, summaries, target);
      return issue
        ? { ...row, verdict: 'weak', note: [issue, row.note].filter(Boolean).join(' ') }
        : row;
    }),
  };
}
