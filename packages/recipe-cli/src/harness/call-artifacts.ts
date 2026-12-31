// call-artifacts — what a single-action `call` leaves on disk. The engine writes a
// full recipe package; one ad-hoc action needs its trace, summary, artifact manifest
// and whatever the action itself produced, so the recipe proof files go once the
// call has completed.
import fs from 'node:fs';
import path from 'node:path';

import { type CallTimingRecorder, type CallTimings, writeCallTimings } from './call-timings.js';
import { isRecord } from './parse-args.js';
import {
  readRunDiagnosticsDocument,
  type RecipeRunEvidence,
  type RunDiagnosticsDocument,
} from './run-diagnostics.js';

/** Where a call's files go, printed under every `call --help`. */
export const CALL_ARTIFACTS_HELP =
  'Artifacts: omit --artifacts-dir for exploratory calls. Each call then writes to its own\n' +
  'calls/<action>-<uuid> directory, which publication leaves out. A directory you pass is\n' +
  'published with the task and counts toward its file cap; pass one only for evidence to\n' +
  'publish, or to rerun a call with --approve-plan.';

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
/** Directories the engine creates for every run, removed when the call left them empty. */
const ENGINE_DIRS = ['stills', 'network'] as const;

/** What a call keeps about itself in summary.json. */
interface CallSummary {
  action: string;
  /** Already redacted. */
  args: Record<string, unknown>;
  timings: CallTimings;
}

interface SettledCall {
  result: RecipeRunEvidence;
  callTimings: CallTimings;
  /** Read before the trim, which keeps the file only when it has something to review. */
  diagnosticsDocument: RunDiagnosticsDocument | null;
}

/** Leave a completed call's files: a recorded call, and one that runs another recipe, keep all. */
export function settleCallArtifacts(
  result: RecipeRunEvidence,
  recorder: CallTimingRecorder,
  call: Omit<CallSummary, 'timings'>,
  recorded: boolean,
): SettledCall {
  recorder.phase('report');
  const callTimings = recorder.snapshot(readCallNodeMs(result.tracePath));
  const diagnosticsDocument = readRunDiagnosticsDocument(result.diagnosticsPath);
  if (recorded || call.action === 'call') {
    writeCallTimings(path.dirname(result.artifactManifestPath), callTimings);
    return { result, callTimings, diagnosticsDocument };
  }
  const compact = compactCallArtifacts(result, { ...call, timings: callTimings });
  return { result: compact, callTimings, diagnosticsDocument };
}

/**
 * Trim a completed call's package to trace.json, summary.json, artifact-manifest.json, the
 * action's own artifacts, and diagnostics.json when the call failed or has findings to review.
 * Only files this call's manifest indexes are removed, so nothing else in the directory is
 * touched. Returns the result without a diagnostics path that no longer exists.
 */
function compactCallArtifacts(result: RecipeRunEvidence, call: CallSummary): RecipeRunEvidence {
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
  summary.call = call;

  // The index goes first: an interruption leaves unindexed files, never dangling entries.
  replaceDocument(result.artifactManifestPath, manifest);
  replaceDocument(result.summaryPath, summary);
  if (keepDiagnostics && result.diagnosticsPath) {
    const diagnostics = readDocument(result.diagnosticsPath);
    if (isRecord(diagnostics.source)) delete diagnostics.source.rawArtifact;
    replaceDocument(result.diagnosticsPath, diagnostics);
  }
  for (const entry of dropped) fs.rmSync(path.join(artifactsDir, entry.path), { force: true });
  for (const name of ENGINE_DIRS) {
    const dir = path.join(artifactsDir, name);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }

  if (keepDiagnostics) return result;
  const { diagnosticsPath: _diagnosticsPath, ...compact } = result;
  return compact;
}

function readDocument(file: string): Record<string, unknown> {
  const document: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isRecord(document)) throw new Error(`${file} is not a JSON object.`);
  return document;
}

function replaceDocument(file: string, document: Record<string, unknown>): void {
  const partial = `${file}.partial`;
  fs.writeFileSync(partial, `${JSON.stringify(document, null, 2)}\n`);
  fs.renameSync(partial, file);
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
