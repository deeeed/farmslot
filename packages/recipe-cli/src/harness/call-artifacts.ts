// call-artifacts — what a single-action `call` leaves on disk. The engine writes a
// full recipe package; one ad-hoc action needs its trace, summary, artifact manifest
// and whatever the action itself produced, so the recipe proof files go once the
// call has completed.
import fs from 'node:fs';
import path from 'node:path';

import { isRecord } from './parse-args.js';
import type { RecipeRunEvidence } from './run-diagnostics.js';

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

/** The inputs (already redacted) and timings a call keeps in summary.json instead of in own files. */
export type CallSummaryMetadata = Readonly<Record<string, unknown>>;

/**
 * Trim a completed call's package to trace.json, summary.json, artifact-manifest.json, the
 * action's own artifacts, and diagnostics.json when the call failed or has findings to review.
 * Only files this call's manifest indexes are removed, so nothing else in the directory is
 * touched. Returns the result without a diagnostics path that no longer exists.
 */
export function compactCallArtifacts(
  result: RecipeRunEvidence,
  call: CallSummaryMetadata,
): RecipeRunEvidence {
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
