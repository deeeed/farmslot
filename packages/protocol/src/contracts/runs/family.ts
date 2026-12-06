import type { DiffStat } from './artifacts.js';
import type { FlowType, RunLane } from './flows.js';
import { isReviewMode, type ReviewMode } from './review-policy.js';

export type RunFamilyCompletionState = 'active' | 'complete' | 'failed' | 'mixed';
export type RunSelfLearningEligibilityState = 'eligible' | 'blocked' | 'unknown';

export const RUN_SELF_LEARNING_MISSING_SIGNALS = [
  'missing-evidence-signal',
  'missing-learnings-signal',
  'missing-recipe-signal',
  'missing-diff-signal',
] as const;
export type RunSelfLearningMissingSignal = (typeof RUN_SELF_LEARNING_MISSING_SIGNALS)[number];

export const RUN_SELF_LEARNING_BLOCK_REASONS = [
  'active-runs',
  'pending-decisions',
  'no-successful-run',
] as const;
export type RunSelfLearningBlockReason = (typeof RUN_SELF_LEARNING_BLOCK_REASONS)[number];

export interface RunSelfLearningEligibility {
  state: RunSelfLearningEligibilityState;
  reasons: RunSelfLearningBlockReason[];
  missingSignals: RunSelfLearningMissingSignal[];
}

export interface RunFamilyReadinessSummary {
  familyId: string;
  familyRootTicketOrPr: string;
  project: string;
  latestRunId: string;
  latestRunAt: string;
  runCount: number;
  terminalRunCount: number;
  activeRunCount: number;
  failedRunCount: number;
  completionPercent: number;
  completionState: RunFamilyCompletionState;
  eligibility: RunSelfLearningEligibility;
}

export interface RunProjectAnalyticsSummary {
  project: string;
  familyCount: number;
  runCount: number;
  activeFamilyCount: number;
  completedFamilyCount: number;
  eligibleFamilyCount: number;
  blockedFamilyCount: number;
  unknownFamilyCount: number;
  latestRunAt: string;
}

export interface RunListSummaryMeta {
  /** First PR summaries describe only the runs returned in this run.list response after filters, sorting, and limit. */
  scope: 'returned-runs';
  /** Number of returned runs used to compute family/project summaries. */
  summaryRunCount: number;
  /** Matching run count before run.list limit truncation; mirrors RunListResult.totalCount. */
  totalCount: number;
  /** True when the returned-run summary is a partial view of the matching result set. */
  isTruncated: boolean;
}

export type FamilyDiffProvenanceSource = 'artifact' | 'legacy-step-output' | 'unavailable';

export type FamilyDiffKind = 'contribution' | 'review-input' | 'legacy' | 'iteration';

export interface FamilyDiffProvenance {
  /** Intake inventory is the current PR contribution; correctness scope is pinned separately. */
  reviewInputScope?: 'contribution';
  source: FamilyDiffProvenanceSource;
  available: boolean;
  files: number;
  additions: number;
  deletions: number;
  partialStat?: DiffStat;
  kind: FamilyDiffKind;
  filter?: 'source-code';
  artifactPath?: string;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  capturedAt?: string;
  configSource?: 'project' | 'gateway-default';
  configFallbackReason?: string;
  configFallbackError?: string;
  missingReason?: string;
  error?: string;
  repository?: string;
  prNumber?: number;
  reviewMode?: ReviewMode;
}

const FAMILY_DIFF_PROVENANCE_SOURCES: ReadonlySet<unknown> = new Set([
  'artifact',
  'legacy-step-output',
  'unavailable',
]);

const FAMILY_DIFF_KINDS: ReadonlySet<unknown> = new Set([
  'contribution',
  'review-input',
  'legacy',
  'iteration',
]);

const FAMILY_DIFF_OPTIONAL_STRING_FIELDS = [
  'artifactPath',
  'baseRef',
  'baseSha',
  'headRef',
  'headSha',
  'capturedAt',
  'configFallbackReason',
  'configFallbackError',
  'missingReason',
  'error',
  'repository',
] as const;

function isNonNegativeFiniteCount(candidate: unknown): candidate is number {
  return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0;
}

function isOptionalDiffStat(partial: unknown): boolean {
  if (partial == null) return true;
  if (typeof partial !== 'object') return false;
  const stat = partial as Record<string, unknown>;
  return (
    isNonNegativeFiniteCount(stat.files) &&
    isNonNegativeFiniteCount(stat.additions) &&
    isNonNegativeFiniteCount(stat.deletions)
  );
}

function hasValidOptionalFamilyDiffFields(rec: Record<string, unknown>): boolean {
  for (const key of FAMILY_DIFF_OPTIONAL_STRING_FIELDS) {
    const field = rec[key];
    if (field != null && typeof field !== 'string') return false;
  }
  if (rec.reviewMode != null && !isReviewMode(rec.reviewMode)) return false;
  if (rec.reviewInputScope != null && rec.reviewInputScope !== 'contribution') return false;
  if (rec.prNumber != null && !isNonNegativeFiniteCount(rec.prNumber)) return false;
  return true;
}

export function isFamilyDiffProvenance(value: unknown): value is FamilyDiffProvenance {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (rec.available === true && rec.missingReason != null) return false;
  if (rec.source === 'unavailable' && rec.available !== false) return false;
  if (!FAMILY_DIFF_PROVENANCE_SOURCES.has(rec.source)) return false;
  if (!FAMILY_DIFF_KINDS.has(rec.kind)) return false;
  if (typeof rec.available !== 'boolean') return false;
  if (
    !isNonNegativeFiniteCount(rec.files) ||
    !isNonNegativeFiniteCount(rec.additions) ||
    !isNonNegativeFiniteCount(rec.deletions)
  ) {
    return false;
  }
  return isOptionalDiffStat(rec.partialStat) && hasValidOptionalFamilyDiffFields(rec);
}

export interface FamilyInputCommitMetadata {
  /** Intake inventory is the current PR contribution; correctness scope is pinned separately. */
  reviewInputScope?: 'contribution';
  repository?: string;
  prNumber?: number;
  baseRef?: string;
  baseSha?: string;
  headRef?: string;
  headSha?: string;
  reviewMode?: ReviewMode;
  capturedAt: string;
  source: 'github-pr' | 'local-git' | 'unavailable';
  missingReason?: string;
  error?: string;
}

export interface FamilyReviewSignalSummary {
  total: number;
  real: number;
  fixed: number;
  botAddressed: number;
  humanReviewersRequestingChanges: number;
  humanCommentsAddressed: number;
  unknownSource: number;
}

export interface FamilyArtifactBucketSummary {
  key: string;
  count: number;
  bytes: number;
}

export interface FamilyArtifactFootprint {
  count: number;
  bytes: number;
  byPurpose: FamilyArtifactBucketSummary[];
  bySource: FamilyArtifactBucketSummary[];
  byExtension: FamilyArtifactBucketSummary[];
}

export interface FamilyObservabilityArtifact {
  runId: string;
  familyId: string;
  sourceRunId?: string;
  sourceFamilyId?: string;
  stepName?: string | null;
  path: string;
  purpose: string;
  sha256?: string;
  sizeBytes?: number;
  maxFps?: number;
  timelinePath?: string;
  timelineUnavailableReason?: string;
  source:
    | 'artifact-manifest'
    | 'step-output'
    | 'task-artifact'
    | 'task-input'
    | 'inherited-context'
    | 'recovered-provenance';
}

export interface FamilyChangeLedgerEntry {
  runId: string;
  familyId: string;
  parentRunId?: string | null;
  familyRootTicketOrPr: string;
  lane: RunLane;
  variant?: string | null;
  flowType: FlowType;
  project: string;
  ticketOrPr: string;
  branch: string | null;
  prNumber: number | null;
  createdAt: string;
  completedAt?: string;
  changeKind: 'contribution' | 'review-input' | 'follow-up' | 'legacy' | 'none';
  contributionDiff: FamilyDiffProvenance;
  /** Code delta produced during this run only (dispatch HEAD → complete HEAD). */
  iterationDiff?: FamilyDiffProvenance;
  inputDiff?: FamilyDiffProvenance;
  legacyDiffFallback?: FamilyDiffProvenance;
  inputCommit?: FamilyInputCommitMetadata;
  reviewSignals?: FamilyReviewSignalSummary;
  artifactFootprint: FamilyArtifactFootprint;
  taskInputArtifacts: FamilyObservabilityArtifact[];
  missingData: string[];
}

export interface FamilyChangeLedgerSummary {
  /** Runs with any captured contribution or reviewed-input diff. A run counts once even when both kinds are present. */
  runsWithDiff: number;
  /** Runs with neither contribution diff nor reviewed-input provenance; explicit empty/unavailable review input is counted in review-input buckets instead. */
  runsMissingDiff: number;
  /** Runs with available contribution diff stats, including oversized diffs with partial numstat totals. */
  runsWithContributionDiff: number;
  runsWithReviewInputDiff: number;
  runsWithEmptyReviewInputDiff: number;
  runsWithUnavailableReviewInputDiff: number;
  totalContributionFiles: number;
  totalContributionAdditions: number;
  totalContributionDeletions: number;
  reviewRounds: number;
  bugbotFindingsAddressed: number;
  humanReviewersRequestingChanges: number;
  humanCommentsAddressed: number;
  artifactFootprint: FamilyArtifactFootprint;
}

export interface FamilyChangeLedger {
  summary: FamilyChangeLedgerSummary;
  entries: FamilyChangeLedgerEntry[];
}
