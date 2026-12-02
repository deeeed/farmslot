import {
  decisionArtifactBundleRef,
  type Run,
  type RunDecision,
  type RunGetResult,
  type RunRecipeRunsForRunResult,
  type TaskProgressResult,
} from '@farmslot/protocol';
import { type GatewayResourceCache, type ResourceQuery } from '@farmslot/protocol/client-cache';
import { pendingOutputReview } from '@farmslot/review-dispatch';

import {
  acceptanceEvidenceHref,
  explicitRecipeRunId,
  recordedEvidenceQuery,
} from '../../lib/acceptance-evidence';
import {
  type ArtifactManifestEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import { openHumanGateDecision } from '../../lib/gate-review';
import {
  type SlotWorkspaceGateSummary,
  summarizeSlotWorkspaceDecision,
  summarizeSlotWorkspaceGates,
} from '../../lib/slot-workspace';
import {
  selectPrimaryWorkspaceDecision,
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
  workspaceDecisionKind,
} from '../../lib/workspace-decisions';

export type RunEvidenceSource = Pick<
  NonNullable<RunGetResult['run']>,
  'id' | 'decisions' | 'output'
> & {
  artifactBundle?: NonNullable<RunGetResult['run']>['artifactBundle'];
};

export type RunEvidencePin =
  | { status: 'default' }
  | {
      status: 'decision';
      decision: RunDecision;
      evidenceSnapshotHash?: string;
      bundleDigest?: string;
    }
  | { status: 'run-output'; bundleDigest: string }
  | { status: 'unavailable'; reason: string };

export function normalizeEvidenceBundleDigest(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  if (!trimmed) return undefined;
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

function decisionSnapshotInfo(
  decision: RunDecision,
  run: Pick<RunEvidenceSource, 'output'>,
): { evidenceSnapshotHash?: string; bundleDigest?: string } {
  const bundleDigest = normalizeEvidenceBundleDigest(
    decisionArtifactBundleRef(run, decision.payload)?.bundleDigest,
  );
  if (decision.payload?.kind === 'ready') {
    return {
      evidenceSnapshotHash: decision.payload.prPackage?.packageHash,
      bundleDigest,
    };
  }
  if (decision.payload?.kind === 'output-review') {
    return {
      evidenceSnapshotHash: decision.payload.manifestDigest,
      bundleDigest,
    };
  }
  return bundleDigest ? { bundleDigest } : {};
}

/**
 * Resolve explicit `decisionId` and/or `bundleDigest` route pins against the loaded run.
 * Missing or conflicting pins return `{ status: 'unavailable' }` so callers never silently
 * fall back to a newer pending review or latest capture.
 */
export function resolveRunEvidencePin(
  run: RunEvidenceSource | null | undefined,
  requestedDecisionId?: string | null,
  requestedBundleDigest?: string | null,
): RunEvidencePin {
  const decisionId = requestedDecisionId?.trim() || undefined;
  const bundleDigest = normalizeEvidenceBundleDigest(requestedBundleDigest);
  if (!decisionId && !bundleDigest) return { status: 'default' };
  if (!run) return { status: 'default' };

  const pending = run.decisions.find((candidate) => !candidate.resolvedAt);

  if (decisionId) {
    const decision = run.decisions.find((candidate) => candidate.id === decisionId);
    if (!decision || (!decision.resolvedAt && decision !== pending)) {
      return {
        status: 'unavailable',
        reason: 'The pinned decision in this link is unavailable on this run.',
      };
    }
    const info = decisionSnapshotInfo(decision, run);
    if (bundleDigest && info.bundleDigest !== bundleDigest) {
      return {
        status: 'unavailable',
        reason: 'The pinned evidence bundle does not match this decision.',
      };
    }
    return {
      status: 'decision',
      decision,
      ...(info.evidenceSnapshotHash ? { evidenceSnapshotHash: info.evidenceSnapshotHash } : {}),
      ...(bundleDigest || info.bundleDigest
        ? { bundleDigest: bundleDigest ?? info.bundleDigest }
        : {}),
    };
  }

  for (let i = run.decisions.length - 1; i >= 0; i -= 1) {
    const decision = run.decisions[i]!;
    if (!decision.resolvedAt && decision !== pending) continue;
    const info = decisionSnapshotInfo(decision, run);
    if (info.bundleDigest !== bundleDigest) continue;
    if (
      decision.payload?.kind === 'ready' ||
      decision.payload?.kind === 'output-review' ||
      decision.payload?.kind === 'review'
    ) {
      return {
        status: 'decision',
        decision,
        ...(info.evidenceSnapshotHash ? { evidenceSnapshotHash: info.evidenceSnapshotHash } : {}),
        bundleDigest,
      };
    }
  }
  if (
    normalizeEvidenceBundleDigest(run.output?.artifactBundle?.bundleDigest) === bundleDigest ||
    normalizeEvidenceBundleDigest(run.artifactBundle?.bundleDigest) === bundleDigest
  ) {
    return { status: 'run-output', bundleDigest: bundleDigest! };
  }
  return {
    status: 'unavailable',
    reason: 'The pinned evidence bundle in this link is no longer available on this run.',
  };
}

/**
 * True when an explicit pin refers to a historical or non-current snapshot (so callers
 * must suppress current `run.output` cards/manifests instead of mixing snapshots).
 */
export function isPinnedHistoricalEvidence(
  run: Pick<RunEvidenceSource, 'output'> | null | undefined,
  pin: RunEvidencePin,
): boolean {
  if (pin.status === 'default' || pin.status === 'unavailable') return false;
  const currentOutputBundle = normalizeEvidenceBundleDigest(
    run?.output?.artifactBundle?.bundleDigest,
  );
  if (pin.bundleDigest && currentOutputBundle && pin.bundleDigest !== currentOutputBundle) {
    return true;
  }
  if (pin.status === 'decision' && Boolean(pin.decision.resolvedAt)) {
    return true;
  }
  return false;
}

export interface PinnedRunEvidenceDisplay {
  pinnedActive: boolean;
  resolvedBundleDigest?: string;
  unavailableReason: string | null;
  awaitingReport: boolean;
  manifest: ArtifactManifestEntry[] | undefined;
}

/**
 * Resolve pinned-snapshot display state for Companion's Run Evidence screen.
 * Requires a validated `bundleDigest` (`pin.bundleDigest ?? recordedEvidence.report.artifactBundle.bundleDigest`)
 * before rendering pinned decision previews in `RunReviewWorkspaceSummary`, waiting while loading
 * and failing closed if no retained bundle exists.
 */
export function resolvePinnedRunEvidenceDisplay(input: {
  pin: RunEvidencePin;
  recordedEvidence?: {
    report?: {
      artifactBundle?: { bundleDigest?: string | null } | null;
      artifactManifest: readonly ArtifactManifestEntry[];
    } | null;
  } | null;
  recipeLoaded: boolean;
  recipeError?: boolean;
}): PinnedRunEvidenceDisplay {
  const { pin, recordedEvidence, recipeLoaded, recipeError } = input;
  if (pin.status === 'default') {
    return {
      pinnedActive: false,
      unavailableReason: null,
      awaitingReport: false,
      manifest: undefined,
    };
  }
  if (pin.status === 'unavailable') {
    return {
      pinnedActive: false,
      unavailableReason: pin.reason,
      awaitingReport: false,
      manifest: undefined,
    };
  }

  const pinnedBundleDigest = pin.bundleDigest;
  const loadedReportBundleDigest = normalizeEvidenceBundleDigest(
    recordedEvidence?.report?.artifactBundle?.bundleDigest,
  );
  if (
    pinnedBundleDigest &&
    loadedReportBundleDigest &&
    loadedReportBundleDigest !== pinnedBundleDigest
  ) {
    return {
      pinnedActive: true,
      unavailableReason: 'The loaded evidence snapshot does not match the pinned bundle.',
      awaitingReport: false,
      manifest: undefined,
    };
  }

  const resolvedBundleDigest = pinnedBundleDigest ?? loadedReportBundleDigest;
  const isReadyDecision = pin.status === 'decision' && pin.decision.payload?.kind === 'ready';

  if (!resolvedBundleDigest) {
    if (!recipeLoaded && !recipeError) {
      return {
        pinnedActive: true,
        unavailableReason: null,
        awaitingReport: true,
        manifest: [],
      };
    }
    return {
      pinnedActive: true,
      unavailableReason: 'The pinned evidence snapshot has no retained artifact bundle.',
      awaitingReport: false,
      manifest: undefined,
    };
  }

  if (!isReadyDecision && !recordedEvidence?.report && !recipeError) {
    return {
      pinnedActive: true,
      resolvedBundleDigest,
      unavailableReason: null,
      awaitingReport: true,
      manifest: [],
    };
  }

  const raw =
    isReadyDecision && pin.decision.payload?.kind === 'ready'
      ? (pin.decision.payload.prPackage?.evidenceManifest ??
        pin.decision.payload.artifactManifest ??
        recordedEvidence?.report?.artifactManifest ??
        [])
      : (recordedEvidence?.report?.artifactManifest ?? []);

  return {
    pinnedActive: true,
    resolvedBundleDigest,
    unavailableReason: null,
    awaitingReport: false,
    manifest: raw.map((entry) => {
      const existingDigest = 'bundleDigest' in entry ? entry.bundleDigest : undefined;
      return {
        ...entry,
        recipeRunId: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
        bundleDigest: existingDigest ?? resolvedBundleDigest,
      };
    }),
  };
}

/** Bind the retained read to the requested decision/bundle snapshot (or pending output review). */
export function runEvidenceQuery(
  runId: string,
  run: RunEvidenceSource | null,
  requestedRecipeRunId: string | null,
  requestedDecisionId?: string | null,
  requestedBundleDigest?: string | null,
) {
  if (!runId || run?.id !== runId) return undefined;
  const pin = resolveRunEvidencePin(run, requestedDecisionId, requestedBundleDigest);
  if (pin.status === 'unavailable') return undefined;
  const recipeRunId = explicitRecipeRunId(requestedRecipeRunId);
  if (pin.status === 'decision') {
    return recordedEvidenceQuery(
      runId,
      { id: pin.decision.id, evidenceSnapshotHash: pin.evidenceSnapshotHash },
      recipeRunId,
      pin.bundleDigest,
    );
  }
  if (pin.status === 'run-output') {
    return recordedEvidenceQuery(runId, undefined, recipeRunId, pin.bundleDigest);
  }
  const review = pendingOutputReview(run);
  return recordedEvidenceQuery(
    runId,
    review ? { id: review.id, evidenceSnapshotHash: review.payload.manifestDigest } : undefined,
    recipeRunId,
  );
}

/**
 * Where a criterion's Review evidence opens from this screen. The viewer reads the same
 * evidence as {@link runEvidenceQuery}: when a historical decision or bundle is pinned,
 * carry that exact snapshot; otherwise with an output review pending, its snapshot.
 */
export function runAcceptanceEvidenceHref(
  run: Pick<RunEvidenceSource, 'id' | 'decisions' | 'output'>,
  criterionId: string,
  path: string,
  selectedRecipeRunId: string | null,
  requestedRecipeRunId: string | null,
  requestedDecisionId?: string | null,
  requestedBundleDigest?: string | null,
) {
  const pin = resolveRunEvidencePin(run, requestedDecisionId, requestedBundleDigest);
  if (pin.status === 'decision') {
    const base = acceptanceEvidenceHref(
      run.id,
      criterionId,
      path,
      undefined,
      pin.decision.id,
      explicitRecipeRunId(requestedRecipeRunId),
    );
    return {
      ...base,
      params: {
        ...base.params,
        ...(pin.bundleDigest ? { bundleDigest: pin.bundleDigest } : {}),
      },
    };
  }
  if (pin.status === 'run-output') {
    const base = acceptanceEvidenceHref(run.id, criterionId, path, selectedRecipeRunId);
    return {
      ...base,
      params: {
        ...base.params,
        bundleDigest: pin.bundleDigest,
      },
    };
  }
  const review = pendingOutputReview(run);
  return review
    ? acceptanceEvidenceHref(
        run.id,
        criterionId,
        path,
        undefined,
        review.id,
        explicitRecipeRunId(requestedRecipeRunId),
      )
    : acceptanceEvidenceHref(run.id, criterionId, path, selectedRecipeRunId);
}

interface EvidenceInvocation {
  cache: GatewayResourceCache | undefined;
  currentCache: GatewayResourceCache | undefined;
  contextCurrent: boolean;
  recipeQuery: ResourceQuery<RunRecipeRunsForRunResult> | undefined;
  progressQuery: ResourceQuery<TaskProgressResult> | undefined;
  evidence: RunRecipeRunsForRunResult | undefined;
}

/** Re-read at invocation: a render's ready status cannot authorize a later tap. */
export function assertRunEvidenceReady(input: EvidenceInvocation): void {
  const { cache, currentCache, contextCurrent, recipeQuery, progressQuery, evidence } = input;
  if (!contextCurrent || !cache || cache !== currentCache)
    throw new Error('The review context changed. Open the current evidence before acting.');
  if (!progressQuery || cache.read(progressQuery).status !== 'ready')
    throw new Error('Wait for current acceptance data before acting.');
  const observed = recipeQuery ? cache.read(recipeQuery) : undefined;
  if (observed?.status !== 'ready' || observed.data !== evidence)
    throw new Error('Wait for current evidence before acting.');
}

export interface PinnedWorkspaceGateDecisions {
  primaryDecision: RunDecision | null;
  readyDecision: RunDecision | null;
  reviewGateDecision: RunDecision | null;
  retroDecision: RunDecision | null;
  workspaceGates: SlotWorkspaceGateSummary[];
  openGate: RunDecision | null;
}

/**
 * Bind Companion Gate shortcuts and embedded gate cards to an explicit snapshot pin so opening a
 * saved gate never exposes a newer pending gate on the same run, and bundle-only or unavailable
 * pins hide Gate shortcuts altogether.
 */
export function resolvePinnedWorkspaceGateDecisions(
  run: Run | null | undefined,
  pin: RunEvidencePin,
  hasExplicitPin: boolean,
): PinnedWorkspaceGateDecisions {
  if (!hasExplicitPin) {
    return {
      primaryDecision: selectPrimaryWorkspaceDecision(run),
      readyDecision: selectReadyWorkspaceDecision(run),
      reviewGateDecision: selectReviewGateWorkspaceDecision(run),
      retroDecision: selectRetrospectiveWorkspaceDecision(run),
      workspaceGates: run ? summarizeSlotWorkspaceGates(run) : [],
      openGate: run ? openHumanGateDecision(run) : null,
    };
  }
  if (!run || pin.status !== 'decision') {
    return {
      primaryDecision: null,
      readyDecision: null,
      reviewGateDecision: null,
      retroDecision: null,
      workspaceGates: [],
      openGate: null,
    };
  }
  const decision = pin.decision;
  const kind = workspaceDecisionKind(decision);
  const summary = summarizeSlotWorkspaceDecision(run, decision);
  const openGate = !decision.resolvedAt
    ? openHumanGateDecision({ ...run, decisions: [decision] })
    : null;
  return {
    primaryDecision: decision,
    readyDecision: kind === 'ready' ? decision : null,
    reviewGateDecision: kind === 'review' ? decision : null,
    retroDecision: kind === 'retrospective' ? decision : null,
    workspaceGates: summary ? [summary] : [],
    openGate,
  };
}
