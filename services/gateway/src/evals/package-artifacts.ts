import { existsSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  type EvalMedia,
  type FamilyObservabilityArtifact,
  isRunArtifactImagePath,
  isRunEvidenceVideoArtifact,
  type Run,
  type RunArtifactBundleRef,
} from '@farmslot/protocol';
import {
  type ResolvedRunBundleEntry,
  resolveRunBundleEntry,
  type RetainedRunBundleSnapshot,
} from '@farmslot/run-bundle';

import { writeAtomicText } from '../core/atomic-json.js';
import { sha256File as streamSha256File } from '../core/file-hash.js';
import { inferArtifactPurpose } from '../core/index.js';
import {
  readRetainedBundleFor,
  retainedRunBundleRef,
  runBundleStoreFor,
} from '../run-completion/retained-artifacts.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import {
  isRunArtifactBundleRef,
  proofArtifactsFromProofJson,
  proofBundleRefFromProofJson,
} from './proof-bundle-ref.js';

export const EXPERIMENT_MANIFEST_FILENAME = 'experiment-manifest.json';
export const RESULT_PACKAGE_DIR = 'packages';
export const REFERENCE_PACKAGE_FILENAME = 'reference.result-package.json';
export const CANDIDATE_PACKAGE_FILENAME = 'candidate.result-package.json';
export const MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES = 2000;
export const MAX_RESULT_PACKAGE_ARTIFACT_SCAN_DEPTH = 8;

const FIRST_OUTPUT_BUNDLE_FILENAME = 'first-output.bundle.json';

const GATEWAY_OWNED_ARTIFACTS = new Set([
  `artifacts/${EXPERIMENT_MANIFEST_FILENAME}`,
  `artifacts/${RESULT_PACKAGE_DIR}/${REFERENCE_PACKAGE_FILENAME}`,
  `artifacts/${RESULT_PACKAGE_DIR}/${CANDIDATE_PACKAGE_FILENAME}`,
  `artifacts/${RESULT_PACKAGE_DIR}/first-output.result-package.json`,
  `artifacts/${RESULT_PACKAGE_DIR}/${FIRST_OUTPUT_BUNDLE_FILENAME}`,
]);

export type ResultPackageArtifactRun = Pick<Run, 'id' | 'familyId'> &
  Partial<Pick<Run, 'artifactBundle' | 'output' | 'engineState' | 'importProvenance'>>;

export interface ScanResultPackageArtifactsOptions {
  /** Override which retained bundle supplies archived media; `null` disables bundle merge. */
  bundleRef?: RunArtifactBundleRef | null;
  /** Prefer verified retained bundle entries ahead of mutable task-dir disk copies (proof trials). */
  preferBundle?: boolean;
}

export function firstOutputBundlePath(packagePath: string): string {
  return path.join(path.dirname(packagePath), FIRST_OUTPUT_BUNDLE_FILENAME);
}

export async function writeFrozenFirstOutputBundleRef(
  packagePath: string,
  ref: RunArtifactBundleRef,
): Promise<void> {
  await writeAtomicText(firstOutputBundlePath(packagePath), `${JSON.stringify(ref, null, 2)}\n`);
}

export async function readFrozenFirstOutputBundleRef(
  packagePath: string,
): Promise<RunArtifactBundleRef | null> {
  const filePath = firstOutputBundlePath(packagePath);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isRunArtifactBundleRef(parsed)) {
    throw new Error(`Invalid frozen first-output bundle reference: ${filePath}`);
  }
  return parsed;
}

export async function resolveFirstOutputFreezeInputs(run: Run): Promise<{
  workerBundleRef: RunArtifactBundleRef | undefined;
  frozenValidationEvidence: FamilyObservabilityArtifact[] | undefined;
}> {
  const blind = run.engineState?.evalExperiment?.blind;
  const proofJson = blind?.proof
    ? await (
        await import('./proof-output.js')
      ).readProofOutput(run, blind.firstOutput?.proofPackage)
    : undefined;
  const proofBundleRef = proofBundleRefFromProofJson(proofJson);
  const proofArtifacts = proofArtifactsFromProofJson(proofJson, inferArtifactPurpose);
  return {
    workerBundleRef:
      blind?.firstOutput?.artifactBundle ??
      proofBundleRef ??
      run.output?.artifactBundle ??
      run.artifactBundle,
    frozenValidationEvidence: proofArtifacts
      ? filterGatewayOwnedResultArtifacts(proofArtifacts)
      : undefined,
  };
}

export async function pinFirstOutputBundleRef(
  run: Run,
  packagePath: string,
  workerBundleRef: RunArtifactBundleRef,
): Promise<void> {
  await writeFrozenFirstOutputBundleRef(packagePath, workerBundleRef);
  const first = run.engineState?.evalExperiment?.blind?.firstOutput;
  if (first) first.artifactBundle = workerBundleRef;
  const stored = getRun(run.id);
  const storedLink = stored?.engineState?.evalExperiment;
  if (!stored || !storedLink?.blind?.firstOutput) return;
  await persistRunNow(
    updateRun(run.id, {
      engineState: {
        ...stored.engineState,
        evalExperiment: {
          ...storedLink,
          blind: {
            ...storedLink.blind,
            firstOutput: { ...storedLink.blind.firstOutput, artifactBundle: workerBundleRef },
          },
        },
      },
    }),
    'eval first-output bundle pinned',
  );
}

function isSafeArtifactRelativePath(artifactPath: string): boolean {
  if (!artifactPath.startsWith('artifacts/') || artifactPath.includes('\\')) return false;
  return artifactPath
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function isMissingRetainedEntryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'ENOENT') return true;
  return error.message.startsWith('Artifact was not retained:');
}

function digestMatchesExpected(actualSha256: string, expected: string | null | undefined): boolean {
  if (!expected) return true;
  const normalized = expected.replace(/^sha256:/u, '');
  if (normalized.startsWith('s')) return true;
  return actualSha256.startsWith(normalized);
}

async function resolveVerifiedRetainedArtifact(
  bundle: RetainedRunBundleSnapshot,
  run: Pick<Run, 'id' | 'familyId'>,
  relativePath: string,
): Promise<FamilyObservabilityArtifact | null> {
  let resolved: ResolvedRunBundleEntry;
  try {
    resolved = await bundle.resolveEntry(relativePath);
  } catch (error) {
    // Pruned, capacity-deferred, or absent bundle payloads are skipped rather than
    // advertised with broken hashes; verifyFrozenEvidence still catches missing frozen files.
    if (isMissingRetainedEntryError(error)) return null;
    throw error;
  }
  const actualSha = await streamSha256File(resolved.path);
  if (actualSha !== resolved.sha256) {
    throw new Error(`Retained artifact bytes changed: ${relativePath}`);
  }
  return {
    runId: run.id,
    familyId: run.familyId,
    path: relativePath,
    purpose: inferArtifactPurpose(relativePath.slice('artifacts/'.length)),
    source: 'task-artifact',
    sizeBytes: resolved.bytes,
    sha256: resolved.sha256,
  };
}

async function scanDiskArtifacts(
  taskDir: string,
  run: Pick<Run, 'id' | 'familyId'>,
  strict: boolean,
): Promise<Map<string, FamilyObservabilityArtifact>> {
  const byPath = new Map<string, FamilyObservabilityArtifact>();
  const artifactsDir = path.join(taskDir, 'artifacts');
  if (!existsSync(artifactsDir)) return byPath;

  async function walk(dir: string, prefix: string, depth = 0): Promise<void> {
    if (
      byPath.size >= MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES ||
      depth > MAX_RESULT_PACKAGE_ARTIFACT_SCAN_DEPTH
    ) {
      if (strict) throw new Error('Proof artifact inventory exceeds its bounded manifest');
      return;
    }
    const entries = (await readdir(dir)).sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      if (byPath.size >= MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES) {
        if (strict) throw new Error('Proof artifact inventory exceeds its bounded manifest');
        return;
      }
      const full = path.join(dir, name);
      const s = await (strict ? lstat(full) : stat(full));
      if (
        strict &&
        (s.isSymbolicLink() ||
          !(await realpath(full)).startsWith((await realpath(artifactsDir)) + path.sep))
      )
        throw new Error('Proof artifact escapes its task');
      if (s.isDirectory()) {
        await walk(full, `${prefix}${name}/`, depth + 1);
        continue;
      }
      if (!s.isFile()) continue;
      const relativePath = `artifacts/${prefix}${name}`;
      if (GATEWAY_OWNED_ARTIFACTS.has(relativePath)) continue;
      byPath.set(relativePath, {
        runId: run.id,
        familyId: run.familyId,
        path: relativePath,
        purpose: inferArtifactPurpose(`${prefix}${name}`),
        source: 'task-artifact',
        sizeBytes: s.size,
        sha256: await streamSha256File(full),
      });
    }
  }

  await walk(artifactsDir, '');
  return byPath;
}

async function mergeRetainedBundleArtifacts(
  byPath: Map<string, FamilyObservabilityArtifact>,
  run: Pick<Run, 'id' | 'familyId'>,
  ref: RunArtifactBundleRef,
  strict: boolean,
): Promise<void> {
  const bundle = await readRetainedBundleFor(ref, run.id);
  const taskPrefix = `tasks/${ref.taskKey}/`;
  const artifactsPrefix = `${taskPrefix}artifacts/`;
  const artifactKeys = Object.keys(bundle.manifest.entries)
    .filter((key) => key.startsWith(artifactsPrefix))
    .sort((a, b) => a.localeCompare(b));

  for (const key of artifactKeys) {
    const relativePath = key.slice(taskPrefix.length);
    if (GATEWAY_OWNED_ARTIFACTS.has(relativePath) || byPath.has(relativePath)) continue;
    if (byPath.size >= MAX_RESULT_PACKAGE_ARTIFACT_SCAN_FILES) {
      if (strict) throw new Error('Proof artifact inventory exceeds its bounded manifest');
      break;
    }
    const artifact = await resolveVerifiedRetainedArtifact(bundle, run, relativePath);
    if (artifact) byPath.set(relativePath, artifact);
  }
}

export function filterGatewayOwnedResultArtifacts(
  artifacts: readonly FamilyObservabilityArtifact[],
): FamilyObservabilityArtifact[] {
  return artifacts.filter(({ path: file }) => !GATEWAY_OWNED_ARTIFACTS.has(file));
}

function resolveImportedBundleRef(
  run: ResultPackageArtifactRun,
  ref: RunArtifactBundleRef | undefined,
): { ref: RunArtifactBundleRef; mapped: boolean } | undefined {
  if (!ref) return undefined;
  const mapped = run.importProvenance?.artifactBundleRefs?.[ref.bundleDigest];
  return mapped ? { ref: mapped, mapped: true } : { ref, mapped: false };
}

export async function scanResultPackageArtifacts(
  taskDir: string,
  run: ResultPackageArtifactRun,
  strict = false,
  options?: ScanResultPackageArtifactsOptions,
): Promise<FamilyObservabilityArtifact[]> {
  const byPath = await scanDiskArtifacts(taskDir, run, strict);
  // Canonical current bundle order matches retainedRunBundleRef(): final retention
  // updates run.artifactBundle while preserving the earlier run.output.artifactBundle.
  const rawPrimary =
    options?.bundleRef === undefined
      ? (run.artifactBundle ?? run.output?.artifactBundle)
      : (options.bundleRef ?? undefined);
  const resolvedPrimary = resolveImportedBundleRef(run, rawPrimary);
  const primaryRef = resolvedPrimary?.ref;
  if (primaryRef) {
    await mergeRetainedBundleArtifacts(byPath, run, primaryRef, strict);
  }
  // When scanning default run artifacts (e.g., prior-run references), recover any
  // worker-only frozen media that a subsequent judge bundle omitted. Imported runs
  // remap digests through importProvenance and skip unexported source-store snapshots.
  if (options?.bundleRef === undefined) {
    const rawFrozen = run.engineState?.evalExperiment?.blind?.firstOutput?.artifactBundle;
    const resolvedFrozen = resolveImportedBundleRef(run, rawFrozen);
    const frozenRef = resolvedFrozen?.ref;
    const unexportedForeignSnapshot = Boolean(
      run.importProvenance && resolvedFrozen && !resolvedFrozen.mapped,
    );
    if (
      frozenRef &&
      !unexportedForeignSnapshot &&
      frozenRef.bundleDigest !== primaryRef?.bundleDigest
    ) {
      await mergeRetainedBundleArtifacts(byPath, run, frozenRef, strict);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Resolve specific artifact paths directly (disk first so local mutations are detected,
 * then the specified retained bundle when staging media was released) without being
 * displaced by the 2,000-file directory scan cap.
 */
export async function resolveResultPackageArtifactsByPath(
  taskDir: string,
  run: ResultPackageArtifactRun,
  artifactPaths: readonly string[],
  options?: ScanResultPackageArtifactsOptions,
): Promise<FamilyObservabilityArtifact[]> {
  const uniquePaths = [...new Set(artifactPaths)].sort((a, b) => a.localeCompare(b));
  const ref =
    options?.bundleRef === undefined
      ? (run.artifactBundle ?? run.output?.artifactBundle)
      : options.bundleRef;
  let bundle: RetainedRunBundleSnapshot | undefined;
  const resolved: FamilyObservabilityArtifact[] = [];

  for (const relativePath of uniquePaths) {
    if (!isSafeArtifactRelativePath(relativePath) || GATEWAY_OWNED_ARTIFACTS.has(relativePath)) {
      continue;
    }
    if (options?.preferBundle && ref) {
      if (bundle === undefined) {
        bundle = await readRetainedBundleFor(ref, run.id);
      }
      const retained = await resolveVerifiedRetainedArtifact(bundle, run, relativePath);
      if (retained) {
        resolved.push(retained);
        continue;
      }
    }
    const full = path.join(taskDir, relativePath);
    let diskStat: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      diskStat = await stat(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    if (diskStat?.isFile()) {
      resolved.push({
        runId: run.id,
        familyId: run.familyId,
        path: relativePath,
        purpose: inferArtifactPurpose(relativePath.slice('artifacts/'.length)),
        source: 'task-artifact',
        sizeBytes: diskStat.size,
        sha256: await streamSha256File(full),
      });
      continue;
    }
    if (!ref || options?.preferBundle) continue;
    if (bundle === undefined) {
      bundle = await readRetainedBundleFor(ref, run.id);
    }
    const retained = await resolveVerifiedRetainedArtifact(bundle, run, relativePath);
    if (retained) resolved.push(retained);
  }
  return resolved;
}

/**
 * Serve a retained run artifact from `ref`, falling back to the frozen blind-eval
 * first-output bundle when a subsequent judge capture replaced the current run bundle
 * without carrying the worker's media forward.
 */
export async function resolveRetainedRunEntryWithEvalFallback(input: {
  run: Run;
  ref: RunArtifactBundleRef;
  artifactPath: string;
  requested: string;
  allowEvalFallback: boolean;
  expectedDigest?: string | null;
  metadataOnly: boolean;
}): Promise<{ entry: ResolvedRunBundleEntry; ref: RunArtifactBundleRef; artifactPath: string }> {
  const frozenRef = input.allowEvalFallback
    ? input.run.engineState?.evalExperiment?.blind?.firstOutput?.artifactBundle
    : undefined;
  const canTryFrozen = Boolean(frozenRef && frozenRef.bundleDigest !== input.ref.bundleDigest);
  const resolveFrozen = async () => {
    const resolvedRef = retainedRunBundleRef(input.run, undefined, frozenRef!.bundleDigest);
    const entry = await resolveRunBundleEntry({
      store: await runBundleStoreFor(resolvedRef),
      ref: resolvedRef,
      runId: input.run.id,
      path: input.requested,
      metadataOnly: input.metadataOnly,
    });
    if (!digestMatchesExpected(entry.sha256, input.expectedDigest)) {
      throw new Error('This artifact link refers to a different retained snapshot.');
    }
    return { entry, ref: resolvedRef, artifactPath: input.requested };
  };

  let primary: ResolvedRunBundleEntry;
  try {
    primary = await resolveRunBundleEntry({
      store: await runBundleStoreFor(input.ref),
      ref: input.ref,
      runId: input.run.id,
      path: input.artifactPath,
      metadataOnly: input.metadataOnly,
    });
  } catch (error) {
    if (!canTryFrozen || !isMissingRetainedEntryError(error)) throw error;
    return resolveFrozen();
  }
  if (digestMatchesExpected(primary.sha256, input.expectedDigest)) {
    return { entry: primary, ref: input.ref, artifactPath: input.artifactPath };
  }
  if (canTryFrozen) {
    try {
      return await resolveFrozen();
    } catch (error) {
      if (!isMissingRetainedEntryError(error)) throw error;
    }
  }
  throw new Error('This artifact link refers to a different retained snapshot.');
}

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

export function visualEvidenceFromArtifacts(
  artifacts: FamilyObservabilityArtifact[],
  run: Pick<Run, 'id'>,
): EvalMedia[] {
  return artifacts.flatMap((artifact) => {
    const role = mediaRoleForArtifact(artifact);
    if (!role) return [];
    return [
      {
        role,
        artifact,
        source: 'eval-run',
        sourceRunId: run.id,
      } satisfies EvalMedia,
    ];
  });
}
