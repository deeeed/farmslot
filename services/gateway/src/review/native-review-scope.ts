import type { ReviewDiffSnapshot, ReviewIssue } from '@farmslot/protocol';
import { reviewArtifactDir } from '@farmslot/review-dispatch';

import {
  coldReviewScope,
  continuationReviewScope,
  deltaFallbackReviewScope,
} from './convergence-guidance.js';
import { interdiffReviewScope } from './interdiff.js';

export function buildNativeReviewScopePrefix(params: {
  taskDir: string;
  snapshot: ReviewDiffSnapshot;
  policyRound?: number;
  workingTreeNote: string;
  retained?: {
    lastReviewedHeadSha: string | null;
    taskDir: string;
    lastLoopNumber: number;
    artifactScope?: string | null;
  } | null;
  fallback?: { detail: string } | null;
  comparedRanges?: string[];
  rangeDiffPath?: string;
  deltaUnavailable?: string;
  priorIssues: readonly ReviewIssue[];
  evalProofOutput?: string | null;
  isEvalExperiment: boolean;
}): string {
  const { taskDir, snapshot, policyRound, workingTreeNote, retained, fallback } = params;
  if (retained) {
    const scope = snapshot.interdiff
      ? interdiffReviewScope(
          snapshot.interdiff,
          `${taskDir}/${params.rangeDiffPath}`,
          params.priorIssues,
          'warm',
          policyRound,
        )
      : continuationReviewScope({
          priorHeadSha: retained.lastReviewedHeadSha,
          currentHeadSha: snapshot.headSha ?? null,
          priorArtifactDir: `${retained.taskDir}/${reviewArtifactDir(retained.lastLoopNumber, retained.artifactScope)}`,
          round: policyRound,
        });
    return scope + workingTreeNote;
  }
  if (fallback) {
    const scope = snapshot.interdiff
      ? interdiffReviewScope(
          snapshot.interdiff,
          params.rangeDiffPath
            ? `${taskDir}/${params.rangeDiffPath}`
            : snapshot.diffPath
              ? `${taskDir}/${snapshot.diffPath}`
              : `git diff ${snapshot.baseSha}..${snapshot.headSha}`,
          params.priorIssues,
          'cold',
          policyRound,
        )
      : deltaFallbackReviewScope({
          reason: fallback.detail,
          comparedRanges: params.comparedRanges!,
          rangeDiffPath: params.rangeDiffPath && `${taskDir}/${params.rangeDiffPath}`,
          deltaUnavailable: params.deltaUnavailable,
          priorIssues: [...params.priorIssues],
          round: policyRound,
        });
    return scope + workingTreeNote;
  }
  if (params.evalProofOutput !== undefined && params.evalProofOutput !== null) {
    return `Judge the frozen proof output below against every ordered AC. The implementation is supplied input, not the worker's contribution. Read its exact QA base..head context and the recorded evidence files under ${taskDir}. Judge recipe quality, evidence fit, failures, missing coverage and each AC. Read recorded CI/receipts only. Never run tests, builds, recipes, installs or probes, and never request a product fix or worker retry.\n\nFrozen proof package:\n${params.evalProofOutput}\n\n`;
  }
  if (params.isEvalExperiment) {
    return snapshot.diffPath
      ? `Review the frozen first-output patch in ${taskDir}/${snapshot.diffPath}, including its uncommitted and untracked source.\n\n`
      : `Review the frozen first-output range ${snapshot.baseSha}..${snapshot.headSha} in git, including its uncommitted and untracked source.\n\n`;
  }
  return coldReviewScope({
    baseSha: snapshot.baseSha,
    headSha: snapshot.headSha,
    diffPath: snapshot.diffPath ? `${taskDir}/${snapshot.diffPath}` : null,
    round: policyRound,
  });
}
