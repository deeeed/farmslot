// The run evidence viewer's reads: one Recipe v1 run folder into the shared view-model,
// its sibling runs into a history, and a cheap signature the live page polls.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  createEvidenceReviewModel,
  type EvidenceReviewPendingFlow,
  type RunEvidenceView,
  runEvidenceView,
  type RunEvidenceViewRun,
} from '@farmslot/adapter-sdk/evidence';
import type { RunEvidenceHistoryEntry } from '@farmslot/evidence-viewer';
import {
  type AcceptanceCriterionRef,
  isRecipeFlowUpdate,
  isRecord,
  type RecipeResolutionDocument,
  type RecordedEvidencePackageInput,
  type ReviewDiffSnapshot,
} from '@farmslot/protocol';
import { readRecordedEvidencePackage, RECIPE_PENDING_FLOW_FILE } from '@farmslot/recipe-runner';
import { groupRecipeCaptureComparisons } from '@farmslot/recipe-runner/evidence';

import { readContainedJsonArtifact } from './artifact-files.js';
import { harnessContext } from './context-state.js';
import { harnessHost } from './host.js';
import { shellQuoteArg } from './parse-args.js';

/** The runner writes these two first and summary.json last. */
const RUN_MARKERS = ['recipe-invocation.json', 'recipe.json', 'summary.json'] as const;

/**
 * A file the run has not written yet reads as undefined. One it wrote that cannot be read or
 * parsed is reported in `errors`, so the page shows it instead of guessing the run's state.
 */
function readJson(file: string, errors: string[]): unknown {
  let body: string;
  try {
    body = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    errors.push(`${path.basename(file)} is unreadable: ${(error as Error).message}`);
    return undefined;
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    errors.push(`${path.basename(file)} is not valid JSON: ${(error as Error).message}`);
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function isRecipeRunFolder(dir: string): boolean {
  return RUN_MARKERS.some((name) => fs.existsSync(path.join(dir, name)));
}

/**
 * The artifact manifest is the runner's last write, and its file exists before its bytes land.
 * The package is complete once the manifest reads whole.
 */
function packageComplete(dir: string): boolean {
  let body: string;
  try {
    body = fs.readFileSync(path.join(dir, 'artifact-manifest.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    const manifest: unknown = JSON.parse(body);
    return isRecord(manifest) && Array.isArray(manifest.artifacts);
  } catch (error) {
    // Expected while the runner is still writing it: the run is finishing, not failed.
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/**
 * The artifact manifest closes the package. An unreadable summary remains unknown.
 */
function runState(dir: string) {
  const errors: string[] = [];
  const summary = readJson(path.join(dir, 'summary.json'), errors);
  const summaryUnreadable = errors.length > 0;
  const status: RunEvidenceViewRun['status'] =
    summary === undefined && !summaryUnreadable
      ? 'running'
      : !isRecord(summary) || (summary.status !== 'pass' && summary.status !== 'fail')
        ? 'unknown'
        : packageComplete(dir)
          ? summary.status
          : 'running';
  return { summary, status, errors };
}

function runFacts(dir: string, { summary, status, errors } = runState(dir)) {
  const recipe = readJson(path.join(dir, 'recipe.json'), errors);
  const invocation = readJson(path.join(dir, 'recipe-invocation.json'), errors);
  const title = isRecord(recipe) ? (text(recipe.title) ?? text(recipe.description)) : undefined;
  const startedAt =
    (isRecord(summary) ? text(summary.startedAt) : undefined) ??
    (isRecord(invocation) ? text(invocation.startedAt) : undefined);
  return {
    run: {
      id: path.basename(dir),
      ...(title ? { title } : {}),
      status,
      ...(startedAt ? { startedAt } : {}),
      ...(isRecord(summary) && text(summary.endedAt) ? { endedAt: String(summary.endedAt) } : {}),
      ...(isRecord(summary) && typeof summary.durationMs === 'number'
        ? { durationMs: summary.durationMs }
        : {}),
    },
    errors,
    invocation,
  };
}

/** Whether the page keeps following the folder: until the run finishes, or its summary reads. */
export function runEvidenceLive(view: Pick<RunEvidenceView, 'run'>): boolean {
  return isLiveRunStatus(view.run?.status);
}

function isLiveRunStatus(status: RunEvidenceViewRun['status'] | undefined): boolean {
  return status === 'running' || status === 'unknown';
}

/** A running run lists the criteria its recipe declares, none judged yet. */
function declaredCriteria(dir: string, errors: string[]): AcceptanceCriterionRef[] {
  const recipe = readJson(path.join(dir, 'recipe.json'), errors);
  if (!isRecord(recipe) || !Array.isArray(recipe.proofTargets)) return [];
  return recipe.proofTargets.flatMap((target) =>
    isRecord(target) && typeof target.id === 'string'
      ? [{ id: target.id, text: text(target.claim) ?? target.id }]
      : [],
  );
}

/**
 * The review revision a run's before/after pairs were bound to. The runner keeps no copy of
 * the host's frozen snapshot, but it writes a pair into evidence-manifest.json only when both
 * captures match that snapshot, so the pair's captures carry its base and head.
 */
function recordedComparisonSnapshot(
  dir: string,
  input: RecordedEvidencePackageInput,
  errors: string[],
): Pick<ReviewDiffSnapshot, 'baseSha' | 'headSha'> | undefined {
  const manifest = readJson(path.join(dir, 'evidence-manifest.json'), errors);
  const pair =
    isRecord(manifest) && Array.isArray(manifest.before_after_pairs)
      ? manifest.before_after_pairs.find(isRecord)
      : undefined;
  if (!pair || !input.claims) return undefined;
  const { media } = groupRecipeCaptureComparisons(input, input.claims.criteria);
  const commit = (file: unknown) =>
    media.find((entry) => entry.path === file)?.capture?.sourceCommit;
  const baseSha = commit(pair.before);
  const headSha = commit(pair.after);
  return baseSha && headSha ? { baseSha, headSha } : undefined;
}

async function readPendingFlow(
  dir: string,
  invocation: unknown,
  errors: string[],
): Promise<EvidenceReviewPendingFlow | undefined> {
  const maxBytes = 4 * 1024 * 1024;
  try {
    const update = await readContainedJsonArtifact<unknown>(
      dir,
      RECIPE_PENDING_FLOW_FILE,
      maxBytes,
      RECIPE_PENDING_FLOW_FILE,
    );
    if (
      !isRecipeFlowUpdate(update) ||
      !isRecord(invocation) ||
      invocation.version !== 1 ||
      invocation.recipeRunId !== update.recipeRunId ||
      typeof invocation.recipeDigest !== 'string'
    ) {
      errors.push('Pending recipe flow is unavailable: incompatible update or execution identity.');
      return undefined;
    }
    const resolution = await readContainedJsonArtifact<RecipeResolutionDocument>(
      dir,
      'recipe-resolution.json',
      maxBytes,
      'Recipe resolution',
    );
    if (
      !isRecord(resolution) ||
      resolution.schema_version !== 1 ||
      !isRecord(resolution.root) ||
      resolution.root.digest !== invocation.recipeDigest
    ) {
      errors.push('Pending recipe flow is unavailable: incompatible recipe resolution.');
      return undefined;
    }
    // The SDK checks the prepared tree before projecting it.
    return resolution.flow === undefined ? undefined : { tree: resolution.flow, update };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      errors.push(`Pending recipe flow is unreadable: ${(error as Error).message}`);
    return undefined;
  }
}

/** One run folder as the shared view-model; read-only. */
export async function readRunEvidenceView(runDir: string): Promise<RunEvidenceView> {
  const dir = path.resolve(runDir);
  return projectRunEvidenceFolder(dir, runFacts(dir));
}

/** Which write of the artifact manifest is on disk; undefined while there is none. */
function manifestRevision(dir: string): string | undefined {
  const stat = fs.statSync(path.join(dir, 'artifact-manifest.json'), { throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
}

/** Capture the live version before reading the facts that the HTML page will render. */
export async function readRunEvidencePageSnapshot(
  runDir: string,
  rereads = 3,
): Promise<{ view: RunEvidenceView; version: string | null }> {
  const dir = path.resolve(runDir);
  // Before the state: a trim that starts between the two reads then shows as a new revision.
  const manifest = manifestRevision(dir);
  const state = runState(dir);
  const version = isLiveRunStatus(state.status) ? runEvidenceSignature(dir) : null;
  // A live run can finalize during the signature read. Sample its state again before projection.
  const facts = runFacts(dir, version === null ? state : runState(dir));
  // A finished page never refreshes, and a finished `call` still trims its package: read again.
  const trimmed = () => version === null && rereads > 0 && manifestRevision(dir) !== manifest;
  let view: RunEvidenceView;
  try {
    view = await projectRunEvidenceFolder(dir, facts);
  } catch (error) {
    // The trim can remove a directory between its listing and its read.
    if (!trimmed()) throw error;
    return readRunEvidencePageSnapshot(dir, rereads - 1);
  }
  return trimmed() ? readRunEvidencePageSnapshot(dir, rereads - 1) : { view, version };
}

async function projectRunEvidenceFolder(
  dir: string,
  { run, errors, invocation }: ReturnType<typeof runFacts>,
): Promise<RunEvidenceView> {
  if (run.status === 'running') {
    // The runner republishes trace.json whole after each step, so its steps so far read live.
    const pendingFlow = await readPendingFlow(dir, invocation, errors);
    const pendingTrace = readJson(path.join(dir, 'trace.json'), errors);
    const model = createEvidenceReviewModel({
      context: 'artifact',
      // runFacts already reported an unreadable recipe.json.
      criteria: declaredCriteria(dir, []),
      evidencePending: true,
      ...(pendingTrace === undefined ? {} : { pendingTrace }),
      ...(pendingFlow ? { pendingFlow } : {}),
      readErrors: errors,
    });
    return runEvidenceView(model, run);
  }
  const read = await readRecordedEvidencePackage(dir);
  const comparisonSnapshot = recordedComparisonSnapshot(dir, read.input, errors);
  const model = createEvidenceReviewModel({
    context: 'artifact',
    package: read.input,
    ...(comparisonSnapshot ? { comparisonSnapshot } : {}),
    readErrors: [
      ...errors,
      ...read.checks.filter((check) => check.status === 'fail').map((c) => c.message),
    ],
  });
  return runEvidenceView(model, run);
}

function newestWriteMs(dir: string): number {
  let newest = 0;
  for (const name of fs.readdirSync(dir)) {
    const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
    if (stat && stat.mtimeMs > newest) newest = stat.mtimeMs;
  }
  return newest;
}

/** The run folders directly inside `root`, newest first. */
export function listRunEvidenceHistory(root: string): RunEvidenceHistoryEntry[] {
  const dir = path.resolve(root);
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isRecipeRunFolder(path.join(dir, entry.name)))
    .map((entry) => {
      const runDir = path.join(dir, entry.name);
      const { id, title, status, startedAt } = runFacts(runDir).run;
      return {
        id,
        ...(title ? { title } : {}),
        status,
        ...(startedAt ? { startedAt } : {}),
        updatedAt: new Date(newestWriteMs(runDir)).toISOString(),
      };
    });
  return entries.sort((a, b) =>
    (b.startedAt ?? b.updatedAt).localeCompare(a.startedAt ?? a.updatedAt),
  );
}

/**
 * Changes whenever a file the page shows is added, grows or is rewritten: the top-level
 * entries of `dir` and of its immediate subfolders.
 */
export function runEvidenceSignature(dir: string): string {
  const parts: string[] = [];
  const visit = (folder: string, prefix: string, depth: number) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      const revision =
        entry.name === RECIPE_PENDING_FLOW_FILE
          ? `${stat.ino}:${stat.mtimeMs}`
          : String(Math.trunc(stat.mtimeMs));
      parts.push(`${prefix}${entry.name}:${stat.size}:${revision}`);
      if (entry.isDirectory() && depth > 0) visit(file, `${prefix}${entry.name}/`, depth - 1);
    }
  };
  visit(path.resolve(dir), '', 1);
  return createHash('sha256').update(parts.sort().join('|')).digest('hex').slice(0, 16);
}

/** The command a run's end prints to open its evidence page; null when the host has none or
 * the project opts out. */
export function runEvidenceViewHint(
  artifactsDir: string,
  viewer = harnessContext()?.project?.viewer,
  command = harnessHost().viewCommand,
): string | null {
  if (!command || viewer?.link === false) return null;
  return `${command} ${shellQuoteArg(artifactsDir)}`;
}
