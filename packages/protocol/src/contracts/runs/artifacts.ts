import type { ArtifactRef } from '../../recipes/step-io.js';
import type { EvidenceQualityReport, RecipeQualityArtifact } from '../recipes.js';
import type { RunArtifactBundleRef } from '../run-bundles.js';

export interface DiffStat {
  files: number;
  additions: number;
  deletions: number;
}

export interface EvidenceManifestEntry {
  path: string;
  purpose: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface EvidenceManifestStandalone {
  label: string;
  covers?: string[];
  file: string;
  note?: string;
}

export type LiveRecipeSource =
  | 'decision'
  | 'recipe-run-live'
  | 'recipe-run-artifacts'
  | 'final-artifacts';

export type LiveRecipeSelectionReason =
  | 'latest-run'
  | 'user-selected'
  | 'decision-derived'
  | 'fallback-none';

export interface LiveRecipeContext {
  artifactBundle?: RunArtifactBundleRef;
  source: LiveRecipeSource;
  recipeRunId: string | null;
  artifactRoot: string | null;
  artifactManifest: ArtifactRef[] | null;
  usedTypedArtifactManifest?: boolean;
  recipeJson: string | null;
  recipeQualityArtifact: RecipeQualityArtifact | null;
  qualityReport: EvidenceQualityReport | null;
  workerLearnings: string | null;
  isStale: boolean;
  selectionReason: LiveRecipeSelectionReason;
}

export const LIVE_RECIPE_EVIDENCE_PURPOSES = new Set([
  'screenshot',
  'video',
  'video-before',
  'video-after',
]);

export const LIVE_RECIPE_EVIDENCE_FILES = new Set(['summary.json', 'trace.json']);

export function hasLiveRecipeEvidence(
  context: Pick<
    LiveRecipeContext,
    | 'recipeJson'
    | 'recipeQualityArtifact'
    | 'qualityReport'
    | 'workerLearnings'
    | 'artifactManifest'
  >,
): boolean {
  return (
    Boolean(
      context.recipeJson ||
      context.recipeQualityArtifact ||
      context.qualityReport ||
      context.workerLearnings,
    ) ||
    Boolean(
      context.artifactManifest?.some((artifact) => {
        const filename = artifact.path.split(/[\\/]/).pop() ?? artifact.path;
        return (
          LIVE_RECIPE_EVIDENCE_PURPOSES.has(artifact.purpose) ||
          LIVE_RECIPE_EVIDENCE_FILES.has(filename)
        );
      }),
    )
  );
}

export type RecipeRunArtifactGroupKind = 'current-artifacts' | 'latest-valid' | 'live-run';
export type RecipeRunArtifactGroupStatus = 'pass' | 'fail' | 'unknown';

export interface RecipeRunArtifactGroup extends LiveRecipeContext {
  id: string;
  label: string;
  groupKind: RecipeRunArtifactGroupKind;
  promoted: boolean;
  status: RecipeRunArtifactGroupStatus;
}

export interface RunOutput {
  artifactBundle?: RunArtifactBundleRef;
  retentionMissingData?: string[];
  capturedAt: string;
  workerFinished: boolean;
  artifactManifest: ArtifactRef[];
  manifestDigest: string;
  /** List projection only; run.get retains the full manifest. */
  artifactManifestOmitted?: boolean;
  reportPath?: string;
  captureError?: string;
  /** Operator closed execution without changing its validation verdict. */
  closedAt?: string;
  /** Execution is closed but owned-resource cleanup needs another attempt. */
  closeError?: string;
  cleanupPending?: boolean;
}

/** ADR-039 Amendment 10: the output a run was graded on, and its retained diff. */
export interface RunGradedOutput {
  /** sha256 of the graded diff against the dispatch head. */
  diffSha256: string;
  /** The published commit, or the working tree release graded before it reset the slot. */
  source: 'committed' | 'working-tree';
  /** The commit graded; for a working tree, the ref release parked its commits under, if any. */
  ref: string | null;
  /** The diff bytes, relative to the episode store; absent when the diff exceeded 32 MiB. */
  path?: string;
  sizeBytes: number;
  recordedAt: string;
}
