import type { RunRecipeRunsForRunResult } from '@farmslot/protocol';

import type { ArtifactManifestEntry } from '../../lib/artifact-url';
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
  allowOpenGateDiff: boolean;
  allowLiveWorkspaceDiff: boolean;
  pinnedManifest: ArtifactManifestEntry[] | null;
  loading: boolean;
  unavailableReason: string | null;
}

function stampBundleDigest(
  entries: readonly ArtifactManifestEntry[],
  bundleDigest?: string,
): ArtifactManifestEntry[] {
  if (!bundleDigest) return [...entries];
  return entries.map((entry) => (entry.bundleDigest ? entry : { ...entry, bundleDigest }));
}

/**
 * Resolve pinned-snapshot rules for Companion's Run Diff screen.
 * When a `decisionId` or `bundleDigest` pin is present:
 * - Never fall back to live slot workspace diff (`allowLiveWorkspaceDiff === false`).
 * - Never use the open-gate diff helper unless the pin itself targets that open gate.
 * - Never fall back to `run.output.artifactManifest`; read strictly from the pinned
 *   decision's manifest or the pinned gateway `recordedEvidence.report.artifactManifest`.
 */
export function resolveRunDiffPinContext(input: {
  run: RunEvidenceSource | null | undefined;
  requestedDecisionId?: string | null;
  requestedBundleDigest?: string | null;
  recordedEvidence?: RunRecipeRunsForRunResult['recordedEvidence'] | null;
  recipeLoaded: boolean;
  recipeError?: string | null;
}): RunDiffPinContext {
  const pin = resolveRunEvidencePin(
    input.run,
    input.requestedDecisionId,
    input.requestedBundleDigest,
  );
  if (pin.status === 'default') {
    return {
      pin,
      pinnedActive: false,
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
      allowOpenGateDiff: false,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: false,
      unavailableReason: 'The loaded diff snapshot does not match the pinned bundle.',
    };
  }

  const readyDecisionManifest =
    pin.status === 'decision' && pin.decision.payload?.kind === 'ready'
      ? (pin.decision.payload.prPackage?.evidenceManifest ??
        pin.decision.payload.artifactManifest ??
        null)
      : null;

  const allowOpenGateDiff = Boolean(
    pin.status === 'decision' &&
    !pin.decision.resolvedAt &&
    (pin.decision.payload?.kind === 'ready' || pin.decision.payload?.kind === 'review'),
  );

  if (readyDecisionManifest) {
    return {
      pin,
      pinnedActive: true,
      pinnedBundleDigest,
      allowOpenGateDiff,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: stampBundleDigest(readyDecisionManifest, pinnedBundleDigest),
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
      allowOpenGateDiff,
      allowLiveWorkspaceDiff: false,
      pinnedManifest: [],
      loading: !input.recipeLoaded,
      unavailableReason: input.recipeLoaded
        ? 'The pinned diff snapshot is unavailable on this run.'
        : null,
    };
  }

  return {
    pin,
    pinnedActive: true,
    pinnedBundleDigest:
      pinnedBundleDigest ?? normalizeEvidenceBundleDigest(report.artifactBundle?.bundleDigest),
    allowOpenGateDiff,
    allowLiveWorkspaceDiff: false,
    pinnedManifest: stampBundleDigest(
      report.artifactManifest,
      pinnedBundleDigest ?? normalizeEvidenceBundleDigest(report.artifactBundle?.bundleDigest),
    ),
    loading: false,
    unavailableReason: null,
  };
}
