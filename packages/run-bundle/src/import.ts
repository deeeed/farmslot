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
  type RunBundleRunEntry,
  type RunDecision,
  type SkillOnlyOrigin,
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
import { assertManifestEntryPathMatchesKey, restoreTaskTree } from './import-task-tree.js';
import { resolveRunsDir } from './paths.js';
import { materializeRunBundle, openRunBundleStore, type RunBundleStore } from './retained.js';
import {
  assertSafeBundleRelativePath,
  assertSafeRunId,
  resolvePathInsideRoot,
} from './safe-paths.js';
import {
  checkSkillOnlyEntries,
  existingSkillOnlyRun,
  restoreTranscripts,
  skillOnlyRunId,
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
  runsDir: string,
  run: Run,
  historySource: string,
  mode: RunBundleImportMode,
): void {
  const record = importRecordPath(runsDir, run.id, mode);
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

function applyImportMode(
  run: Run,
  mode: RunBundleImportRequest['mode'],
  manifest: RunBundleManifest,
  idMap: Record<string, string>,
  origin: SkillOnlyOrigin | undefined,
): Run {
  const importedAt = new Date().toISOString();
  const sourceRunId = run.id;
  if (mode === 'mirror') {
    return {
      ...run,
      importProvenance: {
        importedFromRunId: sourceRunId,
        importedAt,
        sourceFarmslotRoot: manifest.source.farmslotRoot,
        sourceGatewayUrl: manifest.source.gatewayUrl,
        bundleId: manifest.bundleId,
        mode,
      },
      readOnly: false,
    };
  }
  const nextId = origin
    ? skillOnlyRunId(manifest.bundleId!, sourceRunId, mode)
    : mode === 'seed'
      ? randomUUID()
      : `ref-${sourceRunId.slice(0, 8)}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  idMap[sourceRunId] = nextId;
  return {
    ...run,
    id: nextId,
    importProvenance: {
      importedFromRunId: sourceRunId,
      importedAt,
      sourceFarmslotRoot: manifest.source.farmslotRoot,
      sourceGatewayUrl: manifest.source.gatewayUrl,
      bundleId: manifest.bundleId,
      mode,
      ...(origin ? { origin } : {}),
    },
    readOnly: mode === 'reference-only',
    monitorState: undefined,
    engineState:
      mode === 'reference-only'
        ? run.engineState?.evalExperiment
          ? { evalExperiment: run.engineState.evalExperiment }
          : undefined
        : run.engineState,
    status: mode === 'reference-only' ? 'done' : run.status,
  };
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
  openStore(): Promise<RunBundleStore>;
}

interface StagedRun {
  entry: RunBundleRunEntry;
  run: Run;
  historySource: string;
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
  const staged = (next: Run): StagedRun => ({ entry, run: next, historySource });
  if (entry.taskKey) {
    const taskFile = restoreTaskTree({
      bundleDir,
      farmslotRoot: request.farmslotRoot,
      manifest,
      taskKey: entry.taskKey,
      // A changed skill-only task keeps its task key, so each import gets its own directory.
      taskRelativePath: entry.origin ? undefined : entry.taskRelativePath,
      restoreKey: entry.origin ? run.id : entry.taskKey,
    });
    return staged(taskFile ? { ...run, taskFile, activeTaskFile: taskFile } : run);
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

async function saveStagedRun(context: ImportContext, { entry, run, historySource }: StagedRun) {
  const { bundleDir, manifest, request, runsDir } = context;
  let next = run;
  const persist = () => {
    const stripped = stripRunnerSessionArchives(next);
    const restored = restoreTranscripts({ bundleDir, runsDir, manifest, entry, run: stripped });
    persistImportedRunRecord(runsDir, restored, historySource, request.mode);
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
  next.decisionHistoryCount = mergeDecisionHistoryFile(
    historySource,
    decisionHistoryFile(importRecordPath(runsDir, next.id, request.mode)),
  );
  const { missingData } = await materializeRunBundle({
    store: await context.openStore(),
    farmslotRoot: request.farmslotRoot,
    run: next,
    taskDir,
    artifacts,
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
  const unavailable = new Set(missingData.map((entry) => entry.slice(entry.indexOf(':') + 1)));
  for (const artifact of artifacts) {
    if (isRunBundleMedia(artifact.path) && !unavailable.has(artifact.path))
      rmSync(path.join(taskDir, artifact.path), { force: true });
  }
}

async function importRuns(context: ImportContext): Promise<RunBundleImportResult> {
  const { manifest, request, runsDir } = context;
  const idMap: Record<string, string> = {};
  const existingRunIds: string[] = [];
  const packagePaths: string[] = [];
  const pending: RunBundleRunEntry[] = [];
  for (const entry of manifest.runs) {
    const existing = existingSkillOnlyRun(runsDir, manifest, entry);
    if (!existing) pending.push(entry);
    else {
      idMap[entry.originalRunId] = existing;
      existingRunIds.push(existing);
    }
  }
  const staged = pending.map((entry) => stageRun(context, entry, idMap));
  for (const item of staged) {
    const run = remapNestedRunIdReferences(
      remapImportedRunLineage(item.run, idMap, request.mode),
      idMap,
    );
    if (run.taskFile) {
      for (const name of ['reference.result-package.json', 'candidate.result-package.json']) {
        const candidate = path.join(path.dirname(run.taskFile), 'artifacts', 'packages', name);
        if (existsSync(candidate)) packagePaths.push(candidate);
      }
    }
    await saveStagedRun(context, { ...item, run });
  }
  return {
    manifest,
    importedRunIds: [...existingRunIds, ...staged.map(({ run }) => run.id)],
    ...(existingRunIds.length ? { existingRunIds } : {}),
    idMap,
    packagePaths,
  };
}

export async function importBundle(
  request: RunBundleImportRequest & { retentionStore?: RunBundleStore },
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
    const openStore = async () =>
      request.retentionStore ??
      (await openRunBundleStore({
        runsDir,
        home: farmslotHome(),
        create: !process.env.FARMSLOT_RUNS_DIR && !process.env.FARMSLOT_SANDBOX_HOME,
      }));
    const context: ImportContext = { request, bundleDir, manifest, runsDir, openStore };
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
