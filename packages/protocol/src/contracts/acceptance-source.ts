import { isRecord, isRelativeArtifactPath } from '../recipe/common.js';
import type { RECIPE_REPAIR_SCOPE_FILE } from '../recipe/repair.js';

import type { AcceptanceCriterionStatus, AcceptanceStatusLedger } from './acceptance.js';

/** What a recorded proof must have run on to prove the commit under review. */
export interface AcceptanceProofTarget {
  /** Full reviewed commit; absent while no commit is selected for review. */
  headSha?: string | null;
  /** The output is the uncommitted working tree (a blind eval trial), so a dirty run is expected. */
  uncommittedOutput?: boolean;
}

// By type alone: importing the value would load the recipe contracts, which read this module's.
const REPAIR_SCOPE_FILE: typeof RECIPE_REPAIR_SCOPE_FILE = 'repair-scope.json';

const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

/** One recipe execution behind a criterion, by the task-relative summary its runner wrote. */
interface ProofExecution {
  summary: string;
  /** Set on a repair's retained original: the repair scope naming the commit it was recorded at. */
  retained?: { scope: string; recipeRunId: string };
}

function proofExecutions(row: AcceptanceCriterionStatus): ProofExecution[] {
  return row.evidence
    .filter((file) => file.endsWith('/trace.json') && isRelativeArtifactPath(file))
    .flatMap((file) => {
      const attempt = file.slice(0, -'/trace.json'.length);
      const own = { summary: `${attempt}/summary.json` };
      const recipeRunId = row.retainedFrom;
      const summary = `${attempt}/comparison-dependencies/${recipeRunId}/summary.json`;
      return recipeRunId && isRelativeArtifactPath(summary)
        ? [
            own,
            {
              summary,
              retained: { scope: `${attempt}/${REPAIR_SCOPE_FILE}`, recipeRunId },
            },
          ]
        : [own];
    });
}

/** Task-relative documents that name the source commit of every recipe execution behind these rows. */
export function acceptanceProofSourceFiles(rows: readonly AcceptanceCriterionStatus[]): string[] {
  return [
    ...new Set(
      rows.flatMap((row) =>
        proofExecutions(row).flatMap(({ summary, retained }) =>
          retained ? [summary, retained.scope] : [summary],
        ),
      ),
    ),
  ];
}

/** The commit a repair's scope recorded for one retained original. */
function retainedSourceHead(scope: unknown, recipeRunId: string): string | undefined {
  if (!isRecord(scope) || !Array.isArray(scope.sources)) return undefined;
  const source = scope.sources.filter(isRecord).find((entry) => entry.recipeRunId === recipeRunId);
  return typeof source?.headSha === 'string' ? source.headSha : undefined;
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
 * Why one recipe execution does not prove its commit, from its parsed summary. A repair's
 * `retained` original answers for the package head its repair scope recorded, not the target.
 */
export function recipeExecutionSourceIssue(
  summary: unknown,
  target: AcceptanceProofTarget,
  retained?: { scope: unknown; recipeRunId: string },
): string | undefined {
  if (!retained) return acceptanceProofSourceIssue(summary, target);
  const headSha = retainedSourceHead(retained.scope, retained.recipeRunId);
  const issue = acceptanceProofSourceIssue(summary, { ...target, headSha });
  if (issue || headSha || !isRecord(summary) || !('sourceCommit' in summary)) return issue;
  return 'Repair scope names no commit for the retained recipe run, so its source is unverified.';
}

/**
 * Why a row's proof does not count for the target commit, or undefined when it does. `documents`
 * holds the parsed files {@link acceptanceProofSourceFiles} names; a missing one is absent.
 */
export function acceptanceRowSourceIssue(
  ledger: Pick<AcceptanceStatusLedger, 'schemaVersion'>,
  row: AcceptanceCriterionStatus,
  documents: ReadonlyMap<string, unknown>,
  target: AcceptanceProofTarget,
): string | undefined {
  const executions = proofExecutions(row);
  for (const { summary, retained } of executions) {
    if (!documents.has(summary)) continue;
    const issue = recipeExecutionSourceIssue(
      documents.get(summary),
      target,
      retained && {
        scope: documents.get(retained.scope),
        recipeRunId: retained.recipeRunId,
      },
    );
    if (issue) return issue;
  }
  // The engine writes a summary beside every trace; schema 1 rows are worker-authored history.
  if (ledger.schemaVersion !== 2) return undefined;
  const lost =
    executions.some(({ summary, retained }) => !retained && !documents.has(summary)) ||
    (executions.some(({ retained }) => retained) &&
      !executions.some(({ summary, retained }) => retained && documents.has(summary)));
  return lost ? 'Recipe summary is missing, so the commit it ran on is unknown.' : undefined;
}

/**
 * The ledger with every `proven` row whose recipe ran on other source shown as `weak`, with the
 * reason in its note. A projection: the engine's recorded ledger bytes stay unchanged.
 */
export function qualifyAcceptanceProofSources(
  ledger: AcceptanceStatusLedger,
  documents: ReadonlyMap<string, unknown>,
  target: AcceptanceProofTarget,
): AcceptanceStatusLedger {
  return {
    ...ledger,
    criteria: ledger.criteria.map((row) => {
      if (row.verdict !== 'proven') return row;
      const issue = acceptanceRowSourceIssue(ledger, row, documents, target);
      return issue
        ? { ...row, verdict: 'weak', note: [issue, row.note].filter(Boolean).join(' ') }
        : row;
    }),
  };
}
