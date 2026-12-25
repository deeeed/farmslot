import type {
  BeforeAttemptAttestation,
  ClaimUntestableOverrideReceipt,
  DirectReviewPublication,
  FlowType,
  PRExecutionProfile,
  QaAfterReview,
  RecipeVisualJudgmentReceipt,
  ReviewQaDispatchSelection,
  Run,
  RunArtifactBundleRef,
  RunCreateParams,
  RunLane,
  RunOrigin,
  RunSkillsSourceOverride,
  RunStatus,
} from '@farmslot/protocol';

import type { WorkerTransportDefault } from '../worker-transport.js';

export interface ReviewPredecessorAdmission {
  runId: string;
  generation: number;
  reviewId: string;
}

export interface RunRecordOptions {
  /** Exact stopped review being superseded. Internal only, never accepted from RPC parameters. */
  reviewPredecessor?: ReviewPredecessorAdmission;
  dispatchRequest?: RunCreateParams;
  /** Trusted internal handoff only. Never copied from RPC parameters. */
  nativeOwnerPrincipalId?: string;
  createdByPrincipalId?: string;
  createdByPrincipalGeneration?: number;
  /**
   * Generation-zero native owner a live admin request delegated this static
   * review to. It becomes creator and native owner; the session is recorded
   * only as requester.
   */
  delegatedReviewOwner?: string;
  /**
   * When true, skip fire-and-forget persist so the caller can await a
   * durable write after related handoff work (e.g. queue stamp) completes.
   * Used by queue claim create so the Run file cannot land before the stamp.
   */
  deferBackgroundPersist?: boolean;
  priorQa?: Run['priorQa'];
  reviewQa?: ReviewQaDispatchSelection;
  workflowExecution?: PRExecutionProfile;
  qaAfterReview?: QaAfterReview;
  directReviewPublication?: DirectReviewPublication;
  /** Resolved per-run local Skills source override (validated in planRunCreation). */
  skillsSourceOverride?: RunSkillsSourceOverride;
  /** ADR-080 Part A: Gateway-verified origin native session stamped once at run.create. */
  origin?: RunOrigin;
  /** Operator default for a request that names no transport. Omitted leaves such a run in tmux. */
  transportDefault?: WorkerTransportDefault;
}

export interface RunRecordBuildOptions extends RunRecordOptions {
  /** Trusted provisional replan identity. This builder never registers or persists the record. */
  runId?: string;
}

export interface ListRunsFilter {
  status?: RunStatus;
  active?: boolean;
  limit?: number;
  flowType?: FlowType;
  project?: string;
  prNumber?: number;
  familyId?: string;
  lane?: RunLane;
  variant?: string | null;
  outcome?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  tags?: string[];
  sort?: 'newest' | 'oldest' | 'duration' | 'grade';
}

export interface SlotRunHistoryFilter {
  limit?: number;
  /**
   * Order for a reader: the slot's current run first, so a limit never drops it, then the latest
   * update. Ownership and cleanup reads keep creation order, which a later edit cannot change.
   */
  display?: { currentRunId?: string | null };
}

export interface RunPublicationMutation {
  prNumber: number;
  links: Run['links'];
  prPublications: Run['prPublications'];
  publishGate?: NonNullable<Run['engineState']>['publishGate'];
  decisions?: Run['decisions'];
}

export interface RetainedArtifactBackfill {
  taskFile: string;
  generation: number | undefined;
  manifestDigest: string;
  ref: RunArtifactBundleRef;
  missingData: string[];
}

export type RunEvidenceReceipt =
  | ClaimUntestableOverrideReceipt
  | RecipeVisualJudgmentReceipt
  | BeforeAttemptAttestation;

export const workerAdoptionAuthorization = Symbol('verified worker adoption');
export const unsentNativeReservationReleaseAuthorization = Symbol(
  'verified unsent native reservation release',
);
export const fallbackProfileSwitchAuthorization = Symbol(
  'verified provider fallback profile switch',
);

export class RetainedRunWriteConflict extends Error {}
