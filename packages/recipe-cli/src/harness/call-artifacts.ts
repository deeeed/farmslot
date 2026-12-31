// call-artifacts — what a single-action `call` leaves on disk. The engine writes a
// full recipe package; one ad-hoc action needs its trace, summary, artifact manifest
// and whatever the action itself produced, so the recipe proof files go once the
// call has completed.
import fs from 'node:fs';
import path from 'node:path';

import type { HealBoundViolation } from '@farmslot/adapter-sdk';

import { writeContainedArtifact } from './artifact-files.js';
import { type CallTimingRecorder, type CallTimings, writeCallTimings } from './call-timings.js';
import { redactEmbeddedCredentials } from './command-journal.js';
import { isRecord } from './parse-args.js';
import {
  readRunDiagnosticsDocument,
  type RecipeRunEvidence,
  type RunDiagnosticsDocument,
} from './run-diagnostics.js';

/** Where a call's files go, printed under every `call --help`. */
export const CALL_ARTIFACTS_HELP =
  'Artifacts: omit --artifacts-dir for exploratory calls. Each call then writes to its own\n' +
  'calls/<action>-<uuid> directory, which publication leaves out. Any other directory under\n' +
  "the task's artifacts/ is published and counts toward the file cap: pass one only for\n" +
  'evidence to publish, or to rerun a call with --approve-plan.';

/** Engine files about a recipe's plan, claims and provenance; stdout reports what a call needs of them. */
const RECIPE_PROOF_FILES: ReadonlySet<string> = new Set([
  'recipe.json',
  'recipe-resolution.json',
  'recipe-invocation.json',
  'execution-provenance.json',
  'acceptance-status.json',
  'evidence-manifest.json',
  'observer-artifacts.json',
  'network/run-summary.json',
  'diagnostics-app-log.txt',
]);
const DIAGNOSTICS_FILE = 'diagnostics.json';
const ENGINE_DIRS = ['stills', 'network'] as const;

/** What a call keeps about itself in summary.json. */
interface CallSummary {
  action: string;
  /** Already redacted. */
  args: Record<string, unknown>;
  timings: CallTimings;
}

interface CallExecution {
  result: RecipeRunEvidence;
  violation: HealBoundViolation | null;
}

interface SettledCall extends CallExecution {
  callTimings: CallTimings;
  /** Read before the trim, which keeps the file only when it has something to review. */
  diagnosticsDocument: RunDiagnosticsDocument | null;
}

/** The directories only this call can create, read before it runs. */
export function engineDirsToCreate(artifactsDir: string): string[] {
  return ENGINE_DIRS.map((name) => path.join(artifactsDir, name)).filter(
    (dir) => fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined,
  );
}

/** Leave a completed call's files: a recorded call, and one that runs another recipe, keep all. */
export async function settleCallArtifacts(
  { result, violation }: CallExecution,
  recorder: CallTimingRecorder,
  call: Omit<CallSummary, 'timings'>,
  { recorded, createdDirs }: { recorded: boolean; createdDirs: readonly string[] },
): Promise<SettledCall> {
  recorder.phase('report');
  const callTimings = recorder.snapshot(readCallNodeMs(result.tracePath));
  const diagnosticsDocument = readRunDiagnosticsDocument(result.diagnosticsPath);
  if (recorded || call.action === 'call') {
    writeCallTimings(path.dirname(result.artifactManifestPath), callTimings);
    return { result, violation, callTimings, diagnosticsDocument };
  }
  const summary = { ...call, timings: callTimings };
  const compact = await compactCallArtifacts(result, summary, diagnosticsDocument, createdDirs);
  return { result: compact, violation, callTimings, diagnosticsDocument };
}

/**
 * Trim a completed call's package to trace.json, summary.json, artifact-manifest.json, the
 * action's own artifacts, and diagnostics.json when the call failed or has findings to review.
 * Only files this call's manifest indexes and directories it created are removed, so nothing
 * else in the directory is touched. Returns the result without a diagnostics path that no
 * longer exists.
 */
async function compactCallArtifacts(
  result: RecipeRunEvidence,
  call: CallSummary,
  diagnostics: RunDiagnosticsDocument | null,
  createdDirs: readonly string[],
): Promise<RecipeRunEvidence> {
  const artifactsDir = path.dirname(result.artifactManifestPath);
  const manifest = readDocument(result.artifactManifestPath);
  const summary = readDocument(result.summaryPath);
  if (!Array.isArray(manifest.artifacts))
    throw new Error(`${result.artifactManifestPath} lists no artifacts.`);

  const keepDiagnostics = result.status !== 'pass' || (result.sideFindings?.counts.total ?? 0) > 0;
  const removed = (entry: unknown): entry is { path: string } =>
    isRecord(entry) &&
    typeof entry.path === 'string' &&
    // An action's own artifact names its node; the engine's files name none.
    entry.nodeId === undefined &&
    (RECIPE_PROOF_FILES.has(entry.path) || (entry.path === DIAGNOSTICS_FILE && !keepDiagnostics));
  const dropped = manifest.artifacts.filter(removed);
  manifest.artifacts = manifest.artifacts.filter((entry) => !removed(entry));

  if (isRecord(summary.sideFindings)) {
    const { appLogPath: _log, appLogRedacted: _redacted, ...sideFindings } = summary.sideFindings;
    if (!keepDiagnostics) delete sideFindings.diagnosticsPath;
    summary.sideFindings = sideFindings;
  }
  summary.call = { ...call, args: redactEmbeddedCredentials(call.args) };

  // The manifest closes a package: without it a live evidence page reads the call as still
  // running, so it goes first and comes back last.
  fs.rmSync(result.artifactManifestPath);
  for (const entry of dropped) fs.rmSync(path.join(artifactsDir, entry.path), { force: true });
  for (const dir of createdDirs)
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  await writeDocument(artifactsDir, 'summary.json', summary);
  if (keepDiagnostics && diagnostics) {
    const { rawArtifact: _rawArtifact, ...source } = diagnostics.source;
    await writeDocument(artifactsDir, DIAGNOSTICS_FILE, { ...diagnostics, source });
  }
  await writeDocument(artifactsDir, 'artifact-manifest.json', manifest);

  if (keepDiagnostics) return result;
  const { diagnosticsPath: _diagnosticsPath, ...compact } = result;
  return compact;
}

function readDocument(file: string): Record<string, unknown> {
  const document: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isRecord(document)) throw new Error(`${file} is not a JSON object.`);
  return document;
}

function writeDocument(artifactsDir: string, name: string, document: object): Promise<void> {
  return writeContainedArtifact(
    artifactsDir,
    name,
    `${JSON.stringify(document, null, 2)}\n`,
    `Call ${name}`,
  );
}

export function readCallOutput(tracePath: string): unknown {
  const entry = readCallTraceEntry(tracePath);
  return entry && Object.prototype.hasOwnProperty.call(entry, 'output') ? entry.output : undefined;
}

// The action node's own duration, so the timing line separates it from the call's overhead.
function readCallNodeMs(tracePath: string): number | undefined {
  const durationMs = readCallTraceEntry(tracePath)?.durationMs;
  return typeof durationMs === 'number' ? durationMs : undefined;
}

function readCallTraceEntry(tracePath: string): Record<string, unknown> | undefined {
  try {
    const trace = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
    const entries = Array.isArray(trace)
      ? trace
      : isRecord(trace) && Array.isArray(trace.entries)
        ? trace.entries
        : [];
    const entry = entries.find((item: unknown) => isRecord(item) && item.nodeId === 'call');
    return isRecord(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

// Absolute paths of the screenshots the call wrote, so an agent never guesses where they are.
// Stills taken from a recording (metadata.recordedEvidence) are not the call's own screenshots.
export function callScreenshots(manifestPath: string): string[] {
  try {
    const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const entries =
      isRecord(manifest) && Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
    return entries.flatMap((entry: unknown) => {
      if (
        !isRecord(entry) ||
        entry.type !== 'screenshot' ||
        typeof entry.path !== 'string' ||
        (isRecord(entry.metadata) && entry.metadata.recordedEvidence !== undefined)
      )
        return [];
      const absolute = path.resolve(path.dirname(manifestPath), entry.path);
      return fs.existsSync(absolute) ? [absolute] : [];
    });
  } catch {
    return [];
  }
}
