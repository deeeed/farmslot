// methods/recipe-rerun-promote.ts — Zero-LLM family recipe staging and post-rerun promotion/retention.
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  ACCEPTANCE_STATUS_ARTIFACT,
  type AcceptanceStatusLedger,
  Events,
  isRecord,
  isTerminalRunStatus,
  type LatestValidRecipeRunPointer,
  type Run,
  sanitizeLatestValidRecipeRunPointer,
  TASK_DIRECTORY_LAYOUT,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { isPathInside } from '../core/path.js';
import { normalizeRemotePath } from '../core/remote-paths.js';
import {
  slotFileExists,
  slotReadFileIfExists,
  type SlotWriteFileEntry,
  slotWriteFiles,
} from '../core/slot-io.js';
import {
  captureRunResources,
  publishProgressResources,
  publishRunResources,
} from '../resources/run-changes.js';
import { pushRunRecipeToSlot } from '../run-completion/artifact-mirror.js';
import { captureRunOutput } from '../run-completion/output.js';
import {
  collectPriorProofCandidates,
  resolveCandidateRecipeSourceDir,
} from '../run-completion/prior-family-proof.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { ledgerFromArtifactText } from '../tasks/acceptance-status.js';

type EmitFn = (event: string, payload: unknown) => void;

const TASK_ACTIONS_REL_FROM_ARTIFACTS = path.posix.relative(
  TASK_DIRECTORY_LAYOUT.artifacts.relativePath,
  TASK_DIRECTORY_LAYOUT.taskActions.relativePath,
);

export interface StageRecipeDeps {
  slotFileExists: (slotVars: SlotVars, remotePath: string) => Promise<boolean>;
  pushRunRecipeToSlot: typeof pushRunRecipeToSlot;
  collectPriorProofCandidates: typeof collectPriorProofCandidates;
  resolveCandidateRecipeSourceDir: typeof resolveCandidateRecipeSourceDir;
  slotWriteFiles: typeof slotWriteFiles;
}

export interface EnsureSlotRecipeReadyArgs {
  run: Run;
  slotVars: SlotVars;
  workerTaskDir: string;
  slotRecipePath: string;
  sourceRunId?: string;
  onProgress?: (line: string) => void;
  deps?: Partial<StageRecipeDeps>;
}

export interface EnsureSlotRecipeReadyResult {
  staged: boolean;
  source?: 'run-mirror' | 'family-ancestor';
  sourceRunId?: string;
  fileCount?: number;
}

export interface PromoteRecipeDeps {
  slotReadFileIfExists: typeof slotReadFileIfExists;
  slotWriteFiles: typeof slotWriteFiles;
  captureRunOutput: typeof captureRunOutput;
  getRun: typeof getRun;
  updateRun: typeof updateRun;
  persistRunNow: typeof persistRunNow;
  publishRunResources: typeof publishRunResources;
  publishProgressResources: typeof publishProgressResources;
}

export interface PromoteRecipeRerunArgs {
  runId: string;
  requestId: string;
  slotVars: SlotVars;
  workerTaskDir: string;
  artifactRoot: string;
  emit: EmitFn;
  onProgress?: (line: string) => void;
  deps?: Partial<PromoteRecipeDeps>;
}

export interface PromoteRecipeRerunResult {
  promoted: boolean;
  retained: boolean;
  reason?: string;
  pointer?: LatestValidRecipeRunPointer;
  ledgerPromoted?: boolean;
  bundleDigest?: string;
}

async function collectDirectoryFiles(
  root: string,
  relativeDir: string,
  files: SlotWriteFileEntry[],
  prefix: string,
): Promise<void> {
  const entries = await readdir(path.join(root, relativeDir));
  for (const entry of entries) {
    const relativePath = path.join(relativeDir, entry);
    const fullPath = path.join(root, relativePath);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await collectDirectoryFiles(root, relativePath, files, prefix);
    } else if (info.isFile()) {
      files.push({
        path: path.posix.join(prefix, relativePath.split(path.sep).join('/')),
        content: (await readFile(fullPath)).toString('base64'),
        mode: info.mode & 0o777,
      });
    }
  }
}

async function mirrorStagedFilesLocally(
  taskFile: string,
  files: readonly SlotWriteFileEntry[],
): Promise<void> {
  const localTaskDir = path.dirname(taskFile);
  const localArtifactsDir = path.join(localTaskDir, 'artifacts');
  for (const file of files) {
    const destination = path.resolve(localArtifactsDir, file.path);
    if (!isPathInside(localTaskDir, destination)) continue;
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, Buffer.from(file.content, 'base64'), {
      ...(file.mode !== undefined ? { mode: file.mode } : {}),
    });
  }
}

async function collectStageableRecipeFiles(
  sourceTaskDir: string,
  recipeRelPath: string,
): Promise<SlotWriteFileEntry[]> {
  const files: SlotWriteFileEntry[] = [
    {
      path: 'recipe.json',
      content: (await readFile(path.join(sourceTaskDir, recipeRelPath))).toString('base64'),
    },
  ];
  const libraryDir = path.join(sourceTaskDir, 'artifacts', 'recipe-library');
  if (existsSync(libraryDir)) {
    await collectDirectoryFiles(libraryDir, '', files, 'recipe-library');
  }
  const actionsDir = path.join(sourceTaskDir, TASK_DIRECTORY_LAYOUT.taskActions.relativePath);
  if (existsSync(actionsDir)) {
    await collectDirectoryFiles(actionsDir, '', files, TASK_ACTIONS_REL_FROM_ARTIFACTS);
  }
  return files;
}

async function resolveStageableAncestor(
  run: Run,
  sourceRunId: string | undefined,
  deps: Pick<StageRecipeDeps, 'collectPriorProofCandidates' | 'resolveCandidateRecipeSourceDir'>,
): Promise<{ ancestor: Run; taskDir: string; recipeRelPath: string } | null> {
  const candidates = await deps.collectPriorProofCandidates(run);
  if (sourceRunId) {
    const ancestor = candidates.find((candidate) => candidate.id === sourceRunId);
    if (!ancestor) {
      throw new Error(
        `Cannot stage recipe from ${sourceRunId}: run is not in the same project family or PR lineage.`,
      );
    }
    const source = await deps.resolveCandidateRecipeSourceDir(ancestor);
    if (!source) {
      throw new Error(`Ancestor run ${sourceRunId.slice(0, 8)} has no stageable recipe.json.`);
    }
    return { ancestor, ...source };
  }
  for (const candidate of candidates) {
    const source = await deps.resolveCandidateRecipeSourceDir(candidate);
    if (source) return { ancestor: candidate, ...source };
  }
  return null;
}

/**
 * Verify `slotRecipePath` exists on the slot before executing `recipe.rerun`.
 * When absent on a follow-up run (or when `sourceRunId` explicitly names a family ancestor),
 * stage `recipe.json` + libraries from the run's mirror or qualified family ancestor using 0 LLM.
 */
export async function ensureSlotRecipeReadyForRerun(
  args: EnsureSlotRecipeReadyArgs,
): Promise<EnsureSlotRecipeReadyResult> {
  const deps: StageRecipeDeps = {
    slotFileExists: args.deps?.slotFileExists ?? slotFileExists,
    pushRunRecipeToSlot: args.deps?.pushRunRecipeToSlot ?? pushRunRecipeToSlot,
    collectPriorProofCandidates:
      args.deps?.collectPriorProofCandidates ?? collectPriorProofCandidates,
    resolveCandidateRecipeSourceDir:
      args.deps?.resolveCandidateRecipeSourceDir ?? resolveCandidateRecipeSourceDir,
    slotWriteFiles: args.deps?.slotWriteFiles ?? slotWriteFiles,
  };
  const requestedAncestor =
    args.sourceRunId && args.sourceRunId !== args.run.id ? args.sourceRunId : undefined;
  args.onProgress?.('Preflight: verifying recipe.json on slot...\n');
  if (!requestedAncestor && (await deps.slotFileExists(args.slotVars, args.slotRecipePath))) {
    return { staged: false };
  }
  if (!requestedAncestor) {
    const pushed = await deps.pushRunRecipeToSlot(args.run, args.slotVars);
    if (pushed > 0 && (await deps.slotFileExists(args.slotVars, args.slotRecipePath))) {
      args.onProgress?.(`Preflight: staged recipe inputs (${pushed} file(s)) from run mirror.\n`);
      return { staged: true, source: 'run-mirror', fileCount: pushed };
    }
  }
  const resolved = await resolveStageableAncestor(args.run, requestedAncestor, deps);
  if (resolved) {
    const files = await collectStageableRecipeFiles(resolved.taskDir, resolved.recipeRelPath);
    const workerArtifactsDir = path.posix.join(
      normalizeRemotePath(args.workerTaskDir),
      'artifacts',
    );
    await deps.slotWriteFiles(args.slotVars, workerArtifactsDir, files);
    if (args.run.taskFile) {
      await mirrorStagedFilesLocally(args.run.taskFile, files);
    }
    args.onProgress?.(
      `Preflight: staged prior family recipe (${files.length} file(s)) from run ${resolved.ancestor.id.slice(0, 8)} (0 LLM).\n`,
    );
    if (await deps.slotFileExists(args.slotVars, args.slotRecipePath)) {
      return {
        staged: true,
        source: 'family-ancestor',
        sourceRunId: resolved.ancestor.id,
        fileCount: files.length,
      };
    }
  }
  throw new Error(`recipe.json not found on slot at ${args.slotRecipePath}`);
}

function normalizeAttemptEvidencePath(relativeArtifactRoot: string, rawPath: string): string {
  const normalized = rawPath.replaceAll('\\', '/').replace(/^\.\/+/u, '');
  if (normalized.startsWith('artifacts/')) return normalized;
  return path.posix.join('artifacts', relativeArtifactRoot, normalized);
}

function normalizeAttemptAcceptanceLedger(
  rawText: string,
  relativeArtifactRoot: string,
): AcceptanceStatusLedger | null {
  const ledger = ledgerFromArtifactText(rawText);
  if (!ledger || ledger.schemaVersion !== 2) return null;
  const tracePath = path.posix.join('artifacts', relativeArtifactRoot, 'trace.json');
  const normalized: AcceptanceStatusLedger = {
    ...ledger,
    criteria: ledger.criteria.map((criterion) => {
      const mapped = criterion.evidence.map((file) =>
        normalizeAttemptEvidencePath(relativeArtifactRoot, file),
      );
      const evidence = mapped.includes(tracePath) ? mapped : [tracePath, ...mapped];
      return { ...criterion, evidence: [...new Set(evidence)] };
    }),
  };
  return validateAcceptanceStatusLedger(normalized).length === 0 ? normalized : null;
}

async function readPassedSummaryStatus(
  slotVars: SlotVars,
  artifactRoot: string,
  readIfExists: typeof slotReadFileIfExists,
): Promise<string | null> {
  const summaryPath = path.posix.join(normalizeRemotePath(artifactRoot), 'summary.json');
  const raw = await readIfExists(slotVars, summaryPath);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed.status === 'string' ? parsed.status : null;
  } catch (error) {
    console.warn(
      `[recipe] ignoring unreadable summary.json at ${summaryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

async function preparePromotedLedgerFile(
  run: Run | undefined,
  slotVars: SlotVars,
  workerArtifactsDir: string,
  artifactRoot: string,
  relativeArtifactRoot: string,
  readIfExists: typeof slotReadFileIfExists,
): Promise<SlotWriteFileEntry | null> {
  if (run?.flowType === 'qa') return null;
  const attemptLedgerPath = path.posix.join(
    normalizeRemotePath(artifactRoot),
    'acceptance-status.json',
  );
  const rawAttemptLedger = await readIfExists(slotVars, attemptLedgerPath);
  if (rawAttemptLedger === null) return null;
  const normalized = normalizeAttemptAcceptanceLedger(rawAttemptLedger, relativeArtifactRoot);
  if (!normalized) return null;
  // Respect an already-projected task ledger for this exact execution (e.g. written by recipe-cli).
  const rootLedgerPath = path.posix.join(workerArtifactsDir, 'acceptance-status.json');
  const existingRaw = await readIfExists(slotVars, rootLedgerPath);
  if (existingRaw !== null) {
    try {
      const existing: unknown = JSON.parse(existingRaw);
      if (
        isRecord(existing) &&
        existing.schemaVersion === 2 &&
        normalized.recipeRunId &&
        existing.recipeRunId === normalized.recipeRunId &&
        validateAcceptanceStatusLedger(existing).length === 0
      ) {
        return null;
      }
    } catch (error) {
      // Replace malformed task-root ledger with the newly validated attempt projection.
      console.warn(
        `[recipe] replacing unreadable task-root acceptance-status.json at ${rootLedgerPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const content = `${JSON.stringify(normalized, null, 2)}\n`;
  return {
    path: path.posix.basename(ACCEPTANCE_STATUS_ARTIFACT),
    content: Buffer.from(content).toString('base64'),
  };
}

/**
 * Promote a passing, validated `recipe.rerun` attempt to `artifacts/latest-valid-recipe-run.json`
 * (plus `artifacts/acceptance-status.json` when the attempt emitted a valid schema-2 ledger) and
 * refresh the run's retained `artifactBundle` & resource revisions so the AC panel updates live.
 */
export async function promoteAndRetainRecipeRerun(
  args: PromoteRecipeRerunArgs,
): Promise<PromoteRecipeRerunResult> {
  const deps: PromoteRecipeDeps = {
    slotReadFileIfExists: args.deps?.slotReadFileIfExists ?? slotReadFileIfExists,
    slotWriteFiles: args.deps?.slotWriteFiles ?? slotWriteFiles,
    captureRunOutput: args.deps?.captureRunOutput ?? captureRunOutput,
    getRun: args.deps?.getRun ?? getRun,
    updateRun: args.deps?.updateRun ?? updateRun,
    persistRunNow: args.deps?.persistRunNow ?? persistRunNow,
    publishRunResources: args.deps?.publishRunResources ?? publishRunResources,
    publishProgressResources: args.deps?.publishProgressResources ?? publishProgressResources,
  };
  const summaryStatus = await readPassedSummaryStatus(
    args.slotVars,
    args.artifactRoot,
    deps.slotReadFileIfExists,
  );
  if (summaryStatus !== 'pass') {
    args.onProgress?.(
      `Skipping promotion: recipe summary status is '${summaryStatus ?? 'unknown'}' (expected 'pass').\n`,
    );
    return { promoted: false, retained: false, reason: 'summary-not-pass' };
  }
  const workerArtifactsDir = path.posix.join(normalizeRemotePath(args.workerTaskDir), 'artifacts');
  const relativeArtifactRoot = path.posix.relative(
    workerArtifactsDir,
    normalizeRemotePath(args.artifactRoot),
  );
  const pointer = sanitizeLatestValidRecipeRunPointer({
    version: 1,
    relativeArtifactRoot,
    updatedAt: new Date().toISOString(),
  });
  if (!pointer) {
    return { promoted: false, retained: false, reason: 'invalid-pointer-path' };
  }
  const beforeRun = deps.getRun(args.runId);
  const beforeSnapshot = beforeRun ? captureRunResources(beforeRun) : undefined;
  const filesToWrite: SlotWriteFileEntry[] = [
    {
      path: 'latest-valid-recipe-run.json',
      content: Buffer.from(`${JSON.stringify(pointer)}\n`).toString('base64'),
    },
  ];
  const ledgerFile = await preparePromotedLedgerFile(
    beforeRun,
    args.slotVars,
    workerArtifactsDir,
    args.artifactRoot,
    pointer.relativeArtifactRoot,
    deps.slotReadFileIfExists,
  );
  if (ledgerFile) filesToWrite.push(ledgerFile);
  await deps.slotWriteFiles(args.slotVars, workerArtifactsDir, filesToWrite);
  if (beforeRun?.taskFile) {
    await mirrorStagedFilesLocally(beforeRun.taskFile, filesToWrite);
  }

  let retained = false;
  if (beforeRun?.taskFile) {
    await deps.captureRunOutput(args.runId, true, isTerminalRunStatus(beforeRun.status));
    retained = true;
  }
  const latestRun = deps.getRun(args.runId);
  const updatedRun = latestRun
    ? deps.updateRun(args.runId, { liveRecipeContext: null })
    : undefined;
  if (updatedRun) {
    await deps.persistRunNow(updatedRun, 'promoted recipe rerun artifacts');
    args.emit(Events.RUN_UPDATED, { run: updatedRun });
    deps.publishRunResources(captureRunResources(updatedRun), beforeSnapshot);
  }
  deps.publishProgressResources(args.slotVars.slotId, args.runId);
  args.onProgress?.(
    `Promoted ${pointer.relativeArtifactRoot} as latest-valid-recipe-run.json${retained ? ' and refreshed retained artifacts' : ''}.\n`,
  );
  return {
    promoted: true,
    retained,
    pointer,
    ledgerPromoted: Boolean(ledgerFile),
    bundleDigest: updatedRun?.artifactBundle?.bundleDigest,
  };
}
