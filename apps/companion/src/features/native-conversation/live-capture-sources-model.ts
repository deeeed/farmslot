import {
  isRunArtifactImagePath,
  isTerminalRunStatus,
  liveGateParkView,
  type Run,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import { type ArtifactManifestEntry, artifactUrlForEntry } from '../../lib/artifact-url';
import type { UniversalImageTarget } from '../../lib/universal-visual-feedback';

export interface RecentRecipeFrame {
  key: string;
  runId: string;
  artifactPath: string;
  uri: string;
  label: string;
  sourceLabel?: string;
  recipeRunId?: string;
  bundleDigest?: string;
  sha256?: string;
}

export type CaptureTriggerAction = 'live-direct' | 'picker-sheet' | 'unavailable';

function isImageArtifact(artifact: ArtifactManifestEntry): boolean {
  if (artifact.type === 'screenshot' || artifact.type === 'image') return true;
  if (artifact.mimeType?.toLowerCase().startsWith('image/')) return true;
  return isRunArtifactImagePath(artifact.path);
}

function basenameOfPath(path: string): string {
  const cleaned = path.split('?')[0]?.split('#')[0] ?? path;
  return cleaned.split('/').filter(Boolean).pop() ?? path;
}

/**
 * Extracts the most recent image screenshots from a run's recipe/evidence artifact
 * manifest (deduplicated by artifact path, newest first) so operators can annotate a
 * frame the recipe just captured in 1 tap.
 */
export function extractRecentRecipeFrames(
  artifacts: readonly ArtifactManifestEntry[] | null | undefined,
  gatewayUrl: string | null | undefined,
  runId: string | null | undefined,
  limit = 6,
): RecentRecipeFrame[] {
  const cleanGateway = gatewayUrl?.trim() ?? '';
  const cleanRunId = runId?.trim() ?? '';
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 6;
  if (!artifacts?.length || !cleanGateway || !cleanRunId || safeLimit === 0) {
    return [];
  }

  const seenPaths = new Set<string>();
  const frames: RecentRecipeFrame[] = [];

  // Iterate from newest (tail of manifest) to oldest so duplicate paths keep the latest capture.
  for (let i = artifacts.length - 1; i >= 0; i -= 1) {
    const artifact = artifacts[i];
    if (!artifact || !artifact.path?.trim() || !isImageArtifact(artifact)) continue;
    const normalizedPath = artifact.path.trim();
    if (seenPaths.has(normalizedPath)) continue;
    seenPaths.add(normalizedPath);

    const uri = artifactUrlForEntry(cleanGateway, cleanRunId, artifact);
    const label = artifact.label?.trim() || basenameOfPath(normalizedPath);
    const key = [
      cleanRunId,
      artifact.recipeRunId ?? '',
      artifact.bundleDigest ?? '',
      normalizedPath,
    ].join('|');

    frames.push({
      key,
      runId: cleanRunId,
      artifactPath: normalizedPath,
      uri,
      label,
      ...(artifact.sourceLabel ? { sourceLabel: artifact.sourceLabel } : {}),
      ...(artifact.recipeRunId ? { recipeRunId: artifact.recipeRunId } : {}),
      ...(artifact.bundleDigest ? { bundleDigest: artifact.bundleDigest } : {}),
      ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
    });

    if (frames.length >= safeLimit) break;
  }

  return frames;
}

/**
 * Converts a picked recipe frame into a `UniversalImageTarget` ready for `ImageAnnotatorModal`.
 */
export function toUniversalTargetFromRecipeFrame(
  frame: RecentRecipeFrame,
  headers?: Record<string, string>,
): UniversalImageTarget {
  return {
    uri: frame.uri,
    label: frame.label,
    artifactPath: frame.artifactPath,
    runId: frame.runId,
    ...(frame.recipeRunId ? { recipeRunId: frame.recipeRunId } : {}),
    ...(frame.bundleDigest ? { bundleDigest: frame.bundleDigest } : {}),
    ...(frame.sha256 ? { sha256: frame.sha256 } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/**
 * Decides what tapping the composer's Screen Capture button should do:
 * - `'live-direct'`: only live slot capture exists -> grab live screen immediately (0 extra taps)
 * - `'picker-sheet'`: recent recipe frames exist (with or without live slot) -> show quick picker
 * - `'unavailable'`: neither live capture nor recent recipe frames exist
 */
export function decideCaptureTriggerAction(input: {
  hasLiveSlot: boolean;
  recentFrames: readonly RecentRecipeFrame[];
}): CaptureTriggerAction {
  const hasFrames = input.recentFrames.length > 0;
  if (!input.hasLiveSlot && !hasFrames) return 'unavailable';
  if (input.hasLiveSlot && !hasFrames) return 'live-direct';
  return 'picker-sheet';
}

/**
 * Resolves the slot ID safe to live-capture for a run:
 * - Returns `''` for terminal runs or runs whose slot was freed by gate parking.
 * - Cross-checks `fleetSlots` when available so a slot reassigned to a different
 *   active run is never captured under the old run's conversation.
 */
export function resolveActiveLiveCaptureSlotId(input: {
  run:
    | (Pick<RunListRow, 'id' | 'slotId' | 'status'> & Partial<Pick<Run, 'park'>>)
    | null
    | undefined;
  fleetSlots?: readonly Pick<SlotStatus, 'slot' | 'currentRunId'>[] | null;
}): string {
  const { run, fleetSlots } = input;
  if (!run) return '';
  const slotId = run.slotId?.trim() ?? '';
  if (!slotId) return '';
  if (isTerminalRunStatus(run.status)) return '';
  if (liveGateParkView(run)?.slotState === 'freed') return '';
  if (fleetSlots && fleetSlots.length > 0) {
    const slot = fleetSlots.find((candidate) => candidate.slot === slotId);
    if (slot?.currentRunId && slot.currentRunId !== run.id) {
      return '';
    }
  }
  return slotId;
}
