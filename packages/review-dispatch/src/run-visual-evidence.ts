/**
 * A run's visual proof: the one ordering of its screenshots and videos that Command Center and
 * Companion both show at the top of Run Evidence, with the reports that read after it.
 */

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type ArtifactRef,
  isRunArtifactImagePath,
  isRunEvidenceVideoArtifact,
  type RecipeRunArtifactGroup,
  type RunArtifactManifestEntry,
} from '@farmslot/protocol';

export type RunVisualKind = 'image' | 'video';

/** One capture and where it opens: the run's own files, or one recipe attempt's. */
export type RunVisual<T extends RunArtifactManifestEntry = RunArtifactManifestEntry> = {
  /** The file's path within the run, unique across attempts. */
  key: string;
  kind: RunVisualKind;
  label: string;
} & (
  | { source: 'run'; artifact: T }
  | { source: 'recipe'; artifact: ArtifactRef; group: RecipeRunArtifactGroup }
);

export interface RunVisualPair<T extends RunArtifactManifestEntry = RunArtifactManifestEntry> {
  before: RunVisual<T>;
  after: RunVisual<T>;
  /** The two files as the evidence model names them. */
  modelPaths: { before: string; after: string };
  claimId: string;
}

export interface RunVisualEvidence<T extends RunArtifactManifestEntry = RunArtifactManifestEntry> {
  pairs: RunVisualPair<T>[];
  /** Every capture once, best proof first. */
  visuals: RunVisual<T>[];
  screenshotCount: number;
  videoCount: number;
  /** Captures the run lists but no longer has. */
  missingCount: number;
  /** The run's own written reports, for the section below the visuals. */
  reports: T[];
}

const DOCUMENT_PATH = /\.(md|markdown|txt|json|jsonl|log|html?|pdf|diff|patch|csv|ya?ml)$/i;
const REPORT_PATH = /\.(md|markdown|html?|pdf)$/i;

type MediaArtifact = Pick<ArtifactRef, 'path' | 'type' | 'mimeType'>;

/** A document's extension wins over its metadata, so a report about a screenshot stays a report. */
export function runVisualKind({ path, type, mimeType }: MediaArtifact): RunVisualKind | null {
  if (isRunEvidenceVideoArtifact({ path })) return 'video';
  if (isRunArtifactImagePath(path)) return 'image';
  if (DOCUMENT_PATH.test(path)) return null;
  const kind = type?.toLowerCase();
  const mime = mimeType?.toLowerCase();
  if (kind === 'video' || mime?.startsWith('video/')) return 'video';
  if (kind === 'screenshot' || kind === 'image' || mime?.startsWith('image/')) return 'image';
  return null;
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

/** An attempt lists its files from its own root; the run lists the same ones from the task's. */
function pathInRun(group: RecipeRunArtifactGroup, path: string): string {
  const root = group.artifactRoot?.replaceAll('\\', '/').replace(/\/+$/, '');
  const at = root ? `${root}/`.lastIndexOf('/artifacts/') : -1;
  if (!root || at < 0) return `${group.id}:${path}`;
  return `${`${root}/`.slice(at + 1)}${path.replace(/^artifacts\//, '')}`;
}

function isKept(artifact: RunArtifactManifestEntry | ArtifactRef): boolean {
  const kept = 'availability' in artifact ? artifact.availability : undefined;
  return !kept || kept === 'available';
}

export function selectRunVisualEvidence<T extends RunArtifactManifestEntry>({
  runArtifacts,
  recipeRuns,
  selectedRecipeRunId,
  model,
}: {
  runArtifacts: readonly T[];
  recipeRuns: readonly RecipeRunArtifactGroup[];
  /** The attempt whose package `model` reads; its paths are that attempt's. */
  selectedRecipeRunId?: string | null;
  model?: Pick<EvidenceReviewModel, 'pairedArtifacts'> | null;
}): RunVisualEvidence<T> {
  const byKey = new Map<string, RunVisual<T>>();
  const rank = new Map<string, number>();
  const missing = new Set<string>();
  const add = (visual: RunVisual<T>, order: number) => {
    if (!isKept(visual.artifact)) {
      missing.add(visual.key);
      return;
    }
    if (!byKey.has(visual.key)) byKey.set(visual.key, visual);
    rank.set(visual.key, Math.min(rank.get(visual.key) ?? order, order));
  };

  for (const artifact of runArtifacts) {
    const kind = runVisualKind(artifact);
    const label = artifact.label?.trim() || basename(artifact.path);
    if (kind) add({ key: artifact.path, kind, label, source: 'run', artifact }, 3);
  }
  for (const group of recipeRuns) {
    const order = groupOrder(group, selectedRecipeRunId);
    for (const artifact of group.artifactManifest ?? []) {
      const kind = runVisualKind(artifact);
      if (!kind) continue;
      const key = pathInRun(group, artifact.path);
      const label = artifact.label?.trim() || basename(artifact.path);
      // The package group's folder holds every attempt, so its listing says nothing of their worth.
      const nested = key.startsWith('artifacts/recipe-runs/') && isPackage(group);
      add({ key, kind, label, source: 'recipe', artifact, group }, nested ? 5 : order);
    }
  }

  const pairs = pairVisuals({ byKey, runArtifacts, recipeRuns, selectedRecipeRunId, model });
  for (const { before, after } of pairs) {
    rank.set(before.key, 0);
    rank.set(after.key, 0);
  }
  const visuals = [...byKey.values()].sort(
    (a, b) => (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0),
  );
  const videoCount = visuals.filter(({ kind }) => kind === 'video').length;
  return {
    pairs,
    visuals,
    screenshotCount: visuals.length - videoCount,
    videoCount,
    missingCount: [...missing].filter((key) => !byKey.has(key)).length,
    reports: runArtifacts.filter(
      ({ path }) => REPORT_PATH.test(path) && !path.startsWith('artifacts/recipe-runs/'),
    ),
  };
}

function isPackage(group: RecipeRunArtifactGroup): boolean {
  return group.groupKind === 'current-artifacts';
}

/** Lower shows first; the run's own captures rank 3, between proof and superseded attempts. */
function groupOrder(group: RecipeRunArtifactGroup, selectedId?: string | null): number {
  if (group.promoted) return 1;
  if (group.id === selectedId && !isPackage(group)) return 2;
  if (isPackage(group)) return 3;
  return group.status === 'fail' || group.isStale ? 5 : 4;
}

function pairVisuals<T extends RunArtifactManifestEntry>({
  byKey,
  runArtifacts,
  recipeRuns,
  selectedRecipeRunId,
  model,
}: Parameters<typeof selectRunVisualEvidence<T>>[0] & {
  byKey: ReadonlyMap<string, RunVisual<T>>;
}): RunVisualPair<T>[] {
  if (!model) return [];
  const group = recipeRuns.find(({ id }) => id === selectedRecipeRunId);
  // The model names files as its own package does; another attempt's same-named file is not one.
  const pairsIn = (artifacts: readonly { path: string }[], keyOf: (path: string) => string) =>
    model.pairedArtifacts(artifacts).flatMap(({ before, after, claimId }) => {
      const pair = { before: byKey.get(keyOf(before.path)), after: byKey.get(keyOf(after.path)) };
      return pair.before && pair.after
        ? [
            {
              before: pair.before,
              after: pair.after,
              modelPaths: { before: before.path, after: after.path },
              claimId,
            },
          ]
        : [];
    });
  const own = group ? pairsIn(group.artifactManifest ?? [], (path) => pathInRun(group, path)) : [];
  return own.length ? own : pairsIn(runArtifacts, (path) => path);
}

/** The first `limit` captures, keeping a place for a video when the run has one. */
export function previewRunVisuals<T extends RunArtifactManifestEntry>(
  visuals: readonly RunVisual<T>[],
  limit: number,
): RunVisual<T>[] {
  const preview = visuals.slice(0, limit);
  if (preview.length < 2 || preview.some(({ kind }) => kind === 'video')) return preview;
  const video = visuals.find(({ kind }) => kind === 'video');
  return video ? [...preview.slice(0, -1), video] : preview;
}

/** `34 screenshots · 2 videos`, naming only what there is. */
export function runVisualCountLabel({
  screenshotCount,
  videoCount,
}: Pick<RunVisualEvidence, 'screenshotCount' | 'videoCount'>): string {
  const count = (total: number, noun: string) =>
    total ? [`${total} ${noun}${total === 1 ? '' : 's'}`] : [];
  return [...count(screenshotCount, 'screenshot'), ...count(videoCount, 'video')].join(' · ');
}

/** What stands in for the captures of a run that shows none. */
export function runVisualEmptyLabel({
  missingCount,
  loading,
}: {
  missingCount: number;
  /** The recipe attempts are still being read. */
  loading: boolean;
}): string {
  if (loading) return 'Looking for visual captures…';
  if (missingCount)
    return `${missingCount} visual capture${missingCount === 1 ? ' is' : 's are'} no longer kept.`;
  return 'No visual captures in this run.';
}
