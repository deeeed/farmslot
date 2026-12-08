import path from 'node:path';

const RECIPE_V1_ROOT_ARTIFACTS = [
  'artifacts/summary.json',
  'artifacts/trace.json',
  'artifacts/artifact-manifest.json',
] as const;

/**
 * Candidate recipe execution roots in a retained run bundle. Never fabricates `'artifacts'`
 * when zero Recipe v1 root artifacts exist (e.g., empty `artifacts/` or seeded `recipe.json` only).
 */
export function retainedRecipeCandidateRoots(
  inventory: readonly { path: string }[],
  paths: ReadonlySet<string>,
): string[] {
  const hasRootArtifact = RECIPE_V1_ROOT_ARTIFACTS.some((file) => paths.has(file));
  const nestedRoots = [
    ...new Set(
      inventory
        .filter(({ path: file }) => path.posix.basename(file) === 'summary.json')
        .map(({ path: file }) => path.posix.dirname(file))
        .filter((root) => root !== 'artifacts'),
    ),
  ];
  return hasRootArtifact ? ['artifacts', ...nestedRoots] : nestedRoots;
}
