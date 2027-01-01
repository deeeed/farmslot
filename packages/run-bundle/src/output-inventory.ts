// The output inventory of a run: what each file is for, and the digest that identifies the set.
import { createHash } from 'node:crypto';
import path from 'node:path';

import { type ArtifactRef, isRunArtifactImagePath } from '@farmslot/protocol';

export const GATEWAY_OWNED_DIFF_ARTIFACTS = [
  'diff.txt',
  'diff-stat.json',
  'iteration-diff.txt',
  'iteration-diff-stat.json',
] as const;
/** Task-relative paths of the diff files the gateway writes after the worker's output. */
export const GATEWAY_OWNED_DIFF_ARTIFACT_PATHS: ReadonlySet<string> = new Set(
  GATEWAY_OWNED_DIFF_ARTIFACTS.map((name) => `artifacts/${name}`),
);

// Completion writes the gateway diff files after the worker output gate opens.
// Keep them browsable without changing the report and evidence being reviewed. The retained
// capture key still names their content, so a capture after they change keeps the new bytes.
export function outputManifestDigest(artifacts: ArtifactRef[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...artifacts]
          .filter((artifact) => !GATEWAY_OWNED_DIFF_ARTIFACT_PATHS.has(artifact.path))
          .sort((a, b) => a.path.localeCompare(b.path))
          .map(({ path: file, sha256, sizeBytes }) => ({ path: file, sha256, sizeBytes })),
      ),
    )
    .digest('hex');
}

const EXACT_ARTIFACT_PURPOSES = new Map<string, string>([
  ['report.md', 'report'],
  ['report.html', 'report'],
  ['qa-report.html', 'report'],
  ['review.md', 'review'],
  ['line-comments.json', 'line-comments'],
  ['recipe.json', 'recipe'],
  ['recipe-quality.json', 'recipe-quality'],
  ['recipe-shape-catalog.json', 'other'],
  ['recipe-coverage.md', 'recipe-coverage'],
  ['learnings.md', 'learnings'],
  ['artifact-manifest.json', 'artifact-manifest'],
  ['evidence-manifest.json', 'evidence-manifest'],
  ['pr-description.md', 'pr-description'],
  ['pr-package.json', 'pr-package-json'],
  ['pr-package.md', 'pr-package-md'],
]);

export function inferArtifactPurpose(relativePath: string): string {
  const filename = path.basename(relativePath);
  if (relativePath.startsWith('recipe-library/recipes/') && filename.endsWith('.recipe.json')) {
    return 'recipe-library';
  }
  const exactPurpose = EXACT_ARTIFACT_PURPOSES.get(filename);
  if (exactPurpose) return exactPurpose;
  if (isRunArtifactImagePath(filename)) {
    if (relativePath.startsWith('screenshots/')) return 'debug-screenshot';
    return 'screenshot';
  }
  if (/\.(mp4|mov|webm)$/i.test(filename)) {
    if (filename.includes('before')) return 'video-before';
    if (filename.includes('after')) return 'video-after';
    return 'video';
  }
  if (/\.(jsonl)$/i.test(filename)) return 'log';
  if (/\.(js|ts)$/i.test(filename)) return 'script';
  return 'other';
}
