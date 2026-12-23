import path from 'node:path';

import {
  type EvalMedia,
  type FamilyObservabilityArtifact,
  isRunArtifactImagePath,
  isRunEvidenceVideoArtifact,
  type ResultPackageManifest,
  type Run,
} from '@farmslot/protocol';

import {
  artifactFileResolver,
  type ResultPackageArtifactRun,
  type ScanResultPackageArtifactsOptions,
} from './package-artifacts.js';
import { checkVisualIntegrity, visualPhaseForPath } from './visual-integrity.js';

export type VisualEvidence = Pick<
  ResultPackageManifest,
  'visualEvidence' | 'rejectedVisualEvidence'
>;

function artifactStem(artifactPath: string): string {
  return path
    .basename(artifactPath)
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
}

function mediaRoleForArtifact(artifact: FamilyObservabilityArtifact): EvalMedia['role'] | null {
  const purpose = artifact.purpose.toLowerCase();
  if (isRunEvidenceVideoArtifact({ path: artifact.path }) || purpose.includes('video'))
    return 'eval-video';
  if (!isRunArtifactImagePath(artifact.path) && !purpose.includes('screenshot')) return null;
  // The recipe folder says which build was recorded; a still's own name only says when.
  const phase = visualPhaseForPath(artifact.path);
  if (phase) return phase === 'baseline' ? 'eval-before' : 'eval-after';
  const stem = artifactStem(artifact.path);
  if (
    purpose === 'screenshot-before' ||
    stem === 'before' ||
    stem.startsWith('before-') ||
    stem.startsWith('before_') ||
    stem.startsWith('eval-before') ||
    stem.startsWith('baseline')
  )
    return 'eval-before';
  return 'eval-after';
}

/** Media entries by path alone; an empty file is never one. Callers with a task dir also check bytes. */
export function visualEvidenceFromArtifacts(
  artifacts: FamilyObservabilityArtifact[],
  run: Pick<Run, 'id'>,
): EvalMedia[] {
  return visualCandidates(artifacts, run).filter(({ artifact }) => artifact.sizeBytes !== 0);
}

function visualCandidates(
  artifacts: readonly FamilyObservabilityArtifact[],
  run: Pick<Run, 'id'>,
): EvalMedia[] {
  return artifacts.flatMap((artifact) => {
    const role = mediaRoleForArtifact(artifact);
    if (!role) return [];
    const phase = visualPhaseForPath(artifact.path);
    return [
      {
        role,
        artifact,
        source: 'eval-run',
        sourceRunId: run.id,
        ...(phase ? { phase } : {}),
      } satisfies EvalMedia,
    ];
  });
}

/** Splits a run's media into proof that passed the integrity checks and proof that did not. */
export async function captureVisualEvidence(
  taskDir: string,
  run: ResultPackageArtifactRun,
  artifacts: readonly FamilyObservabilityArtifact[],
  options?: ScanResultPackageArtifactsOptions,
): Promise<VisualEvidence> {
  const checked = await checkVisualIntegrity(visualCandidates(artifacts, run), {
    artifacts,
    resolveFile: artifactFileResolver(taskDir, run, options),
    patchPath: run.engineState?.evalExperiment?.blind?.firstOutput?.diffPath,
  });
  const rejected = checked.filter((entry) => entry.visualIntegrity?.status === 'rejected');
  return {
    visualEvidence: checked.filter((entry) => !rejected.includes(entry)),
    ...(rejected.length > 0 ? { rejectedVisualEvidence: rejected } : {}),
  };
}
