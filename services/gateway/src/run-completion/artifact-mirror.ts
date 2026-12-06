import { createHash } from 'node:crypto';
import { type Dirent, existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_TASK_DIR,
  isInternalRunArtifactPath,
  isRunArtifactMediaPath,
  RecordedEvidenceReadError,
  type ReviewDiffSnapshot,
  type Run,
  SUBTASKS_DIR,
} from '@farmslot/protocol';
import { TASK_DIRECTORY_LAYOUT } from '@farmslot/protocol/task-layout';

import { removeStaleArtifactDirectory } from '../core/artifact-cleanup.js';
import {
  isGatewayOwnedArtifactMirrorEntry,
  isGatewayOwnedArtifactPath,
} from '../core/artifact-copy-policy.js';
import {
  getOrchestratorTaskRoot,
  loadProjectVars,
  loadSlotVars,
  resolveProjectTaskDirName,
  resolveTaskRelDir,
} from '../core/config.js';
import { execArgvOnSlot } from '../core/exec.js';
import { assertHeavyWriteRoom } from '../core/heavy-write-room.js';
import {
  type LatestValidRecipeRunPointer,
  sanitizeLatestValidRecipeRunPointer,
} from '../core/index.js';
import {
  slotCopyDir,
  slotCopyFile,
  slotFileExists,
  slotListDir,
  type SlotLocality,
  slotReadFile,
  slotRealpath,
  slotStat,
  type SlotWriteFileEntry,
  slotWriteFiles,
} from '../core/slot-io.js';
import {
  invalidateArtifactTextCache,
  invalidateLiveRecipeContextMemo,
  parseTypedArtifactManifestRefs,
} from '../live-recipe/context.js';
import { parseQaResult } from '../qa/completion.js';
import { captureRunResources, publishRunResources } from '../resources/run-changes.js';
import { readAcceptanceStatusLedger } from '../tasks/acceptance-status.js';
import { mirrorWorkerProgress } from '../tasks/progress-mirror.js';
import { WORKER_MIRROR_SUFFIX } from '../tasks/sidecars.js';

import {
  type EvidenceManifest,
  evidenceManifestArtifactPaths,
  normalizeEvidenceManifestArtifactPath,
} from './evidence-manifest.js';
import { PR_BODY_ARTIFACT, PR_PROSE_ARTIFACT } from './pr-body-render.js';
import {
  publicationBaselineContext,
  type PublicationManifestReadIO,
  readSelectedPublicationManifest,
  resolvePublicationManifest,
} from './publication-artifacts.js';
import {
  assertPublishPackageWithinCaps,
  gateReviewArtifactPaths,
  prBodyCitedArtifactPaths,
  promotedSnapshotLinkEntries,
  scanPublishPackage,
  selectPublishPackageEntries,
} from './publish-package-scope.js';
import type { RunArtifactAcquisition } from './retained-artifacts.js';
import { assertTaskActionInputsComplete } from './task-action-inputs.js';

// Push only executable recipe inputs (recipe.json + recipe-library/) from
// the gateway-owned mirror to a slot's worker task dir, so a run loaded onto
// the slot (slot-side run loader / activate) can be replayed there. Evidence
// (screenshots/videos) is intentionally NOT synced — only what execution needs,
// so this stays lightweight (a handful of small JSON files). The slot-io layer
// handles local and remote nodes transparently. Best-effort by nature: a run
// with no mirrored recipe simply has nothing to push (existsSync guards), so
// the recipe-replay gate then accurately reports it as unavailable; real IO
// failures propagate to the caller rather than being swallowed.
export async function pushRunRecipeToSlot(
  run: Run,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<number> {
  if (!run.taskFile) return 0;
  const pv = await loadProjectVars(run.project).catch(() => null);
  const taskRelDir = resolveTaskRelDir(
    run.taskFile,
    getOrchestratorTaskRoot(run.project, pv?.projectJson ?? null),
  );
  if (taskRelDir === null) return 0;
  const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
  const localArtifactsDir = path.join(path.dirname(run.taskFile), 'artifacts');
  const workerArtifactsDir = path.join(vars.remoteRepo, taskDirName, taskRelDir, 'artifacts');

  // One batch write (base64) — slotWriteFiles creates parent dirs, so it works
  // even when the slot has never run this task (no temp/tasks/.../artifacts/ yet).
  const files: SlotWriteFileEntry[] = [];
  const localRecipe = path.join(localArtifactsDir, 'recipe.json');
  const inheritedRecipe = path.join(
    path.dirname(run.taskFile),
    'inputs',
    'inherited',
    'recipe.json',
  );
  if (existsSync(localRecipe)) {
    files.push({ path: 'recipe.json', content: (await readFile(localRecipe)).toString('base64') });
  } else if (existsSync(inheritedRecipe)) {
    files.push({
      path: 'recipe.json',
      content: (await readFile(inheritedRecipe)).toString('base64'),
    });
  }
  const localLibraryDir = path.join(localArtifactsDir, 'recipe-library');
  if (existsSync(localLibraryDir)) {
    await collectRecipeLibraryFiles(localLibraryDir, '', files, 'recipe-library');
  }
  const localActions = path.join(
    path.dirname(run.taskFile),
    TASK_DIRECTORY_LAYOUT.taskActions.relativePath,
  );
  if (existsSync(localActions))
    await collectRecipeLibraryFiles(
      localActions,
      '',
      files,
      path.posix.relative(
        TASK_DIRECTORY_LAYOUT.artifacts.relativePath,
        TASK_DIRECTORY_LAYOUT.taskActions.relativePath,
      ),
    );
  if (files.length === 0) return 0;
  await slotWriteFiles(vars, workerArtifactsDir, files);
  console.log(
    `[run-completion] synced recipe inputs (${files.length} file(s)) to ${vars.slotId} for run ${run.id.slice(0, 8)}`,
  );
  return files.length;
}

async function collectRecipeLibraryFiles(
  root: string,
  relativeDir: string,
  files: SlotWriteFileEntry[],
  prefix: string,
): Promise<void> {
  for (const entry of await readdir(path.join(root, relativeDir))) {
    const relativePath = path.join(relativeDir, entry);
    const fullPath = path.join(root, relativePath);
    const info = await lstat(fullPath);
    if (info.isDirectory()) {
      await collectRecipeLibraryFiles(root, relativePath, files, prefix);
    } else if (info.isFile()) {
      files.push({
        path: path.join(prefix, relativePath),
        content: (await readFile(fullPath)).toString('base64'),
        mode: info.mode & 0o777,
      });
    }
  }
}

export function shouldClearLocalRecipeRunCache(
  workerPointerExists: boolean,
  promotedPointer: LatestValidRecipeRunPointer | null,
): boolean {
  return !workerPointerExists && !promotedPointer;
}

export const ARTIFACT_MIRROR_COPY_CONCURRENCY = 8;

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasError) {
        const index = nextIndex;
        if (index >= items.length) return;
        nextIndex += 1;
        try {
          await worker(items[index]!);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
          return;
        }
      }
    }),
  );
  if (hasError) throw firstError;
}

// ─── Artifact copy ───

async function pruneWorkerOwnedArtifactMirror(
  localArtifactsDir: string,
  options: { preserveRecipeRuns: boolean; retainedPaths: ReadonlySet<string> },
  relativeDir = '',
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(path.join(localArtifactsDir, relativeDir), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (!relativeDir && isGatewayOwnedArtifactMirrorEntry(entry.name)) continue;
    if (!relativeDir && options.preserveRecipeRuns && entry.name === 'recipe-runs') continue;
    const relativePath = path.posix.join(relativeDir, entry.name);
    if (entry.isFile() && options.retainedPaths.has(relativePath)) continue;
    if (
      entry.isDirectory() &&
      [...options.retainedPaths].some((file) => file.startsWith(`${relativePath}/`))
    ) {
      await pruneWorkerOwnedArtifactMirror(localArtifactsDir, options, relativePath);
    } else {
      await rm(path.join(localArtifactsDir, relativePath), { recursive: true, force: true });
    }
  }
}

function workerPublicationReadIO(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): PublicationManifestReadIO {
  return {
    readText: async (file) =>
      (await slotFileExists(vars, file)) ? slotReadFile(vars, file) : null,
  };
}

// Paths (relative to artifacts/) named by the worker's evidence manifest, of
// any type (the acceptance fallback links logs and JSON as evidence), read
// before the mirror so the size guard counts them. An unreadable or invalid
// manifest names nothing here; the manifest copy step reports it as before.
async function workerEvidenceManifestPaths(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  workerArtifactsDir: string,
): Promise<string[]> {
  const { extractEvidenceManifestReferencedPaths } =
    await import('../live-recipe/artifact-filters.js');
  const retainedDeclaration = path.join(workerArtifactsDir, 'evidence-manifest.json');
  const retainedReferences = (await slotFileExists(vars, retainedDeclaration))
    ? extractEvidenceManifestReferencedPaths(
        await slotReadFile(vars, retainedDeclaration),
        retainedDeclaration,
      )
    : [];
  let manifest: EvidenceManifest | null;
  try {
    manifest = await readSelectedPublicationManifest(
      path.dirname(workerArtifactsDir),
      workerPublicationReadIO(vars),
    );
  } catch (error) {
    if (!(error instanceof RecordedEvidenceReadError)) throw error;
    console.warn(`[artifact-mirror] ${error.code}: ${error.message}`);
    manifest = null;
  }
  // Retention includes explicitly referenced history; it does not select publication proof.
  return [
    ...new Set([
      ...retainedReferences,
      ...evidenceManifestArtifactPaths(manifest, { mediaOnly: false }).map((artifactPath) =>
        artifactPath.slice('artifacts/'.length),
      ),
    ]),
  ];
}

async function workerRecipeArtifactPaths(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  workerArtifactsDir: string,
  roots: readonly string[],
): Promise<string[]> {
  const paths = new Set<string>();
  for (const root of new Set(roots)) {
    const file = path.join(workerArtifactsDir, root, 'artifact-manifest.json');
    if (!(await slotFileExists(vars, file))) continue;
    const refs = parseTypedArtifactManifestRefs(await slotReadFile(vars, file), file, root);
    for (const ref of refs ?? []) {
      paths.add(ref.path.slice('artifacts/'.length));
      if (ref.timelinePath) paths.add(ref.timelinePath.slice('artifacts/'.length));
    }
  }
  return [...paths];
}

async function retainedEvidenceManifest(
  taskDir: string,
  io?: PublicationManifestReadIO,
): Promise<EvidenceManifest | null> {
  try {
    return (await resolvePublicationManifest(taskDir, io))?.manifest ?? null;
  } catch (error) {
    if (!(error instanceof RecordedEvidenceReadError)) throw error;
    // Retention keeps failed/old output readable. Publication still refuses this selection.
    console.warn(`[artifact-mirror] ${error.code}: ${error.message}`);
    return null;
  }
}

// realpath codes for a link with no target: dangling, looping, or through a file.
const UNRESOLVABLE_LINK_CODES = new Set(['ENOENT', 'ELOOP', 'ENOTDIR']);

// Media paths (relative to artifacts/) the worker's PR body and prose cite as
// local files. Publication uploads them and rewrites the links, and a body
// still citing a local path fails FINALIZE, so they belong in the package
// even without a manifest entry.
async function workerPrBodyCitedPaths(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  workerArtifactsDir: string,
): Promise<string[]> {
  const cited = new Set<string>();
  for (const name of [PR_BODY_ARTIFACT, PR_PROSE_ARTIFACT]) {
    const bodyPath = path.join(workerArtifactsDir, name);
    if (!(await slotFileExists(vars, bodyPath))) continue;
    for (const cite of prBodyCitedArtifactPaths(await slotReadFile(vars, bodyPath))) {
      cited.add(cite);
    }
  }
  return [...cited];
}

async function copyEvidenceManifestReferencedArtifacts(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  workerArtifactsDir: string,
  localArtifactsDir: string,
  manifest: EvidenceManifest | null | undefined,
  progress?: { runId?: string; slotId?: string },
  retainedPaths: readonly string[] = [],
  beforeCopy?: import('../core/slot-io.js').SlotCopyAdmission,
): Promise<number> {
  const paths = [
    ...new Set([
      ...evidenceManifestArtifactPaths(manifest, { mediaOnly: false }),
      ...retainedPaths.map((file) => `artifacts/${file}`),
    ]),
  ];
  const mediaPaths = new Set(paths.filter((file) => isRunArtifactMediaPath(file)));
  let copied = 0;
  for (const artifactPath of paths) {
    // Media is the PR evidence, so a bad media reference fails the mirror.
    // Other named files (logs, JSON) are linked, not published, and were never
    // checked; an internal or missing one is skipped with a warning.
    const required = mediaPaths.has(artifactPath);
    const relativePath = artifactPath.slice('artifacts/'.length);
    const workerPath = path.join(workerArtifactsDir, relativePath);
    const problem = isGatewayOwnedArtifactPath(artifactPath)
      ? 'gateway-owned'
      : isInternalRunArtifactPath(artifactPath)
        ? 'internal'
        : (await slotFileExists(vars, workerPath))
          ? null
          : 'missing';
    if (problem && required) {
      throw new Error(`evidence-manifest references ${problem} artifact: ${artifactPath}`);
    }
    if (problem) {
      console.warn(
        `[run-completion] evidence-manifest names ${problem} file ${artifactPath}; not mirrored`,
      );
      continue;
    }
    const localPath = path.join(localArtifactsDir, relativePath);
    await mkdir(path.dirname(localPath), { recursive: true });
    if (
      await slotCopyFile(vars, workerPath, localPath, {
        skipUnchanged: true,
        phase: 'mirror',
        runId: progress?.runId,
        slotId: progress?.slotId ?? vars.slotId,
        label: relativePath,
        beforeCopy,
      })
    )
      copied += 1;
  }
  return copied;
}

// Sync slot-side artifacts -> orchestrator mirror. Throws on copy failure so
// explicit user-triggered callers (run.refreshMirror) can surface the error.
// Best-effort callers must wrap in their own try/catch (see complete()).
export interface ArtifactMirrorOptions {
  acquisition?: RunArtifactAcquisition;
  /** Completion requires source artifacts even when none need transferring. */
  requireSourceArtifacts?: boolean;
  /**
   * An empty source package copies and prunes nothing, so files already mirrored to the
   * gateway (such as the task's frozen runtime receipt) stay for the capture.
   */
  keepMirrorWithoutSource?: boolean;
  /**
   * Called when the mirror can take nothing from the slot: the package is empty, or the
   * task has no slot or no locatable task directory there.
   */
  onEmptySource?: () => void;
  /** Publication callers validate the same selected attempt before any copy. */
  forPublication?: boolean;
  publicationComparison?: ReviewDiffSnapshot;
}

/** Inspect local inventory changes without rereading image or recording bytes. */
async function artifactMirrorSignature(directory: string): Promise<string> {
  const digest = createHash('sha256');
  async function visit(dir: string, relative = ''): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      // A mirror can have no artifacts yet, or concurrently prune a directory.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      const relativePath = path.posix.join(relative, entry.name);
      const info = await lstat(fullPath, { bigint: true }).catch((error: unknown) => {
        // Another mirror may remove an entry between the listing and stat.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) continue;
      digest.update(
        JSON.stringify([
          relativePath,
          info.mode.toString(),
          info.size.toString(),
          info.mtimeNs.toString(),
          info.ctimeNs.toString(),
        ]),
      );
      if (info.isDirectory()) await visit(fullPath, relativePath);
    }
  }
  await visit(directory);
  return digest.digest('hex');
}

export async function refreshArtifactMirror(
  run: Run,
  options: ArtifactMirrorOptions = {},
): Promise<number> {
  if (!run.slotId || !run.taskFile) {
    if (options.requireSourceArtifacts)
      throw new Error('artifact mirror refresh has no source artifacts');
    options.onEmptySource?.();
    return 0;
  }

  const vars = await loadSlotVars(run.slotId);
  const beforeCopy = options.acquisition?.beforeCopy(vars);
  const taskDir = path.dirname(run.taskFile);
  const pv = await loadProjectVars(run.project).catch(() => null);
  const taskRelDir = resolveTaskRelDir(
    run.taskFile,
    getOrchestratorTaskRoot(run.project, pv?.projectJson ?? null),
  );
  if (taskRelDir === null) {
    if (options.requireSourceArtifacts)
      throw new Error('artifact mirror refresh has no source artifacts');
    options.onEmptySource?.();
    return 0;
  }

  const taskDirName = pv ? resolveProjectTaskDirName(pv.projectJson) : DEFAULT_TASK_DIR;
  const workerTaskDir = path.join(vars.remoteRepo, taskDirName, taskRelDir);
  const workerArtifactsDir = path.join(workerTaskDir, 'artifacts');
  const localArtifactsDir = path.join(taskDir, 'artifacts');
  // The attempt the publication selected. Only its task-action references gate
  // publication; the other retained roots are evidence, not the claim. They had
  // no other reader here, so the flattened root list is gone with them.
  let publicationSelectedRoot: string | null = null;
  if (options.forPublication) {
    const publication = await resolvePublicationManifest(
      workerTaskDir,
      workerPublicationReadIO(vars),
      workerArtifactsDir,
      run.recordedEvidenceContractVersion ?? 0,
      // Newly declared attempts are not in any earlier capture yet.
      publicationBaselineContext(run, null, options.publicationComparison),
    );
    publicationSelectedRoot = publication?.selectedArtifactRoot ?? null;
  }
  const workerPointerPath = path.join(workerArtifactsDir, 'latest-valid-recipe-run.json');
  const workerPointerExists = await slotFileExists(vars, workerPointerPath);
  let promotedPointer: LatestValidRecipeRunPointer | null = null;
  if (workerPointerExists) {
    try {
      promotedPointer = sanitizeLatestValidRecipeRunPointer(
        JSON.parse(await slotReadFile(vars, workerPointerPath)) as LatestValidRecipeRunPointer,
      );
      if (!promotedPointer) {
        console.warn(
          `[run-completion] preserving local recipe-runs cache because promoted pointer is invalid at ${workerPointerPath}`,
        );
      }
    } catch (error) {
      promotedPointer = null;
      console.warn(
        `[run-completion] preserving local recipe-runs cache because promoted pointer could not be parsed at ${workerPointerPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Plan the publish package, and the promoted snapshot copied after it, on
  // the worker before touching the local mirror: an oversized mirror fails
  // here, in one exec, with the previous mirror intact. Copy failures below
  // also reject this refresh; a partially copied artifact mirror is not
  // trustworthy. recipe-runs history is copied separately (promoted snapshot only).
  const workerArtifactsExist = await slotFileExists(vars, workerArtifactsDir);
  const evidencePaths = workerArtifactsExist
    ? await workerEvidenceManifestPaths(vars, workerArtifactsDir)
    : [];
  const snapshotRoot = promotedPointer?.relativeArtifactRoot ?? null;
  // Retain the recorded package's complete index, independently of PR curation.
  // Unindexed screenshots remain excluded as raw recorder spool.
  const manifestPaths = [
    ...new Set([
      ...evidencePaths,
      ...(await workerRecipeArtifactPaths(vars, workerArtifactsDir, [
        ...(snapshotRoot ? [snapshotRoot] : []),
        ...referencedRecipeRunRoots(evidencePaths),
      ])),
    ]),
  ];
  const citedPaths = workerArtifactsExist
    ? await workerPrBodyCitedPaths(vars, workerArtifactsDir)
    : [];
  // Artifact-only QA can declare packages deeper than publication discovery,
  // plus state AC files outside recipe roots. Copy the existing contracts'
  // named closure so output recapture does not prune its own required proof.
  const outputPaths: string[] = [];
  const qaResultPath = path.join(workerArtifactsDir, 'qa-result.json');
  if (
    run.flowType === 'qa' &&
    run.completionPolicy === 'artifact-only' &&
    (await slotFileExists(vars, qaResultPath))
  ) {
    const head = await execArgvOnSlot(vars, ['git', 'rev-parse', 'HEAD']);
    if (head.exitCode !== 0) throw new Error('QA output source HEAD is unavailable');
    const qa = parseQaResult(
      JSON.parse(await slotReadFile(vars, qaResultPath)),
      run,
      head.stdout.trim(),
    );
    outputPaths.push(qa.suitePath, qa.scope.path, ...Object.values(qa.packages));
    const acceptance = await readAcceptanceStatusLedger(vars, workerTaskDir);
    for (const row of acceptance?.criteria ?? []) {
      for (const evidence of row.evidence) {
        const normalized = normalizeEvidenceManifestArtifactPath(evidence, { mediaOnly: false });
        if (!normalized) throw new Error('QA state evidence must stay inside task artifacts');
        outputPaths.push(normalized.replace(/^artifacts\//, ''));
      }
    }
  }
  const namedPaths = [
    // Executable inputs are a named closure, even below the package marker depth.
    path.posix.relative(
      TASK_DIRECTORY_LAYOUT.artifacts.relativePath,
      TASK_DIRECTORY_LAYOUT.taskActions.relativePath,
    ),
    ...manifestPaths,
    ...referencedRecipeRunRoots(manifestPaths),
    ...citedPaths,
    ...outputPaths,
    ...gateReviewArtifactPaths(run),
  ];
  const scan = workerArtifactsExist
    ? await scanPublishPackage(vars, workerArtifactsDir, {
        namedPaths,
        snapshotRoot,
      })
    : { entries: [], links: [], truncated: false };
  const inSnapshot = (entryPath: string) =>
    snapshotRoot !== null && entryPath.startsWith(`${snapshotRoot}/`);
  // A link that dangles or loops has no real path and is skipped, as
  // slotCopyDir skips it; any other failure (a broken transport to the slot)
  // means the count is unknown, so the refresh fails.
  const workerRealpath = (relativePath: string) =>
    slotRealpath(vars, path.join(workerArtifactsDir, relativePath)).catch((error: unknown) => {
      if (UNRESOLVABLE_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return null;
      throw error;
    });
  const packaged = selectPublishPackageEntries(
    scan.entries.filter((entry) => !inSnapshot(entry.path)),
    namedPaths,
  );
  // A cited media symlink is copied as its target, like a manifest-named one,
  // when the target stays inside artifacts/.
  const citedLinks = scan.links.filter((link) => citedPaths.includes(link));
  const artifactsRealPath =
    citedLinks.length > 0 ? await slotRealpath(vars, workerArtifactsDir) : '';
  for (const link of citedLinks) {
    const target = await workerRealpath(link);
    if (!target?.startsWith(`${artifactsRealPath}${path.sep}`)) continue;
    const info = await slotStat(vars, target);
    if (info.isFile) packaged.entries.push({ path: link, bytes: info.size, sourcePath: target });
  }
  const snapshotEntries = snapshotRoot
    ? [
        ...scan.entries.filter((entry) => inSnapshot(entry.path)),
        ...(await promotedSnapshotLinkEntries(scan, snapshotRoot, workerRealpath)),
      ]
    : [];
  assertPublishPackageWithinCaps([...packaged.entries, ...snapshotEntries], workerArtifactsDir, {
    truncated: scan.truncated,
  });
  if (options.requireSourceArtifacts && packaged.entries.length + snapshotEntries.length === 0) {
    throw new Error('artifact mirror refresh has no source artifacts');
  }
  if (options.keepMirrorWithoutSource && packaged.entries.length + snapshotEntries.length === 0) {
    options.onEmptySource?.();
    return 0;
  }
  const packagedPaths = new Set(packaged.entries.map((entry) => entry.path));
  const skippedLinks = scan.links.filter(
    (link) => !inSnapshot(link) && !manifestPaths.includes(link) && !packagedPaths.has(link),
  );
  if (packaged.dropped.length > 0 || skippedLinks.length > 0) {
    console.warn(
      `[run-completion] publish package for run ${run.id.slice(0, 8)} left out ` +
        `${packaged.dropped.length} top-level file(s) that are not text or media` +
        `${packaged.dropped.length > 0 ? ` (${packaged.dropped.join(', ')})` : ''} and ` +
        `${skippedLinks.length} symlink(s)${skippedLinks.length > 0 ? ` (${skippedLinks.join(', ')})` : ''}`,
    );
  }
  const clearLocalRecipeRuns = shouldClearLocalRecipeRunCache(workerPointerExists, promotedPointer);
  const explicitlyReferenced = new Set([...manifestPaths, ...citedPaths]);
  const pruneOptions = {
    preserveRecipeRuns: !clearLocalRecipeRuns,
    retainedPaths: new Set(
      [...packaged.entries, ...snapshotEntries]
        .map((entry) => entry.path)
        .filter(
          (file) =>
            (!file.startsWith('screenshots/') &&
              !(snapshotRoot && file.startsWith(`${snapshotRoot}/screenshots/`))) ||
            explicitlyReferenced.has(file),
        ),
    ),
  };
  const before = await artifactMirrorSignature(localArtifactsDir);
  const copy = async (): Promise<number> => {
    // Checked before the per-file mkdirs, which would otherwise recreate a missing storage root.
    await assertHeavyWriteRoom(localArtifactsDir);
    await pruneWorkerOwnedArtifactMirror(localArtifactsDir, pruneOptions);
    const transferMeta = { runId: run.id, slotId: run.slotId ?? vars.slotId };
    const manifestNamed = new Set(manifestPaths);
    let copied = 0;
    // Manifest-named files are copied (and checked) by the manifest step below.
    // Every entry in `entriesToCopy` has a distinct path (deduplicated by scan),
    // so concurrent `slotCopyFile` and `beforeCopy` calls touch disjoint paths;
    // on failure, in-flight workers settle before the first error is rethrown.
    const entriesToCopy = packaged.entries.filter((entry) => !manifestNamed.has(entry.path));
    const uniqueDirs = new Set(
      entriesToCopy.map((entry) => path.dirname(path.join(localArtifactsDir, entry.path))),
    );
    await runWithBoundedConcurrency(
      [...uniqueDirs],
      ARTIFACT_MIRROR_COPY_CONCURRENCY,
      async (dir) => {
        await mkdir(dir, { recursive: true });
      },
    );
    await runWithBoundedConcurrency(
      entriesToCopy,
      ARTIFACT_MIRROR_COPY_CONCURRENCY,
      async (entry) => {
        const localPath = path.join(localArtifactsDir, entry.path);
        if (
          await slotCopyFile(
            vars,
            entry.sourcePath ?? path.join(workerArtifactsDir, entry.path),
            localPath,
            {
              skipUnchanged: true,
              phase: 'mirror',
              ...transferMeta,
              label: `artifacts/${entry.path}`,
              beforeCopy,
            },
          )
        )
          copied += 1;
      },
    );
    // Defensive cleanup for stale local mirrors created before screenshots/ was excluded.
    // Pruning above retains only explicitly selected raw files, not the spool.
    if (promotedPointer) {
      const promotedLocalRoot = path.join(localArtifactsDir, promotedPointer.relativeArtifactRoot);
      // Promoted snapshot copy failures also reject so callers never publish a
      // mixed current/promoted evidence view.
      copied += await slotCopyDir(
        vars,
        path.join(workerArtifactsDir, promotedPointer.relativeArtifactRoot),
        promotedLocalRoot,
        {
          excludeTopLevel: ['screenshots'],
          skipUnchanged: true,
          phase: 'mirror',
          ...transferMeta,
          labelPrefix: promotedPointer.relativeArtifactRoot,
          beforeCopy,
        },
      );
      // Defensive cleanup for stale promoted mirrors created before screenshots/ was excluded.
      await pruneWorkerOwnedArtifactMirror(
        localArtifactsDir,
        pruneOptions,
        `${promotedPointer.relativeArtifactRoot}/screenshots`,
      );
    } else if (clearLocalRecipeRuns) {
      await removeStaleArtifactDirectory(path.join(localArtifactsDir, 'recipe-runs'));
    }
    // Snapshot cleanup excludes the raw spool; restore the selected originals
    // afterward so those explicit references survive that cleanup.
    copied += await copyEvidenceManifestReferencedArtifacts(
      vars,
      workerArtifactsDir,
      localArtifactsDir,
      run.taskFile ? await retainedEvidenceManifest(path.dirname(run.taskFile)) : null,
      transferMeta,
      manifestPaths,
      beforeCopy,
    );
    if (copied > 0) {
      console.log(`[run-completion] copied ${copied} artifact(s) from worker`);
    }

    // Assumption: recipe-runs are only pruned after the promoted snapshot is copied,
    // and readers should tolerate a brief overlap while stale entries are removed.
    await pruneRecipeRunHistory(localArtifactsDir, namedPaths);

    // Drop the live-recipe-context caches whether or not we copied — pruneRecipeRunHistory
    // can delete recipe-runs/<id>/summary.json + recipe.json even when copy was a no-op
    // (e.g. promoted pointer changed but underlying files matched). Cached entries for
    // those just-deleted files would otherwise serve "alive" status for up to 5s.
    // Clear BOTH the local prefix (orchestrator-side reads) AND the worker prefix
    // (loadLiveRecipeContextForRun tries the worker artifact root first via
    // shouldPreferLocalPortableArtifacts), scoped to this run's slotId so we don't
    // disturb other slots' cache entries.
    invalidateArtifactTextCache(localArtifactsDir, run.slotId);
    invalidateArtifactTextCache(workerArtifactsDir, run.slotId);
    invalidateLiveRecipeContextMemo(run.id);

    if (options.forPublication) {
      // A superseded attempt records the library digest it ran against, so
      // flattening every root made publication expect two digests and refuse a
      // run whose selected attempt was correct (TAT-4671: expected <new>,
      // <stale>, found <new>). Validate the selected attempt alone; retained
      // attempts are never pruned to make this pass.
      const summaries: unknown[] = [];
      for (const root of publicationSelectedRoot ? [publicationSelectedRoot] : ['']) {
        const summary = path.join(localArtifactsDir, root, 'summary.json');
        try {
          summaries.push(JSON.parse(await readFile(summary, 'utf8')));
        } catch (error) {
          if (
            !publicationSelectedRoot &&
            error instanceof Error &&
            'code' in error &&
            error.code === 'ENOENT'
          )
            continue;
          throw error;
        }
      }
      await assertTaskActionInputsComplete(taskDir, summaries);
    }

    await mirrorWorkerSubtasks(vars, workerTaskDir, taskDir, { transfer: transferMeta });
    await mirrorWorkerProgress(vars, workerTaskDir, taskDir, run, {
      skipUnchanged: true,
      phase: 'mirror',
      ...transferMeta,
      beforeCopy,
    });
    return copied;
  };
  let copied = 0;
  let failure: unknown;
  let failed = false;
  try {
    copied = await copy();
  } catch (error) {
    // A failed copy can still remove or replace files. Publish those readable effects first.
    failed = true;
    failure = error;
  }
  let after: string;
  try {
    after = await artifactMirrorSignature(localArtifactsDir);
  } catch (error) {
    // Unknown final inventory requires a refetch rather than leaving old facts ready.
    publishRunResources(captureRunResources(run));
    if (failed)
      throw new AggregateError([failure, error], 'Artifact mirror and inventory inspection failed');
    throw error;
  }
  if (copied > 0 || before !== after) publishRunResources(captureRunResources(run));
  if (failed) throw failure;
  return copied;
}

export interface MirrorWorkerSubtasksOptions {
  /** Transfer telemetry for the chunked path. A review workspace has no slot. */
  transfer?: { runId?: string; slotId?: string };
  /**
   * Destination basename for one worker file. Defaults to `<entry>.worker`, the
   * orchestrator-copy convention: those files sit beside the gateway's own
   * `CHECKLIST.md`, so the suffix is what says which side wrote them. A mirror
   * whose whole directory is the worker's copy — the review-workspace view —
   * passes identity instead, so `subtasks/index.json`'s own
   * `subtasks/<id>.md` paths still resolve inside it.
   */
  destinationName?: (entry: string) => string;
}

/**
 * Mirror every child checklist unit file (ADR-060) into a target task directory,
 * by default as `subtasks/<name>.worker`, the same pattern as `TASK.md.worker`.
 *
 * Driven by a directory listing rather than a fixed name list: child ids are
 * chosen by the worker at registration, so the gateway cannot know the names in
 * advance. Child files are worker-owned — `isGatewayOwnedArtifactMirrorEntry`
 * does not claim them — so the destination naming is what keeps the mirror from
 * looking like a file the gateway authored.
 *
 * Returns how many files were copied.
 */
export async function mirrorWorkerSubtasks(
  vars: SlotLocality,
  workerTaskDir: string,
  taskDir: string,
  options: MirrorWorkerSubtasksOptions = {},
): Promise<number> {
  const transferMeta = options.transfer ?? {};
  const destinationName =
    options.destinationName ?? ((entry: string) => `${entry}${WORKER_MIRROR_SUFFIX}`);
  const workerSubtasksDir = path.join(workerTaskDir, SUBTASKS_DIR);
  if (!(await slotFileExists(vars, workerSubtasksDir))) return 0;
  const entries = await slotListDir(vars, workerSubtasksDir);
  if (entries.length === 0) return 0;
  const localSubtasksDir = path.join(taskDir, SUBTASKS_DIR);
  await mkdir(localSubtasksDir, { recursive: true });
  let copied = 0;
  for (const entry of entries) {
    // A leftover mirror copied back by an earlier dispatch is not worker output.
    if (entry.endsWith(WORKER_MIRROR_SUFFIX)) continue;
    const workerPath = path.join(workerSubtasksDir, entry);

    // The ONE expected failure between the listing above and this stat is the
    // entry disappearing: `mark` writes atomically (temp file plus rename), so a
    // listing can name a temp file that is gone a moment later. Every other stat
    // failure (permissions, a broken transport to the slot) means the mirror is
    // incomplete and must not be reported as a clean completion.
    let info: Awaited<ReturnType<typeof slotStat>>;
    try {
      info = await slotStat(vars, workerPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        console.warn(
          `[run-completion] ${SUBTASKS_DIR}/${entry} disappeared between listing and stat — skipping`,
        );
        continue;
      }
      throw err;
    }
    if (!info.isFile) {
      // A child unit is a flat pair of files plus the index; a nested directory
      // is not part of the contract, so it is reported rather than walked.
      console.warn(`[run-completion] skipping non-file ${SUBTASKS_DIR}/ entry ${entry}`);
      continue;
    }
    const destination = destinationName(entry);
    if (
      await slotCopyFile(vars, workerPath, path.join(localSubtasksDir, destination), {
        skipUnchanged: true,
        phase: 'mirror',
        ...transferMeta,
        label: `${SUBTASKS_DIR}/${destination}`,
      })
    )
      copied += 1;
  }
  return copied;
}

function referencedRecipeRunRoots(paths: readonly string[]): string[] {
  return [
    ...new Set(
      paths.flatMap((value) => {
        const normalized = normalizeEvidenceManifestArtifactPath(value, { mediaOnly: false });
        if (!normalized?.startsWith('artifacts/recipe-runs/')) return [];
        return [normalized.split('/').slice(1, 3).join('/')];
      }),
    ),
  ];
}

export async function pruneRecipeRunHistory(
  localArtifactsDir: string,
  retainedPaths: readonly string[] = [],
): Promise<void> {
  const pointerPath = path.join(localArtifactsDir, 'latest-valid-recipe-run.json');
  if (!existsSync(pointerPath)) return;

  let pointer: LatestValidRecipeRunPointer | null = null;
  try {
    pointer = sanitizeLatestValidRecipeRunPointer(
      JSON.parse(await readFile(pointerPath, 'utf-8')) as LatestValidRecipeRunPointer,
    );
  } catch (error) {
    console.warn(
      `[run-completion] failed to read latest valid recipe-run pointer at ${pointerPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (!pointer) {
    console.warn(`[run-completion] invalid latest valid recipe-run pointer at ${pointerPath}`);
    return;
  }

  const keepRunId = pointer.runId;
  const retainedRoots = new Set(referencedRecipeRunRoots(retainedPaths));
  const recipeRunsDir = path.join(localArtifactsDir, 'recipe-runs');
  if (!existsSync(recipeRunsDir)) return;
  const keepRunPath = path.join(recipeRunsDir, keepRunId);
  const keepRunStats = await lstat(keepRunPath).catch(() => null);
  if (!keepRunStats || !keepRunStats.isDirectory()) {
    console.warn(
      `[run-completion] skipping recipe run history prune because promoted run cache is missing at ${keepRunPath}`,
    );
    return;
  }

  const entries = await readdir(recipeRunsDir).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry !== keepRunId && !retainedRoots.has(`recipe-runs/${entry}`))
      .map(async (entry) => {
        const entryPath = path.join(recipeRunsDir, entry);
        const stats = await lstat(entryPath).catch(() => null);
        if (!stats) return;
        if (stats.isSymbolicLink()) {
          console.warn(`[run-completion] skipping symlinked recipe run history entry ${entryPath}`);
          return;
        }
        await rm(entryPath, { recursive: true, force: true }).catch((error) => {
          console.warn(
            `[run-completion] failed to prune recipe run history entry ${entryPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }),
  );
}
