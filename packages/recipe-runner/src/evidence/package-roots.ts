import { sanitizeLatestValidRecipeRunPointer } from '@farmslot/protocol';

/** Required Recipe v1 triad identifying a complete retained artifact package root. */
export const REQUIRED_RECIPE_V1_PACKAGE_FILES = [
  'summary.json',
  'trace.json',
  'artifact-manifest.json',
] as const;

export interface ResolveRecipePackageRootsOptions {
  /**
   * Authoritative selected root from `artifacts/latest-valid-recipe-run.json`
   * (`relativeArtifactRoot`), either prefixed (`artifacts/recipe-runs/attempt-1`)
   * or relative to `artifacts/` (`recipe-runs/attempt-1`).
   */
  selectedArtifactRoot?: string;
  /** Parsed `artifacts/latest-valid-recipe-run.json` document when available. */
  latestValidRecipeRun?: unknown;
}

function normalizePosixPath(value: string): string {
  return value.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
}

function basenamePosix(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? filePath : filePath.slice(index + 1);
}

function dirnamePosix(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index === -1 ? '' : filePath.slice(0, index);
}

function joinPosix(dir: string, file: string): string {
  return dir ? `${dir}/${file}` : file;
}

function depthOf(dir: string): number {
  return dir ? dir.split('/').length : 0;
}

function compareDepthThenLex(left: string, right: string): number {
  return depthOf(left) - depthOf(right) || (left < right ? -1 : left > right ? 1 : 0);
}

function pruneNestedRoots(sortedRoots: readonly string[]): string[] {
  const kept: string[] = [];
  for (const candidate of sortedRoots) {
    const nested = kept.some((outer) => outer === '' || candidate.startsWith(`${outer}/`));
    if (!nested) kept.push(candidate);
  }
  return kept;
}

function resolveSelectedRoot(
  normalizedPaths: readonly string[],
  selectedRoot: string,
): string | undefined {
  const normalized = normalizePosixPath(selectedRoot.trim());
  if (!normalized) return undefined;
  const candidates = normalized.startsWith('artifacts/')
    ? [normalized]
    : [normalized, `artifacts/${normalized}`];
  return candidates.find((candidate) =>
    normalizedPaths.some((file) => file.startsWith(`${candidate}/`)),
  );
}

/**
 * Resolve Recipe v1 artifact package roots from a bundle or inventory path list.
 *
 * When an authoritative `selectedArtifactRoot` or `latestValidRecipeRun` pointer is
 * supplied, only that root is selected (never a nested `summary.json` under it).
 * Otherwise, prefer the shallowest outer directories containing the complete Recipe v1
 * triad (`summary.json`, `trace.json`, `artifact-manifest.json`), falling back to
 * shallowest `summary.json` directories only when no complete triad exists so broken
 * packages still report missing required artifacts.
 */
export function resolveRecipePackageRoots(
  paths: readonly string[],
  options?: ResolveRecipePackageRootsOptions,
): string[] {
  const normalizedPaths = paths.map(normalizePosixPath).filter(Boolean);
  const pointerRoot =
    options?.latestValidRecipeRun !== undefined
      ? sanitizeLatestValidRecipeRunPointer(options.latestValidRecipeRun)?.relativeArtifactRoot
      : undefined;
  const explicitSelection = options?.selectedArtifactRoot ?? pointerRoot;
  if (explicitSelection !== undefined) {
    const resolved = resolveSelectedRoot(normalizedPaths, explicitSelection);
    return resolved !== undefined ? [resolved] : [];
  }

  const pathSet = new Set(normalizedPaths);
  const summaryDirs = [
    ...new Set(
      normalizedPaths
        .filter(
          (file) =>
            basenamePosix(file) === 'summary.json' &&
            !file.split('/').includes('comparison-dependencies'),
        )
        .map(dirnamePosix),
    ),
  ];
  const completeRoots = summaryDirs.filter((dir) =>
    REQUIRED_RECIPE_V1_PACKAGE_FILES.every((required) => pathSet.has(joinPosix(dir, required))),
  );
  const candidates = (completeRoots.length ? completeRoots : summaryDirs).sort(compareDepthThenLex);
  return pruneNestedRoots(candidates);
}

/** Resolve the single primary Recipe v1 package root for a bundle or inventory. */
export function resolveRecipePackageRoot(
  paths: readonly string[],
  options?: ResolveRecipePackageRootsOptions,
): string | undefined {
  return resolveRecipePackageRoots(paths, options)[0];
}
