import { isRecord, isRelativeArtifactPath } from '../recipe/common.js';

import type { AcceptanceCriterionStatus, AcceptanceStatusLedger } from './acceptance.js';

/** What a recorded proof must have run on to prove the commit under review. */
export interface AcceptanceProofTarget {
  /** Reviewed commit, full or abbreviated; absent while no commit is selected for review. */
  headSha?: string | null;
  /** The output is the uncommitted working tree (a blind eval trial), so a dirty run is expected. */
  uncommittedOutput?: boolean;
}

const COMMIT = /^[a-f0-9]{7,64}$/u;

/** Task-relative `summary.json` of every recipe attempt a criterion's evidence names by its trace. */
export function acceptanceProofSummaryPaths(
  row: Pick<AcceptanceCriterionStatus, 'evidence'>,
): string[] {
  const paths = row.evidence
    .filter((file) => file.endsWith('/trace.json') && isRelativeArtifactPath(file))
    .map((file) => `${file.slice(0, -'trace.json'.length)}summary.json`);
  return [...new Set(paths)];
}

/**
 * Why a recipe attempt does not prove the target commit, from the checkout its runner observed.
 * Undefined when it does, or when the attempt recorded no Git source (a legacy or non-Git run).
 */
export function acceptanceProofSourceIssue(
  summary: unknown,
  target: AcceptanceProofTarget,
): string | undefined {
  if (!isRecord(summary)) return 'Recipe summary is not a JSON object, so its commit is unknown.';
  if (!('sourceCommit' in summary) && !('sourceDirty' in summary)) return undefined;
  const commit =
    typeof summary.sourceCommit === 'string' ? summary.sourceCommit.toLowerCase() : undefined;
  if (!commit || !COMMIT.test(commit)) return 'Recipe run recorded no valid source commit.';
  const head = target.headSha?.toLowerCase();
  if (head && COMMIT.test(head) && !commit.startsWith(head) && !head.startsWith(commit))
    return `Recipe ran on commit ${commit.slice(0, 12)}, not the reviewed commit ${head.slice(0, 12)}.`;
  if (summary.sourceDirty !== false && !target.uncommittedOutput)
    return `Recipe ran with uncommitted changes on commit ${commit.slice(0, 12)}, so it proves no commit.`;
  return undefined;
}

/**
 * The ledger with every `proven` row whose recipe ran on other source shown as `weak`, with the
 * reason in its note. A projection: the engine's recorded ledger bytes stay unchanged.
 * `summaries` holds the parsed documents {@link acceptanceProofSummaryPaths} names, when present.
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
      for (const file of acceptanceProofSummaryPaths(row)) {
        const issue = summaries.has(file)
          ? acceptanceProofSourceIssue(summaries.get(file), target)
          : undefined;
        if (issue)
          return { ...row, verdict: 'weak', note: [issue, row.note].filter(Boolean).join(' ') };
      }
      return row;
    }),
  };
}
