import type { AcceptanceStatusLedger, AcceptanceStatusSummary } from './acceptance.js';
import type { EvalRunDisplay } from './eval-run-display.js';
import type { EvalExperimentProjection } from './evals.js';
import type { RecipeQualityArtifact, RecipeQualitySignal } from './recipes.js';
import type {
  DiffStat,
  FamilyChangeLedger,
  FamilyObservabilityArtifact,
  FlowType,
  HumanGrade,
  RunDecision,
  RunLane,
  RunLink,
  RunMetrics,
  RunnerSessionUsage,
  RunStatus,
  RunStepStatus,
} from './runs.js';

/** A canonical accounting delta, attributed by the gateway, never allocated by a client. */
export interface FamilyUsageContribution {
  sessionId: string | null;
  runId: string;
  usage: RunnerSessionUsage;
}

export interface FamilyUsageInterval {
  startedAt: string | null;
  completedAt: string | null;
}

export interface FamilyUsageSession {
  id: string;
  runIds: string[];
  participations: FamilyUsageParticipation[];
  usage: RunnerSessionUsage;
}

export interface FamilyUsageParticipation {
  runId: string;
  flowType: FlowType;
  roles: string[];
  contextIds: string[];
}

export interface FamilyUsageRunCoverage {
  runId: string;
  receipts: number;
  tokenCaptures: number;
  costCaptures: number;
}

export interface FamilyUsageReviewRound {
  id: string;
  runId: string;
  reviewId: string;
  roundNumber: number;
  runner: string;
  model: string;
  review: FamilyUsageInterval;
  fixes: FamilyUsageInterval[];
  usage?: RunnerSessionUsage;
  usageOrigin: 'round-receipt' | 'associated-session' | 'unavailable';
  /** A reused conversation's final total cannot be charged to each participating round. */
  costScope: 'session-total' | 'shared-session' | 'unavailable';
}

/** Read-only projection of the shared accounting receipts. No client-side pricing or capture. */
export interface FamilyObservabilityUsage {
  sessions: FamilyUsageSession[];
  contributions: FamilyUsageContribution[];
  rounds: FamilyUsageReviewRound[];
  runCoverage: FamilyUsageRunCoverage[];
}

export interface FamilyLearningEntry {
  id: string;
  runId: string;
  stepName?: string | null;
  source: 'worker-learnings' | 'review' | 'retrospective' | 'family-scope' | 'step-output';
  title: string;
  summary: string;
  detail?: string;
  createdAt: string;
  severity: 'info' | 'warn' | 'error';
}

export interface FamilyScopeAssessment {
  originalFamilyScopeSummary?: string;
  currentTriggerSummary?: string;
  scopeVerdict?: string;
  notes?: string;
}

export interface FamilyRecipeProvenance {
  source: 'historical-run';
  status: 'resolved' | 'ambiguous';
  sourceRunId?: string;
  sourceFamilyId?: string;
  sourceTaskFile?: string;
  sourceArtifactPath?: string;
  sourceSlotId?: string | null;
  reason: string;
  candidateRunIds?: string[];
}

export interface FamilyObservabilityStep {
  runId: string;
  stepName: string;
  status: RunStepStatus;
  detail?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  artifacts: FamilyObservabilityArtifact[];
  learnings: FamilyLearningEntry[];
  missingData: string[];
}

export interface FamilyObservabilityRunSummary {
  runId: string;
  familyId: string;
  parentRunId?: string | null;
  flowType: FlowType;
  lane: RunLane;
  variant?: string | null;
  status: RunStatus;
  /** `isActiveListRun` for this run; summaries are trimmed, so clients cannot recompute it. */
  active?: boolean;
  project: string;
  ticketOrPr: string;
  /** Covered Jira key union, including operator additions. */
  linkedTicketRefs?: string[];
  branch: string | null;
  prNumber: number | null;
  summary: string | null;
  /** Operator-only identity of an eval trial. */
  evalDisplay?: EvalRunDisplay;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  slotId: string | null;
  workerReport: string | null;
  workerLearnings: string | null;
  recipeJson: string | null;
  recipeProvenance?: FamilyRecipeProvenance | null;
  recipeQualityArtifact: RecipeQualityArtifact | null;
  recipeQuality: RecipeQualitySignal;
  diffStat: DiffStat & { available: boolean };
  artifacts: FamilyObservabilityArtifact[];
  learnings: FamilyLearningEntry[];
  steps: FamilyObservabilityStep[];
  acceptanceCriteria: string[];
  /**
   * The run's acceptance ledger (ADR-060), when it wrote one. Retrospective and
   * comparison views read `proven / total` from it with
   * `summarizeAcceptanceStatus`, so criteria coverage is a count rather than prose.
   */
  acceptanceStatus?: AcceptanceStatusLedger | null;
  /**
   * Verdict tally for this run, already counted against the criteria the task
   * registered, so a consumer needs no second read of the task directory.
   */
  acceptanceSummary?: AcceptanceStatusSummary | null;
  /** ADR-062 shared model projection; report presence is not proof of a claim. */
  evidenceReview?: { reportAvailable: boolean; errors: string[]; warnings: string[] };
  ciChecks: Array<{ name: string; status: string; conclusion: string | null }>;
  review: {
    verdict: string | null;
    summary: string | null;
    issues: Array<{ file: string; line?: number; description: string }>;
  };
  familyScope: FamilyScopeAssessment | null;
  humanGrade?: HumanGrade;
  proofTargets?: { id: string; target: string }[];
  decisions?: RunDecision[];
  metrics?: RunMetrics;
  /** External links resolved at engine time (e.g. Jira, PR). Mirrors {@link Run.links} so retro-style UIs can linkify ticket/PR refs without a second `run.get`. */
  links?: RunLink[];
  missingData: string[];
}

export interface RelatedRunSummary {
  runId: string;
  familyId: string;
  flowType: FlowType;
  status: RunStatus;
  project: string;
  ticketOrPr: string;
  branch: string | null;
  prNumber: number | null;
  summary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FamilyObservabilityTokenRunPoint {
  runId: string;
  label: string;
  flowType: FlowType;
  lane: RunLane;
  status: RunStatus;
  createdAt: string;
  model: string | null;
  runner: string | null;
  workerTokens: number;
  reviewTokens: number;
  /** Stateless/API helper spend, included in stepTokens. */
  helperTokens?: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheCreation: number;
  /** Worker, review and helper tokens attributed to this run (excludes sibling fix-loops). */
  stepTokens: number;
  stepCostEstimate: number | null;
  cumulativeTokens: number;
  cumulativeCostEstimate: number | null;
  /** Tokens added at this step vs the previous chronological run. */
  deltaTokens: number;
  deltaCostEstimate: number | null;
  hasMetrics: boolean;
}

export interface FamilyObservabilityTokenModelBreakdown {
  model: string;
  runCount: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
  costEstimate: number | null;
}

/** Canonical family token rollup across all sessions, deduplicated across runs. */
export interface FamilyObservabilityTokenSummary {
  familyTotalTokens: number;
  familyTotalCostEstimate: number | null;
  runsWithMetrics: number;
  runsMissingMetrics: number;
  missingRunIds: string[];
  runPoints: FamilyObservabilityTokenRunPoint[];
  milestoneRunPoints: FamilyObservabilityTokenRunPoint[];
  byModel: FamilyObservabilityTokenModelBreakdown[];
}

export interface FamilyObservabilitySnapshot {
  familyId: string;
  familyRootTicketOrPr: string;
  project: string;
  generatedAt: string;
  /** Absent for a reference-only family: it has eval references but no runs yet. */
  latestRunId?: string;
  latestPrNumber: number | null;
  workflowState: 'active' | 'complete' | 'failed' | 'unjudged';
  familyRunCount: number;
  activeRunCount: number;
  summary: string;
  diffStat: DiffStat & { available: boolean; runId?: string };
  familyChangeLedger?: FamilyChangeLedger;
  evidence: FamilyObservabilityArtifact[];
  recipeQuality: RecipeQualitySignal;
  learnings: FamilyLearningEntry[];
  runs: FamilyObservabilityRunSummary[];
  experiments?: EvalExperimentProjection[];
  tokenSummary?: FamilyObservabilityTokenSummary;
  usage?: FamilyObservabilityUsage;
  /** Other runs that share the same ticket or GitHub PR number but live in a different family (prior attempts, separate lineages). */
  relatedByTicket: RelatedRunSummary[];
  missingData: string[];
}

export interface FamilyReportContent {
  summary: string;
  evidenceHighlights: string[];
  recipeAssessment: string;
  learnings: string[];
  unresolvedGaps: string[];
}

export interface FamilyReport {
  generatedAt: string;
  status: 'generated' | 'fallback';
  provider: string;
  model: string;
  error?: string;
  usage?: {
    provider: string;
    model: string;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    durationMs: number;
  };
  content: FamilyReportContent;
}

// Family contracts collect readiness, artifact, and change-ledger projections.
export type {
  FamilyArtifactBucketSummary,
  FamilyArtifactFootprint,
  FamilyChangeLedger,
  FamilyChangeLedgerEntry,
  FamilyChangeLedgerSummary,
  FamilyDiffKind,
  FamilyDiffProvenance,
  FamilyDiffProvenanceSource,
  FamilyInputCommitMetadata,
  FamilyObservabilityArtifact,
  FamilyReviewSignalSummary,
  RunFamilyCompletionState,
  RunFamilyReadinessSummary,
  RunListSummaryMeta,
  RunProjectAnalyticsSummary,
  RunSelfLearningBlockReason,
  RunSelfLearningEligibility,
  RunSelfLearningEligibilityState,
  RunSelfLearningMissingSignal,
} from './runs.js';
export {
  isFamilyDiffProvenance,
  RUN_SELF_LEARNING_BLOCK_REASONS,
  RUN_SELF_LEARNING_MISSING_SIGNALS,
} from './runs.js';
