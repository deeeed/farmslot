import type { FamilyObservabilityArtifact, Run } from '@farmslot/protocol';

import { readFailureText } from '../../shared/resource-query-controller.js';
import { frozenGateArtifactUrl } from '../../workspace/workspace-artifacts.js';
import { linkedRunEvidencePin } from '../run-detail-decision-renderers.js';

import type { RunDetailHost } from './types.js';

export type LinkedEvidencePin = ReturnType<typeof linkedRunEvidencePin>;

export function normalizeBundleDigest(digest: string | null | undefined): string | undefined {
  return digest
    ?.trim()
    .toLowerCase()
    .replace(/^sha256:/, '');
}

export function snapshotPinKey(pin: LinkedEvidencePin): string {
  if (!pin) return '';
  const decisionId =
    pin.status === 'ready' || pin.status === 'output-review' || pin.status === 'review'
      ? pin.decision.id
      : '';
  const bundleDigest = pin.status !== 'unavailable' ? (pin.bundleDigest ?? '') : '';
  return `${pin.status}:${decisionId}:${bundleDigest}`;
}

export function pinnedDecisionIdOf(
  pin: Exclude<NonNullable<LinkedEvidencePin>, { status: 'unavailable' }>,
): string | undefined {
  return pin.status === 'ready' || pin.status === 'output-review' || pin.status === 'review'
    ? pin.decision.id
    : undefined;
}

export function readyReviewSnapshotOf(pin: LinkedEvidencePin) {
  return pin?.status === 'ready' && pin.decision.payload?.kind === 'ready'
    ? pin.decision.payload.prPackage?.reviewSnapshot
    : undefined;
}

export type PinnedSnapshotState =
  | { status: 'unavailable'; reason: string }
  | { status: 'loading'; failure: string | null }
  | { status: 'mismatch' }
  | {
      status: 'ready';
      pinnedDigest: string | undefined;
      pinnedDecisionId: string | undefined;
      loadedBundle: string | undefined;
    };

export function evaluatePinnedSnapshot(
  host: RunDetailHost,
  pin: NonNullable<LinkedEvidencePin>,
  defaultLoadError: string,
): PinnedSnapshotState {
  if (pin.status === 'unavailable') {
    return { status: 'unavailable', reason: pin.reason };
  }
  const report = host._recordedEvidence?.report;
  const loadedBundle = normalizeBundleDigest(report?.artifactBundle?.bundleDigest);
  if (pin.bundleDigest && loadedBundle && loadedBundle !== pin.bundleDigest) {
    return { status: 'mismatch' };
  }
  if (!report) {
    const failure =
      host._recipeObservation.status === 'error'
        ? readFailureText(host.recipeQuery, host._now) || defaultLoadError
        : null;
    return { status: 'loading', failure };
  }
  return {
    status: 'ready',
    pinnedDigest: pin.bundleDigest ?? loadedBundle,
    pinnedDecisionId: pinnedDecisionIdOf(pin),
    loadedBundle,
  };
}

export function isPinnedToHistoricalSnapshot(run: Run, pin: LinkedEvidencePin): boolean {
  if (!pin || pin.status === 'unavailable') return false;
  const currentOutputBundle = normalizeBundleDigest(run.output?.artifactBundle?.bundleDigest);
  return Boolean(
    (pin.bundleDigest && currentOutputBundle && pin.bundleDigest !== currentOutputBundle) ||
    ((pin.status === 'ready' || pin.status === 'output-review' || pin.status === 'review') &&
      Boolean(pin.decision.resolvedAt)),
  );
}

export function buildPinnedManifestArtifacts(
  host: RunDetailHost,
  run: Run,
  pin: Exclude<NonNullable<LinkedEvidencePin>, { status: 'unavailable' }>,
  options: { includeReadyDiffMeta?: boolean } = {},
): FamilyObservabilityArtifact[] {
  const manifest = host._recordedEvidence?.report?.artifactManifest ?? [];
  const readySnapshot = readyReviewSnapshotOf(pin);
  const readyReviewDiffPath = readySnapshot?.diffPath ?? null;
  const readyDiffMeta =
    options.includeReadyDiffMeta && readySnapshot?.diffPath && readySnapshot.diffHash
      ? {
          expectedDiffHash: readySnapshot.diffHash,
          ...(readySnapshot.untrackedFiles?.length
            ? { expectedDiffUntrackedFiles: readySnapshot.untrackedFiles }
            : {}),
        }
      : undefined;

  const artifacts: FamilyObservabilityArtifact[] = manifest.map((entry) => ({
    ...entry,
    runId: run.id,
    familyId: run.familyId,
    source: 'artifact-manifest' as const,
    ...(readyDiffMeta && entry.path === readyReviewDiffPath ? readyDiffMeta : {}),
  }));

  if (readyReviewDiffPath && !artifacts.some((entry) => entry.path === readyReviewDiffPath)) {
    artifacts.unshift({
      path: readyReviewDiffPath,
      purpose: 'diff',
      runId: run.id,
      familyId: run.familyId,
      source: 'artifact-manifest' as const,
      ...(readyDiffMeta ?? {}),
    });
  }

  return artifacts;
}

export function createPinnedArtifactUrlResolver(
  bundleDigest: string | undefined,
  decisionId: string | undefined,
): (entry: FamilyObservabilityArtifact) => string {
  return (entry) =>
    frozenGateArtifactUrl(entry.runId, entry.path, {
      bundleDigest,
      decisionId,
    });
}
