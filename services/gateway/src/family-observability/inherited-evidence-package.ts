import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  isRecord,
  resolvedRecipeArtifactPath,
  sanitizeLatestValidRecipeRunPointer,
} from '@farmslot/protocol';
import { TASK_DIRECTORY_LAYOUT } from '@farmslot/protocol/task-layout';

import { makeOwnerWritable, replaceReadOnlyDestination } from '../core/owned-copy.js';

export type EvidencePackageResolutionTier =
  | 'task-local-inherited'
  | 'current-run-artifact'
  | 'parent-run-artifact'
  | 'family-root-artifact'
  | 'family-member-artifact';

export interface EvidencePackageCandidate {
  tier: EvidencePackageResolutionTier;
  sourcePath: string;
  sourceRunId?: string;
}

export interface EvidencePackageManifestEntry {
  artifact: 'evidence-package';
  label: string;
  status: 'resolved' | 'missing';
  resolutionTier?: EvidencePackageResolutionTier;
  sourceRunId?: string;
  sourcePath?: string;
  materializedPath?: string;
  seededPath?: string;
  attempts: Array<{
    tier: EvidencePackageResolutionTier;
    sourceRunId?: string;
    sourcePath: string;
    exists: boolean;
  }>;
}

const RECIPE_PACKAGE_CORE_FILES = [
  'recipe.json',
  'summary.json',
  'trace.json',
  'artifact-manifest.json',
] as const;

const RECIPE_PACKAGE_COMPANION_FILES = [
  'recipe-quality.json',
  'recipe-shape-catalog.json',
  'harness-provenance.json',
  'recipe-coverage.md',
  'learnings.md',
] as const;

const RECIPE_PACKAGE_STATIC_FILES = [
  'recipe.json',
  'recipe-resolution.json',
  'artifact-manifest.json',
  'summary.json',
  'trace.json',
  'evidence-manifest.json',
  'acceptance-status.json',
  'execution-provenance.json',
  'product-provenance.json',
  'recipe-invocation.json',
  'diagnostics.json',
  'diagnostics-app-log.txt',
  'observer-artifacts.json',
  'report.md',
  'console-errors.json',
  'console-warnings.json',
  'runtime-exceptions.json',
  ...RECIPE_PACKAGE_COMPANION_FILES,
] as const;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function sourceExists(sourcePath: string, kind: 'file' | 'directory'): Promise<boolean> {
  if (!(await pathExists(sourcePath))) return false;
  if (kind === 'file') return true;
  try {
    const entries = await readdir(sourcePath);
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function copyFileOwned(sourcePath: string, destPath: string): Promise<void> {
  await mkdir(path.dirname(destPath), { recursive: true });
  await replaceReadOnlyDestination(destPath);
  await copyFile(sourcePath, destPath);
  await makeOwnerWritable(destPath);
}

function normalizePackageRelativePath(value: string): string | null {
  const normalized = value
    .trim()
    .replaceAll('\\', '/')
    .replace(/^artifacts\//, '')
    .replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return null;
  const posixPath = path.posix.normalize(normalized);
  if (posixPath === '.' || posixPath.startsWith('../') || path.posix.isAbsolute(posixPath)) {
    return null;
  }
  if (posixPath.split('/').some((segment) => segment === '..' || segment === '.')) return null;
  return posixPath;
}

function collectPackagePath(value: unknown, paths: Set<string>): void {
  if (typeof value !== 'string') return;
  const normalized = normalizePackageRelativePath(value);
  if (normalized) paths.add(normalized);
}

function extractEvidenceManifestPackagePaths(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const paths = new Set<string>();
  if (Array.isArray(parsed.before_after_pairs)) {
    for (const entry of parsed.before_after_pairs) {
      if (!isRecord(entry)) continue;
      collectPackagePath(entry.before, paths);
      collectPackagePath(entry.after, paths);
    }
  }
  if (Array.isArray(parsed.standalone)) {
    for (const entry of parsed.standalone) {
      if (!isRecord(entry)) continue;
      collectPackagePath(entry.file, paths);
    }
  }
  if (isRecord(parsed.videos)) {
    for (const [key, value] of Object.entries(parsed.videos)) {
      if (key === 'note' || key === 'preferred') continue;
      collectPackagePath(value, paths);
    }
  }
  return [...paths].sort();
}

function extractArtifactManifestPackagePaths(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.artifacts)) return [];
  const paths = new Set<string>();
  for (const entry of parsed.artifacts) {
    if (!isRecord(entry)) continue;
    collectPackagePath(entry.path, paths);
    collectPackagePath(entry.timelinePath, paths);
  }
  return [...paths].sort();
}

function extractRecipeResolutionPackagePaths(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.dependencies)) return [];
  const paths = new Set<string>();
  for (const entry of parsed.dependencies) {
    if (!isRecord(entry)) continue;
    collectPackagePath(entry.artifact, paths);
    if (typeof entry.digest === 'string') {
      collectPackagePath(resolvedRecipeArtifactPath(entry.digest), paths);
    }
  }
  return [...paths].sort();
}

function inheritedPackageRunId(sourceRunId: string | undefined): string {
  const suffix = (sourceRunId ?? 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return `inherited-${suffix || 'package'}`;
}

async function isConfinedRealPath(root: string, target: string): Promise<boolean> {
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    return realTarget !== realRoot && realTarget.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

async function copyIfExists(sourceRoot: string, destRoot: string, relativePath: string) {
  const normalized = normalizePackageRelativePath(relativePath);
  if (!normalized) return false;
  const resolvedSourceRoot = path.resolve(sourceRoot);
  const sourcePath = path.resolve(resolvedSourceRoot, normalized);
  if (
    sourcePath === resolvedSourceRoot ||
    !sourcePath.startsWith(`${resolvedSourceRoot}${path.sep}`)
  ) {
    return false;
  }
  if (!(await sourceExists(sourcePath, 'file'))) return false;
  if (!(await isConfinedRealPath(resolvedSourceRoot, sourcePath))) return false;
  await copyFileOwned(sourcePath, path.join(destRoot, normalized));
  return true;
}

async function hasCompleteCorePackage(packageDir: string): Promise<boolean> {
  for (const coreFile of RECIPE_PACKAGE_CORE_FILES) {
    if (!(await sourceExists(path.join(packageDir, coreFile), 'file'))) {
      return false;
    }
  }
  return true;
}

interface ResolvedPointerPackage {
  packageRoot: string;
  isInherited: boolean;
  sourceRunId: string | null;
}

async function resolvePointerPackageRoot(
  sourceArtifactsRoot: string,
): Promise<ResolvedPointerPackage | null> {
  const pointerPath = path.join(sourceArtifactsRoot, 'latest-valid-recipe-run.json');
  if (!(await sourceExists(pointerPath, 'file'))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(pointerPath, 'utf-8'));
  } catch {
    return null;
  }
  const pointer = sanitizeLatestValidRecipeRunPointer(parsed);
  if (!pointer) return null;
  const resolvedArtifactsRoot = path.resolve(sourceArtifactsRoot);
  const candidateRoot = path.resolve(resolvedArtifactsRoot, pointer.relativeArtifactRoot);
  if (
    candidateRoot === resolvedArtifactsRoot ||
    !candidateRoot.startsWith(`${resolvedArtifactsRoot}${path.sep}`)
  ) {
    return null;
  }
  if (!(await sourceExists(candidateRoot, 'directory'))) return null;
  if (!(await isConfinedRealPath(resolvedArtifactsRoot, candidateRoot))) return null;
  const isInherited = isRecord(parsed) && parsed.source === 'inherited-family-package';
  const sourceRunId =
    isRecord(parsed) && typeof parsed.sourceRunId === 'string' && parsed.sourceRunId
      ? parsed.sourceRunId
      : null;
  return { packageRoot: candidateRoot, isInherited, sourceRunId };
}

async function sameExistingDirectory(left: string, right: string): Promise<boolean> {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (resolvedLeft === resolvedRight) return true;
  try {
    const [realLeft, realRight] = await Promise.all([
      realpath(resolvedLeft),
      realpath(resolvedRight),
    ]);
    return realLeft === realRight;
  } catch {
    return false;
  }
}

async function hasExistingFreshPointer(taskAbsDir: string): Promise<boolean> {
  const pointerFile = path.join(taskAbsDir, 'artifacts', 'latest-valid-recipe-run.json');
  if (!(await sourceExists(pointerFile, 'file'))) return false;
  try {
    const parsed: unknown = JSON.parse(await readFile(pointerFile, 'utf-8'));
    return (
      isRecord(parsed) &&
      parsed.version === 1 &&
      typeof parsed.relativeArtifactRoot === 'string' &&
      parsed.source !== 'inherited-family-package'
    );
  } catch {
    return false;
  }
}

async function copyInheritedPackageContents(
  sourcePackageRoot: string,
  sourceArtifactsRoot: string,
  packageRoot: string,
): Promise<boolean> {
  const evidenceManifestPath = path.join(sourcePackageRoot, 'evidence-manifest.json');
  const hasEvidenceManifest = await sourceExists(evidenceManifestPath, 'file');
  const referencedPaths = hasEvidenceManifest
    ? extractEvidenceManifestPackagePaths(await readFile(evidenceManifestPath, 'utf-8'))
    : [];
  const artifactManifestPath = path.join(sourcePackageRoot, 'artifact-manifest.json');
  const artifactManifestPaths = (await sourceExists(artifactManifestPath, 'file'))
    ? extractArtifactManifestPackagePaths(await readFile(artifactManifestPath, 'utf-8'))
    : [];
  const resolutionPath = path.join(sourcePackageRoot, 'recipe-resolution.json');
  const resolvedRecipePaths = (await sourceExists(resolutionPath, 'file'))
    ? extractRecipeResolutionPackagePaths(await readFile(resolutionPath, 'utf-8'))
    : [];

  await rm(packageRoot, { recursive: true, force: true });
  await mkdir(packageRoot, { recursive: true });

  for (const staticFile of RECIPE_PACKAGE_STATIC_FILES) {
    await copyIfExists(sourcePackageRoot, packageRoot, staticFile);
  }
  if (sourcePackageRoot !== sourceArtifactsRoot) {
    for (const companionFile of RECIPE_PACKAGE_COMPANION_FILES) {
      if (!(await sourceExists(path.join(packageRoot, companionFile), 'file'))) {
        await copyIfExists(sourceArtifactsRoot, packageRoot, companionFile);
      }
    }
  }
  for (const relativePath of [
    ...referencedPaths,
    ...artifactManifestPaths,
    ...resolvedRecipePaths,
  ]) {
    await copyIfExists(sourcePackageRoot, packageRoot, relativePath);
  }

  return hasEvidenceManifest;
}

async function removeStaleInheritedPointer(taskAbsDir: string): Promise<void> {
  const pointerFile = path.join(taskAbsDir, 'artifacts', 'latest-valid-recipe-run.json');
  if (!(await sourceExists(pointerFile, 'file'))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(pointerFile, 'utf-8'));
  } catch {
    return;
  }
  if (isRecord(parsed) && parsed.source === 'inherited-family-package') {
    await rm(pointerFile, { force: true });
  }
}

export async function materializeInheritedEvidencePackageFromCandidates(
  taskAbsDir: string,
  candidates: readonly EvidencePackageCandidate[],
): Promise<EvidencePackageManifestEntry> {
  const materializedRelativePath = TASK_DIRECTORY_LAYOUT.inheritedEvidenceManifest.relativePath;
  const destArtifactsRoot = path.resolve(taskAbsDir, 'artifacts');
  const attempts: EvidencePackageManifestEntry['attempts'] = [];

  for (const candidate of candidates) {
    const sourceArtifactsRoot = candidate.sourcePath;
    // Never inherit from the destination task's own artifacts directory: re-materializing
    // the same task dir would copy an inherited package onto itself or delete its source.
    if (await sameExistingDirectory(sourceArtifactsRoot, destArtifactsRoot)) continue;
    const pointerPath = path.join(sourceArtifactsRoot, 'latest-valid-recipe-run.json');
    const hasPointerFile = await sourceExists(pointerPath, 'file');

    let sourcePackageRoot: string | null = null;
    let effectiveSourceRunId = candidate.sourceRunId;
    let attemptSourcePath = path.join(sourceArtifactsRoot, 'evidence-manifest.json');
    if (hasPointerFile) {
      attemptSourcePath = pointerPath;
      const pointerPackage = await resolvePointerPackageRoot(sourceArtifactsRoot);
      // Do not re-inherit the current run's own previously inherited package on retry/re-prepare.
      const skipSelfInherited =
        candidate.tier === 'current-run-artifact' && pointerPackage?.isInherited === true;
      if (
        pointerPackage &&
        !skipSelfInherited &&
        (await hasCompleteCorePackage(pointerPackage.packageRoot))
      ) {
        sourcePackageRoot = pointerPackage.packageRoot;
        attemptSourcePath = pointerPackage.packageRoot;
        if (pointerPackage.isInherited && pointerPackage.sourceRunId) {
          effectiveSourceRunId = pointerPackage.sourceRunId;
        }
      }
    } else {
      const legacyManifestPath = path.join(sourceArtifactsRoot, 'evidence-manifest.json');
      if (
        (await sourceExists(legacyManifestPath, 'file')) &&
        (await hasCompleteCorePackage(sourceArtifactsRoot))
      ) {
        sourcePackageRoot = sourceArtifactsRoot;
        attemptSourcePath = legacyManifestPath;
      }
    }

    const attempt = {
      tier: candidate.tier,
      sourceRunId: candidate.sourceRunId,
      sourcePath: attemptSourcePath,
      exists: sourcePackageRoot !== null,
    };
    attempts.push(attempt);
    if (!sourcePackageRoot) continue;

    const packageRunId = inheritedPackageRunId(effectiveSourceRunId);
    const packageRelativeRoot = `recipe-runs/${packageRunId}`;
    const packageRoot = path.join(taskAbsDir, 'artifacts', packageRelativeRoot);
    const hasEvidenceManifest = await copyInheritedPackageContents(
      sourcePackageRoot,
      sourceArtifactsRoot,
      packageRoot,
    );

    // Never write a dangling latest-valid-recipe-run.json pointing to an incomplete shell.
    if (!(await hasCompleteCorePackage(packageRoot))) {
      await rm(packageRoot, { recursive: true, force: true });
      attempt.exists = false;
      continue;
    }

    const evidenceManifestPath = path.join(sourcePackageRoot, 'evidence-manifest.json');
    if (hasEvidenceManifest) {
      await copyFileOwned(evidenceManifestPath, path.join(taskAbsDir, materializedRelativePath));
    }

    if (!(await hasExistingFreshPointer(taskAbsDir))) {
      await writeFile(
        path.join(taskAbsDir, 'artifacts', 'latest-valid-recipe-run.json'),
        JSON.stringify(
          {
            version: 1,
            runId: packageRunId,
            relativeArtifactRoot: packageRelativeRoot,
            updatedAt: new Date().toISOString(),
            source: 'inherited-family-package',
            sourceRunId: effectiveSourceRunId ?? null,
          },
          null,
          2,
        ),
        'utf-8',
      );
    }

    return {
      artifact: 'evidence-package',
      label: 'Recipe evidence package',
      status: 'resolved',
      resolutionTier: candidate.tier,
      sourceRunId: effectiveSourceRunId,
      sourcePath: hasEvidenceManifest ? evidenceManifestPath : sourcePackageRoot,
      materializedPath: hasEvidenceManifest
        ? materializedRelativePath
        : `artifacts/${packageRelativeRoot}`,
      seededPath: packageRelativeRoot,
      attempts,
    };
  }

  await removeStaleInheritedPointer(taskAbsDir);

  return {
    artifact: 'evidence-package',
    label: 'Recipe evidence package',
    status: 'missing',
    attempts,
  };
}
