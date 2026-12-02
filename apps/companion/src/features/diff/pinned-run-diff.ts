import type { RunDecision } from '@farmslot/protocol';

import {
  type ArtifactManifestEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
} from '../../lib/artifact-url';
import {
  artifactFilterParamForWorkspaceNav,
  recipeWorkspaceParam,
  shouldPreserveArtifactForRecipeContext,
  targetWorkspaceRouteContextParams,
  type WorkspaceRouteContext,
} from '../../lib/workspace-navigation';
import {
  normalizeEvidenceBundleDigest,
  resolveRunEvidencePin,
  type RunEvidencePin,
  type RunEvidenceSource,
} from '../run-detail/run-evidence';

export interface RunDiffPinContext {
  pin: RunEvidencePin;
  pinnedActive: boolean;
  pinnedBundleDigest?: string;
  /**
   * Explicit gate decision whose verified `reviewSnapshot.diffPath` / `diffHash` should be read.
   * - `undefined`: unpinned default (let `useGateDiffContent(run)` select any open gate).
   * - `RunDecision`: exact pinned `ready` decision (open or resolved) so saved publication packages
   *   load and verify their exact `reviewSnapshot.diffPath` against `diffHash`.
   * - `null`: do NOT use `useGateDiffContent`.
   */
  gateDiffDecision: RunDecision | null | undefined;
  allowOpenGateDiff: boolean;
  allowLiveWorkspaceDiff: boolean;
  pinnedManifest: ArtifactManifestEntry[] | null;
  loading: boolean;
  unavailableReason: string | null;
}

function stampPinnedTaskRelative(
  entries: readonly ArtifactManifestEntry[],
  bundleDigest?: string,
): ArtifactManifestEntry[] {
  return entries.map((entry) => ({
    ...entry,
    recipeRunId: CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
    ...(bundleDigest && !entry.bundleDigest ? { bundleDigest } : {}),
  }));
}

export interface PinnedDiffRecordedEvidence {
  report?: {
    artifactBundle?: { bundleDigest?: string | null } | null;
    artifactManifest: readonly ArtifactManifestEntry[];
  } | null;
}

/**
 * Resolve pinned-snapshot rules for Companion's Run Diff screen.
 * When a `decisionId` or `bundleDigest` pin is present:
 * - While `run` has not loaded yet, stay in a loading pinned state so no unpinned diff fetch runs.
 * - Never fall back to live slot workspace diff (`allowLiveWorkspaceDiff === false`).
 * - For `ready` decisions (open OR resolved), bind `gateDiffDecision` to that exact decision so
 *   `reviewSnapshot.diffPath` is loaded and verified against `diffHash` from the pinned bundle.
 * - Never fall back to `run.output.artifactManifest`; read strictly from the pinned decision's
 *   manifest or the pinned gateway `recordedEvidence.report.artifactManifest` with task-relative
 *   `recipeRunId=current-artifacts`.
 */
export function resolveRunDiffPinContext(input: {
  run: RunEvidenceSource | null | undefined;
  requestedDecisionId?: string | null;
  requestedBundleDigest?: string | null;
  recordedEvidence?: PinnedDiffRecordedEvidence | null;
  recipeLoaded: boolean;
  recipeError?: string | null;
}): RunDiffPinContext {
  const hasExplicitPin = Boolean(
    input.requestedDecisionId?.trim() || input.requestedBundleDigest?.trim(),
  );
  if (!input.run && hasExplicitPin) {
    return {
      pin: { status: 'default' },
      pinnedActive: true,
      gateDiffDecision: null,
      allowOpenGateDiff: false,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: true,
      unavailableReason: null,
    };
  }
  const pin = resolveRunEvidencePin(
    input.run,
    input.requestedDecisionId,
    input.requestedBundleDigest,
  );
  if (pin.status === 'default') {
    return {
      pin,
      pinnedActive: false,
      gateDiffDecision: undefined,
      allowOpenGateDiff: true,
      allowLiveWorkspaceDiff: true,
      pinnedManifest: null,
      loading: false,
      unavailableReason: null,
    };
  }
  if (pin.status === 'unavailable') {
    return {
      pin,
      pinnedActive: false,
      gateDiffDecision: null,
      allowOpenGateDiff: false,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: false,
      unavailableReason: pin.reason,
    };
  }

  const pinnedBundleDigest = pin.bundleDigest;
  const loadedReportBundleDigest = normalizeEvidenceBundleDigest(
    input.recordedEvidence?.report?.artifactBundle?.bundleDigest,
  );
  if (
    pinnedBundleDigest &&
    loadedReportBundleDigest &&
    loadedReportBundleDigest !== pinnedBundleDigest
  ) {
    return {
      pin,
      pinnedActive: true,
      pinnedBundleDigest,
      gateDiffDecision: null,
      allowOpenGateDiff: false,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: false,
      unavailableReason: 'The loaded diff snapshot does not match the pinned bundle.',
    };
  }

  const readyPayload =
    pin.status === 'decision' && pin.decision.payload?.kind === 'ready'
      ? pin.decision.payload
      : undefined;
  const readyDecisionManifest = readyPayload
    ? (readyPayload.prPackage?.evidenceManifest ?? readyPayload.artifactManifest ?? null)
    : null;
  const readyReviewSnapshot = readyPayload?.prPackage?.reviewSnapshot;
  const hasVerifiedGateDiff = Boolean(
    readyReviewSnapshot?.diffPath && readyReviewSnapshot.diffHash,
  );
  const gateDiffDecision: RunDecision | null =
    readyPayload && pin.status === 'decision' ? pin.decision : null;
  const allowOpenGateDiff = Boolean(
    readyPayload && pin.status === 'decision' && !pin.decision.resolvedAt,
  );
  const resolvedBundleDigest = pinnedBundleDigest ?? loadedReportBundleDigest;

  if (readyDecisionManifest || hasVerifiedGateDiff) {
    // A decision-only pin without a retained bundleDigest must never fall back to unpinned
    // current-run artifact URLs. Wait for gateway to supply a retained bundle, or allow only a
    // `diffHash`-verified gate diff; otherwise fail closed as unavailable.
    if (!resolvedBundleDigest && !hasVerifiedGateDiff) {
      if (input.recipeError) {
        return {
          pin,
          pinnedActive: true,
          gateDiffDecision: null,
          allowOpenGateDiff: false,
          allowLiveWorkspaceDiff: false,
          pinnedManifest: [],
          loading: false,
          unavailableReason: input.recipeError,
        };
      }
      return {
        pin,
        pinnedActive: true,
        gateDiffDecision: null,
        allowOpenGateDiff: false,
        allowLiveWorkspaceDiff: false,
        pinnedManifest: [],
        loading: !input.recipeLoaded,
        unavailableReason: input.recipeLoaded
          ? 'The pinned diff snapshot has no retained artifact bundle.'
          : null,
      };
    }
    const manifestEntries = resolvedBundleDigest ? [...(readyDecisionManifest ?? [])] : [];
    if (
      readyReviewSnapshot?.diffPath &&
      !manifestEntries.some((entry) => entry.path === readyReviewSnapshot.diffPath)
    ) {
      manifestEntries.unshift({
        path: readyReviewSnapshot.diffPath,
        purpose: 'diff',
      });
    }
    return {
      pin,
      pinnedActive: true,
      pinnedBundleDigest: resolvedBundleDigest,
      gateDiffDecision,
      allowOpenGateDiff,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: stampPinnedTaskRelative(manifestEntries, resolvedBundleDigest),
      loading: false,
      unavailableReason: null,
    };
  }

  const report = input.recordedEvidence?.report;
  if (!report) {
    if (input.recipeError) {
      return {
        pin,
        pinnedActive: true,
        pinnedBundleDigest,
        gateDiffDecision,
        allowOpenGateDiff,
        allowLiveWorkspaceDiff: false,
        pinnedManifest: [],
        loading: false,
        unavailableReason: input.recipeError,
      };
    }
    return {
      pin,
      pinnedActive: true,
      pinnedBundleDigest,
      gateDiffDecision,
      allowOpenGateDiff,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: !input.recipeLoaded,
      unavailableReason: input.recipeLoaded
        ? 'The pinned diff snapshot is unavailable on this run.'
        : null,
    };
  }

  const effectiveDigest =
    pinnedBundleDigest ?? normalizeEvidenceBundleDigest(report.artifactBundle?.bundleDigest);
  if (!effectiveDigest) {
    return {
      pin,
      pinnedActive: true,
      gateDiffDecision: null,
      allowOpenGateDiff: false,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: false,
      unavailableReason: 'The pinned diff snapshot has no retained artifact bundle.',
    };
  }
  return {
    pin,
    pinnedActive: true,
    pinnedBundleDigest: effectiveDigest,
    gateDiffDecision,
    allowOpenGateDiff,
    allowLiveWorkspaceDiff: false,
    pinnedManifest: stampPinnedTaskRelative(report.artifactManifest, effectiveDigest),
    loading: false,
    unavailableReason: null,
  };
}

/**
 * Build same-run navigation links for `DiffWorkspaceCockpit` (Diff files, Before→After,
 * Recipe files, and Run evidence) while preserving explicit snapshot pins (`evidenceDecision`
 * and `bundleDigest`) on every destination.
 */
export function buildPinnedDiffCockpitLinks(input: {
  runId: string;
  diffPath: string;
  compareArtifactPath: string | null;
  recipeRunId?: string | null;
  compareRecipeRunId?: string | null;
  decisionKind?: WorkspaceRouteContext['decisionKind'];
  pinnedEvidenceParams?: Record<string, string>;
}) {
  const pins = input.pinnedEvidenceParams ?? {};
  const diffRouteContext = targetWorkspaceRouteContextParams('diff', input.decisionKind);
  const compareRouteContext = targetWorkspaceRouteContextParams('compare', input.decisionKind);
  const recipeRouteContext = targetWorkspaceRouteContextParams('recipe', input.decisionKind);
  const runRouteContext = targetWorkspaceRouteContextParams('run', input.decisionKind);
  const recipeTarget = recipeWorkspaceParam(input.recipeRunId);
  return {
    diffFiles: {
      pathname: '/workspace/run/[runId]/files' as const,
      params: {
        runId: input.runId,
        ...diffRouteContext,
        ...pins,
        ...(input.recipeRunId ? { recipeRun: input.recipeRunId } : {}),
        filter: artifactFilterParamForWorkspaceNav('diff'),
        ...(input.diffPath ? { artifact: input.diffPath } : {}),
      },
    },
    compareFiles: {
      pathname: '/workspace/run/[runId]/files' as const,
      params: {
        runId: input.runId,
        ...compareRouteContext,
        ...pins,
        ...(input.compareRecipeRunId ? { recipeRun: input.compareRecipeRunId } : {}),
        filter: artifactFilterParamForWorkspaceNav('compare'),
        ...(input.compareArtifactPath ? { artifact: input.compareArtifactPath } : {}),
      },
    },
    recipeFiles: {
      pathname: '/workspace/run/[runId]/files' as const,
      params: {
        runId: input.runId,
        ...recipeRouteContext,
        ...pins,
        recipeRun: recipeTarget,
        filter: artifactFilterParamForWorkspaceNav('recipe'),
        ...(shouldPreserveArtifactForRecipeContext(recipeTarget, input.diffPath)
          ? { artifact: input.diffPath }
          : {}),
      },
    },
    runEvidence: {
      pathname: '/workspace/run/[runId]/evidence' as const,
      params: {
        runId: input.runId,
        ...runRouteContext,
        ...pins,
        ...(input.recipeRunId ? { recipeRun: input.recipeRunId } : {}),
        ...(input.diffPath ? { artifact: input.diffPath } : {}),
      },
    },
  };
}
