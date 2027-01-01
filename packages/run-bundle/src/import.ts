import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  isRunBundleManifest,
  type Run,
  type RunBundleImportMode,
  type RunBundleImportRequest,
  type RunBundleImportResult,
  type RunBundleManifest,
  type RunBundleRetentionPolicy,
  type RunBundleRunEntry,
  type RunDecision,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';
import { stripRunnerSessionArchives } from '@farmslot/protocol/runs/portable-bundle';

import { withBundleLock } from './retained/locks.js';
import { readBundleManifestFromDir, unpackFarmrunArchive } from './archive.js';
import { isRunBundleMedia } from './copy-tree.js';
import {
  appendDecisionHistoryFile,
  decisionHistoryFile,
  mergeDecisionHistoryFile,
} from './decision-history.js';
import { sha256File, sha256Text } from './hashing.js';
import { applyImportMode } from './import-mode.js';
import { assertManifestEntryPathMatchesKey, restoreTaskTree } from './import-task-tree.js';
import { resolveRunsDir } from './paths.js';
import {
  materializeRunBundle,
  openRunBundleStore,
  parseRunBundleMissingData,
  runBundleRetentionSettings,
  type RunBundleStore,
} from './retained.js';
import {
  assertSafeBundleRelativePath,
  assertSafeRunId,
  resolvePathInsideRoot,
} from './safe-paths.js';
import {
  checkSkillOnlyEntries,
  existingSkillOnlyRun,
  restoreTranscripts,
} from './skill-only-import.js';

export function parseManifest(bundleDir: string): RunBundleManifest {
  const parsed = JSON.parse(readBundleManifestFromDir(bundleDir)) as unknown;
  if (!isRunBundleManifest(parsed)) throw new Error('Invalid farmrun manifest.json');
  return parsed;
}

function verifyEntries(bundleDir: string, manifest: RunBundleManifest): void {
  const bundleRoot = path.resolve(bundleDir);
  for (const [key, meta] of Object.entries(manifest.entries)) {
    assertManifestEntryPathMatchesKey(key, meta);
    const relative = key;
    const filePath = resolvePathInsideRoot(bundleRoot, relative);
    if (!existsSync(filePath)) {
      throw new Error(`Bundle entry missing on disk: ${relative}`);
    }
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      throw new Error(`Bundle entry is not a file: ${relative}`);
    }
    if (stats.size !== meta.bytes) {
      throw new Error(`Bundle entry byte mismatch: ${relative}`);
    }
    const actualHash = sha256File(filePath);
    if (actualHash !== meta.sha256) {
      throw new Error(`Bundle entry hash mismatch: ${relative}`);
    }
  }
}

function loadBundledRun(bundleDir: string, runPath: string, manifest: RunBundleManifest): Run {
  assertSafeBundleRelativePath(runPath);
  const meta = manifest.entries[runPath];
  if (!meta) {
    throw new Error(`Bundle runPath not listed in manifest entries: ${runPath}`);
  }
  assertManifestEntryPathMatchesKey(runPath, meta);
  const filePath = resolvePathInsideRoot(path.resolve(bundleDir), runPath);
  const run = JSON.parse(readFileSync(filePath, 'utf-8')) as Run;
  // Imported audit metadata cannot become this gateway's verified override authority.
  delete run.claimOverrideReceipts;
  delete run.beforeAttemptAttestations;
  return run;
}

function persistRunRecord(runsDir: string, run: Run): void {
  assertSafeRunId(run.id);
  mkdirSync(runsDir, { recursive: true });
  const runsRoot = path.resolve(runsDir);
  const filePath = resolvePathInsideRoot(runsRoot, `${run.id}.json`);
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, `${JSON.stringify(run, null, 2)}\n`, 'utf-8');
  renameSync(tmpPath, filePath);
}

function importRecordPath(runsDir: string, runId: string, mode: RunBundleImportMode): string {
  const livePath = path.join(runsDir, `${runId}.json`);
  const archivedPath = path.join(runsDir, 'archive', `${runId}.json`);
  return mode === 'mirror' && !existsSync(livePath) && existsSync(archivedPath)
    ? archivedPath
    : livePath;
}

/** Re-read after artifact work and retain displaced rows without yielding before replacement. */
function persistImportedRunRecord(
  run: Run,
  historySource: string,
  mode: RunBundleImportMode,
  record: string,
): void {
  let retired: RunDecision[] = [];
  let displaced: Buffer | undefined;
  if (mode === 'mirror' && existsSync(record)) {
    const bytes = readFileSync(record);
    let existing: Run | undefined;
    try {
      existing = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Disaster recovery must retain the damaged original before replacing it.
      displaced = bytes;
    }
    const remaining = [...run.decisions];
    retired = (existing?.decisions ?? []).filter((row) => {
      const index = remaining.findIndex((incoming) => isDeepStrictEqual(incoming, row));
      if (index < 0) return true;
      remaining.splice(index, 1);
      return false;
    });
  }
  const history = decisionHistoryFile(record);
  const count = mergeDecisionHistoryFile(historySource, history);
  appendDecisionHistoryFile(history, retired);
  run.decisionHistoryCount = count + retired.length;
  if (displaced) {
    writeFileSync(`${record}.displaced-${Date.now()}-${randomUUID().slice(0, 8)}`, displaced, {
      flag: 'wx',
      flush: true,
    });
    const directory = openSync(path.dirname(record), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  persistRunRecord(path.dirname(record), run);
}

function remapImportedRunLineage(
  run: Run,
  idMap: Record<string, string>,
  mode: RunBundleImportMode,
): Run {
  if (mode === 'mirror' || Object.keys(idMap).length === 0) return run;
  const next = { ...run };
  if (next.parentRunId && idMap[next.parentRunId]) {
    next.parentRunId = idMap[next.parentRunId];
  }
  if (next.redirectedToRunId && idMap[next.redirectedToRunId]) {
    next.redirectedToRunId = idMap[next.redirectedToRunId];
  }
  if (idMap[next.familyId]) {
    next.familyId = idMap[next.familyId];
  }
  return next;
}

function remapNestedRunIdReferences(run: Run, idMap: Record<string, string>): Run {
  if (Object.keys(idMap).length === 0) return run;
  const next = structuredClone(run);
  if (next.agentContexts) {
    for (const ctx of next.agentContexts) {
      if (idMap[ctx.runId]) ctx.runId = idMap[ctx.runId];
    }
  }
  if (next.liveRecipeContext?.recipeRunId && idMap[next.liveRecipeContext.recipeRunId]) {
    next.liveRecipeContext = {
      ...next.liveRecipeContext,
      recipeRunId: idMap[next.liveRecipeContext.recipeRunId],
    };
  }
  return next;
}

interface ImportContext {
  request: RunBundleImportRequest;
  bundleDir: string;
  manifest: RunBundleManifest;
  runsDir: string;
  retentionPolicy: RunBundleRetentionPolicy;
  openStore(): Promise<RunBundleStore>;
}

interface StagedRun {
  entry: RunBundleRunEntry;
  run: Run;
  historySource: string;
  /** The run file of an import being resumed. It can be in the archive by now. */
  record?: string;
  /** Directory created by `restoreTaskTree`; deleted on rollback if commit never runs. */
  createdTaskDir?: string;
  committed?: boolean;
}

function stageRun(
  { request, bundleDir, manifest, runsDir }: ImportContext,
  entry: RunBundleRunEntry,
  idMap: Record<string, string>,
): StagedRun {
  const bundled = loadBundledRun(bundleDir, entry.runPath, manifest);
  if (entry.origin && bundled.id !== entry.originalRunId)
    throw new Error('Skill-only run id does not match its bundle entry.');
  if (request.mode === 'mirror') assertSafeRunId(bundled.id);
  const livePath = path.join(runsDir, `${bundled.id}.json`);
  const archivedPath = path.join(runsDir, 'archive', `${bundled.id}.json`);
  const existingPath = existsSync(livePath) ? livePath : archivedPath;
  if (request.mode === 'mirror' && existsSync(existingPath) && !request.force) {
    throw new Error(
      `mirror import refused: run id ${bundled.id} already exists — pass --force to overwrite`,
    );
  }

  const run = applyImportMode(bundled, request.mode, manifest, idMap, entry.origin);
  const historyPath = decisionHistoryFile(entry.runPath);
  const historySource = resolvePathInsideRoot(path.resolve(bundleDir), historyPath);
  if (existsSync(historySource) && !manifest.entries[historyPath])
    throw new Error(`Bundle contains unlisted file: ${historyPath}`);
  if (bundled.decisionHistoryCount && !manifest.entries[historyPath])
    throw new Error(`Decision history missing for run ${bundled.id}`);
  const staged = (next: Run, createdTaskDir?: string): StagedRun => ({
    entry,
    run: next,
    historySource,
    ...(createdTaskDir ? { createdTaskDir } : {}),
  });
  if (entry.taskKey) {
    const restored = restoreTaskTree({
      bundleDir,
      farmslotRoot: request.farmslotRoot,
      manifest,
      taskKey: entry.taskKey,
      // A changed skill-only task keeps its task key, so each import gets its own directory.
      taskRelativePath: entry.origin ? undefined : entry.taskRelativePath,
      restoreKey: entry.origin ? run.id : entry.taskKey,
    });
    return staged(
      restored ? { ...run, taskFile: restored.taskFile, activeTaskFile: restored.taskFile } : run,
      restored?.createdDir,
    );
  }
  return staged(
    request.mode === 'mirror' ? run : { ...run, taskFile: null, activeTaskFile: undefined },
  );
}

/** The bundle's files for this task, keeping what the run recorded about each of them. */
function importedArtifacts(manifest: RunBundleManifest, taskKey: string, run: Run) {
  const prefix = `tasks/${taskKey}/`;
  const originals = new Map(
    (run.output?.artifactManifest ?? []).map((artifact) => [artifact.path, artifact]),
  );
  return Object.entries(manifest.entries)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, meta]) => {
      const file = key.slice(prefix.length);
      return {
        ...originals.get(file),
        path: file,
        purpose: originals.get(file)?.purpose ?? 'artifact',
        sha256: meta.sha256,
        sizeBytes: meta.bytes,
      };
    });
}

async function saveStagedRun(context: ImportContext, staged: StagedRun, run: Run = staged.run) {
  const { entry, historySource } = staged;
  const { bundleDir, manifest, request, runsDir, retentionPolicy } = context;
  const record = staged.record ?? importRecordPath(runsDir, run.id, request.mode);
  let next = run;
  const persist = () => {
    const stripped = stripRunnerSessionArchives(next);
    const restored = restoreTranscripts({ bundleDir, runsDir, manifest, entry, run: stripped });
    persistImportedRunRecord(restored, historySource, request.mode, record);
    staged.committed = true;
  };
  if (!entry.taskKey || !next.taskFile) {
    // Imported missing data stays unavailable; it never points back into the source gateway.
    delete next.artifactBundle;
    if (next.output) delete next.output.artifactBundle;
    persist();
    return;
  }
  const taskDir = path.dirname(next.taskFile);
  const artifacts = importedArtifacts(manifest, entry.taskKey, next);
  // Artifact capture needs the incoming journal, but displaced rows must wait for commit.
  next.decisionHistoryCount = mergeDecisionHistoryFile(historySource, decisionHistoryFile(record));
  const { missingData } = await materializeRunBundle({
    store: await context.openStore(),
    farmslotRoot: request.farmslotRoot,
    run: next,
    taskDir,
    artifacts,
    policy: retentionPolicy,
    stagingBytes: artifacts.reduce((bytes, artifact) => bytes + artifact.sizeBytes, 0) * 2,
    manifestDigest: next.output?.manifestDigest ?? sha256Text(JSON.stringify(artifacts)),
    captureKey: `import:${manifest.bundleId}:${next.id}`,
    commit: async (ref, unretained) => {
      next = {
        ...next,
        artifactBundle: ref,
        ...(next.output
          ? {
              output: {
                ...next.output,
                artifactBundle: ref,
                retentionMissingData: unretained,
              },
            }
          : {}),
        ...(next.importProvenance
          ? {
              importProvenance: {
                ...next.importProvenance,
                artifactBundleRefs: Object.fromEntries(
                  (entry.artifactBundleDigests ?? []).map((source) => [source, ref]),
                ),
              },
            }
          : {}),
      };
      persist();
    },
  });
  // `commit` also runs before the media transfer, so the copies go only once that has finished.
  const unavailable = new Set(missingData.map((entry) => parseRunBundleMissingData(entry).path));
  for (const artifact of artifacts) {
    if (isRunBundleMedia(artifact.path) && !unavailable.has(artifact.path))
      rmSync(path.join(taskDir, artifact.path), { force: true });
  }
}

/**
 * Finishes an import of this pack that stopped before its media was retained. The record saved
 * before the transfer lists that media as missing, and its task copy is deleted only afterwards.
 */
async function resumeImport(
  context: ImportContext,
  entry: RunBundleRunEntry,
  record: string,
): Promise<boolean> {
  const run = JSON.parse(readFileSync(record, 'utf-8')) as Run;
  const waiting = (run.output?.retentionMissingData ?? []).some((item) => {
    const { reason, path: file } = parseRunBundleMissingData(item);
    return (
      reason === 'missing' &&
      run.taskFile &&
      existsSync(resolvePathInsideRoot(path.dirname(run.taskFile), file))
    );
  });
  if (!waiting) return false;
  const historySource = resolvePathInsideRoot(
    path.resolve(context.bundleDir),
    decisionHistoryFile(entry.runPath),
  );
  await saveStagedRun(context, { entry, run, historySource, record });
  return true;
}

async function importRuns(context: ImportContext): Promise<RunBundleImportResult> {
  const { manifest, request, runsDir } = context;
  const idMap: Record<string, string> = {};
  const existingRunIds: string[] = [];
  const resumedRunIds: string[] = [];
  const packagePaths: string[] = [];
  const pending: RunBundleRunEntry[] = [];
  for (const entry of manifest.runs) {
    const existing = existingSkillOnlyRun(runsDir, manifest, entry);
    if (!existing) pending.push(entry);
    else {
      idMap[entry.originalRunId] = existing.id;
      const resumed = await resumeImport(context, entry, existing.record);
      (resumed ? resumedRunIds : existingRunIds).push(existing.id);
    }
  }
  const staged: StagedRun[] = [];
  try {
    for (const entry of pending) {
      staged.push(stageRun(context, entry, idMap));
    }
    for (const item of staged) {
      const run = remapNestedRunIdReferences(
        remapImportedRunLineage(item.run, idMap, request.mode),
        idMap,
      );
      // A result package in a skill-only task is no eval result.
      if (run.taskFile && !item.entry.origin) {
        for (const name of ['reference.result-package.json', 'candidate.result-package.json']) {
          const candidate = path.join(path.dirname(run.taskFile), 'artifacts', 'packages', name);
          if (existsSync(candidate)) packagePaths.push(candidate);
        }
      }
      await saveStagedRun(context, item, run);
    }
  } catch (error) {
    for (const item of staged) {
      if (!item.committed && item.createdTaskDir) {
        rmSync(item.createdTaskDir, { recursive: true, force: true });
      }
    }
    throw error;
  }
  return {
    manifest,
    importedRunIds: [...existingRunIds, ...resumedRunIds, ...staged.map(({ run }) => run.id)],
    ...(existingRunIds.length ? { existingRunIds } : {}),
    idMap,
    packagePaths,
  };
}

export async function importBundle(
  request: RunBundleImportRequest & {
    retentionStore?: RunBundleStore;
    retentionPolicy?: RunBundleRetentionPolicy;
  },
): Promise<RunBundleImportResult> {
  const bundleDir = unpackFarmrunArchive(request.bundlePath);
  try {
    const manifest = parseManifest(bundleDir);
    if (request.mode === 'mirror' && !request.force && manifest.runs.length > 1) {
      throw new Error(
        'mirror import refuses multi-entry bundles without --force — use seed or reference-only for sandboxes',
      );
    }
    const skillOnly = checkSkillOnlyEntries(manifest, request.mode);
    verifyEntries(bundleDir, manifest);
    const runsDir = resolveRunsDir(request.farmslotRoot);
    const retentionPolicy =
      request.retentionPolicy ?? runBundleRetentionSettings(farmslotHome()).policy;
    const openStore = async () =>
      request.retentionStore ??
      (await openRunBundleStore({
        runsDir,
        home: farmslotHome(),
        create: !process.env.FARMSLOT_RUNS_DIR && !process.env.FARMSLOT_SANDBOX_HOME,
      }));
    const context: ImportContext = {
      request,
      bundleDir,
      manifest,
      runsDir,
      retentionPolicy,
      openStore,
    };
    if (!skillOnly) return await importRuns(context);
    // Two imports of one pack take turns, so the second finds the run record of the first.
    return await withBundleLock(
      await openStore(),
      `skill-only-import-${manifest.bundleId}.lock`,
      { label: 'skill-only import' },
      () => importRuns(context),
    );
  } finally {
    const parent = path.dirname(bundleDir);
    if (parent.includes('farmrun-unpack-')) rmSync(parent, { recursive: true, force: true });
  }
}

export function listBundle(bundlePath: string): RunBundleManifest {
  const bundleDir = unpackFarmrunArchive(bundlePath);
  try {
    const manifest = parseManifest(bundleDir);
    verifyEntries(bundleDir, manifest);
    return manifest;
  } finally {
    const parent = path.dirname(bundleDir);
    if (parent.includes('farmrun-unpack-')) rmSync(parent, { recursive: true, force: true });
  }
}
