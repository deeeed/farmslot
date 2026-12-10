import { GIT_DIFF_COMMAND } from '@farmslot/agent-runtime/scripts/git-diff.cjs';
import type { ReviewIssue } from '@farmslot/protocol';

/**
 * Concise convergence rules injected into reviewer prompts and task briefs.
 * Keeps `reviewBudgetScopeBrief` output untouched while giving reviewers explicit
 * blocking-bar and round-scoped convergence rules from round 1 through round 3+.
 */
export function reviewConvergenceGuidance(round: number, limit?: number): string {
  const effectiveRound = Number.isSafeInteger(round) && round >= 1 ? round : 1;
  const hasLimit = typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1;
  const roundLabel = hasLimit ? `Round ${effectiveRound} of ${limit}` : `Round ${effectiveRound}`;
  const lines = [
    '## Review convergence',
    '',
    '- **Concrete trigger bar:** Every blocking (`blocker`/`major`) finding must state a realistic, concrete trigger (a real user flow or valid protocol/API input). Speculative edge cases without a realistic trigger belong in `minor`/`nit` (non-blocking), never blocking.',
  ];
  if (effectiveRound === 2) {
    lines.push(
      '- **Round 2 scope lock:** Verify prior findings and inspect the fix delta for new regressions only. Do not open new speculative blocking findings on unchanged code already reviewed in round 1.',
    );
  } else if (effectiveRound >= 3) {
    lines.push(
      `- **${roundLabel} convergence policy:** Only unresolved prior blocking defects or concrete regressions introduced by the fix delta may block. \`minor\`/\`nit\` findings are advisory-only and non-blocking.`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function continuationReviewScope(params: {
  priorHeadSha: string | null;
  currentHeadSha: string | null;
  priorArtifactDir: string;
  round?: number;
  limit?: number;
}): string {
  const reviewRange =
    params.priorHeadSha && params.currentHeadSha
      ? `${params.priorHeadSha}..${params.currentHeadSha}`
      : 'unavailable';
  const guidance = reviewConvergenceGuidance(Math.max(2, params.round ?? 2), params.limit);
  return `## Authoritative continuation scope

This is an incremental continuation of the same review, not a new full-branch review.

- Previous reviewed HEAD: \`${params.priorHeadSha ?? 'unavailable'}\`
- Current HEAD: \`${params.currentHeadSha ?? 'unavailable'}\`
- Exact review range: \`${reviewRange}\`
- Prior review artifacts: \`${params.priorArtifactDir}\`

This scope overrides generic full-branch diff instructions below. When the exact range is
available, inspect \`${GIT_DIFF_COMMAND} --stat ${reviewRange}\` and \`${GIT_DIFF_COMMAND} ${reviewRange}\` instead of
\`main...HEAD\`. Recheck the prior findings and validate affected surfaces only. Expand beyond
that range only when the delta invalidates a prior assumption, and explain why in the report.

${guidance}`;
}

/** The delta-scoped COLD fallback's prompt: the lineage's delta and its earlier findings. */
export function deltaFallbackReviewScope(params: {
  reason: string;
  comparedRanges: string[];
  rangeDiffPath?: string;
  deltaUnavailable?: string;
  priorIssues: ReviewIssue[];
  round?: number;
  limit?: number;
}): string {
  const [first, second] = params.comparedRanges;
  const scope = params.rangeDiffPath
    ? `The branch was rebased since the last review. Review only the branch's own change at the two heads, as \`git range-diff ${first} ${second}\` compares them (saved at \`${params.rangeDiffPath}\`). In its output \`>\` marks a commit new since the review (inspect it with \`git show\`), \`!\` a rewritten commit with its patch difference, and \`=\` an unchanged one. Changes that came only from the base branch are out of scope.`
    : params.deltaUnavailable
      ? `The change since the last reviewed head is unavailable (${params.deltaUnavailable}). Review the branch's whole change \`${first}\`.`
      : `Review only the change since the last reviewed head: inspect \`${GIT_DIFF_COMMAND} --stat ${first}\` and \`${GIT_DIFF_COMMAND} ${first}\`.`;
  const findings = params.priorIssues.length
    ? params.priorIssues
        .map(
          (issue) => `- ${issue.file}${issue.line ? `:${issue.line}` : ''}: ${issue.description}`,
        )
        .join('\n')
    : '- none recorded';
  const guidance = reviewConvergenceGuidance(Math.max(2, params.round ?? 2), params.limit);
  return `## Delta-scoped review in a fresh session

The reviewer session that reviewed this work can't continue (${params.reason}). This fresh session continues the same review; it is not a new full-branch review.

${scope}

This scope overrides generic full-branch diff instructions below. Keep correctness checks on this delta, and expand beyond it only when the delta invalidates an earlier assumption; explain why in the report.

Earlier findings of this review, to recheck against the delta:
${findings}

${guidance}`;
}

/** Full-branch cold review range header paired with round-appropriate convergence guidance. */
export function coldReviewScope(params: {
  baseSha?: string | null;
  headSha?: string | null;
  diffPath?: string | null;
  round?: number;
  limit?: number;
}): string {
  const guidance = reviewConvergenceGuidance(params.round ?? 1, params.limit);
  const location = params.diffPath
    ? params.diffPath
    : `git (run \`git diff ${params.baseSha}..${params.headSha}\`; the patch exceeded the inline artifact size limit)`;
  return `## COLD review range\n\nReview the complete PR diff ${params.baseSha}..${params.headSha} in ${location}.\n\n${guidance}\n`;
}
