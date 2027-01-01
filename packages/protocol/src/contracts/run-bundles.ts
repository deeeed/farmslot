import { isFullCommit } from '../evals/suite-launch.js';
import { isRecord } from '../recipe/common.js';

import type { Run, RunDecisionPayload } from './runs.js';

export const RUN_BUNDLE_VERSION = 1 as const;

export const RUN_BUNDLE_IMPORT_HTTP_PATH = '/api/run-bundles/import';

export type RunBundleProfile = 'reference' | 'family' | 'full';

export type RunBundleRemapPolicy = 'preserve-ids' | 'remap-ids' | 'reference-only';

export type RunBundleImportMode = 'reference-only' | 'seed' | 'mirror';

/** Work a skill did in a plain checkout, with no gateway run behind it (ADR-039 Amendment 14). */
export interface SkillOnlyOrigin {
  kind: 'skill-only';
  attemptId: string;
  repo: string | null;
  baseSha: string | null;
  headSha: string | null;
}

export interface RunImportProvenance {
  importedFromRunId: string;
  importedAt: string;
  sourceGatewayUrl?: string;
  sourceFarmslotRoot?: string;
  bundleId?: string;
  mode: RunBundleImportMode;
  /** Where the work came from when no gateway dispatched it. No command clears it. */
  origin?: SkillOnlyOrigin;
  /** Source digest aliases resolve only to target-owned captures after import. */
  artifactBundleRefs?: Record<string, RunArtifactBundleRef>;
}

/** Gateway-owned immutable capture; the Run store remains lifecycle authority. */
export interface RunArtifactBundleRef {
  storeId: string;
  bundleDigest: string;
  taskKey: string;
  /** Original output inventory identity, including historical reviews. */
  manifestDigest: string;
}

export interface RunBundleRetentionPolicy {
  maxBundleBytes: number;
  maxStoreBytes: number;
  metadataReserveBytes: number;
  mediaRetentionDays: number;
}

export interface RunBundleRetainResult {
  ref: RunArtifactBundleRef;
  missingData: string[];
}

export interface RunBundleSource {
  gatewayUrl?: string;
  farmslotRoot: string;
  runIds: string[];
}

export interface RunBundleEntryMeta {
  sha256: string;
  bytes: number;
  path: string;
}

export interface RunBundleDebriefEvidence {
  acceptedBundleDigest: string;
  manifestDigest: string;
  /** Task-relative evidence locators in the debrief mapped to verified archive entries. */
  files: Record<string, string>;
}

/** Runners whose native session JSONL a skill-only pack may carry. */
export const RUN_BUNDLE_TRANSCRIPT_RUNNERS = [
  'claude',
  'codex',
  'pi',
  'antigravity',
  'grok',
] as const;
export type RunBundleTranscriptRunner = (typeof RUN_BUNDLE_TRANSCRIPT_RUNNERS)[number];

/** One opt-in transcript, outside the task tree at `transcripts/<taskKey>/<sessionKey>.jsonl`. */
export interface RunBundleTranscript {
  path: string;
  runner: RunBundleTranscriptRunner;
  sessionKey: string;
}

export interface RunBundleRunEntry {
  originalRunId: string;
  runPath: string;
  taskKey?: string;
  artifactBundleDigests?: string[];
  taskDebriefEvidence?: RunBundleDebriefEvidence;
  taskRelativePath?: string;
  packagePaths?: string[];
  missingData?: string[];
  origin?: SkillOnlyOrigin;
  transcripts?: RunBundleTranscript[];
}

export interface RunBundleManifest {
  version: typeof RUN_BUNDLE_VERSION;
  profile: RunBundleProfile;
  exportedAt: string;
  bundleId: string;
  source: RunBundleSource;
  remapPolicy: RunBundleRemapPolicy;
  runs: RunBundleRunEntry[];
  entries: Record<string, RunBundleEntryMeta>;
  missingData?: string[];
}

export interface RunBundleExportRequest {
  farmslotRoot: string;
  runIds?: string[];
  profile: RunBundleProfile;
  gatewayUrl?: string;
  remapPolicy?: RunBundleRemapPolicy;
}

export interface RunBundleExportResult {
  manifest: RunBundleManifest;
  outputPath: string;
  runCount: number;
}

export interface RunBundleImportRequest {
  farmslotRoot: string;
  bundlePath: string;
  mode: RunBundleImportMode;
  force?: boolean;
}

export interface RunBundleImportResult {
  manifest: RunBundleManifest;
  importedRunIds: string[];
  /** The imported ids that were already here: importing the same skill-only pack changes nothing. */
  existingRunIds?: string[];
  idMap: Record<string, string>;
  packagePaths: string[];
}

export interface RunBundleListResult {
  manifest: RunBundleManifest;
}

export function isRunBundleProfile(value: unknown): value is RunBundleProfile {
  return value === 'reference' || value === 'family' || value === 'full';
}

export function isRunBundleImportMode(value: unknown): value is RunBundleImportMode {
  return value === 'reference-only' || value === 'seed' || value === 'mirror';
}

export function isSkillOnlyOrigin(value: unknown): value is SkillOnlyOrigin {
  const sha = (commit: unknown) =>
    commit === null || (typeof commit === 'string' && isFullCommit(commit));
  return (
    isRecord(value) &&
    value.kind === 'skill-only' &&
    typeof value.attemptId === 'string' &&
    value.attemptId.length > 0 &&
    (value.repo === null ||
      (typeof value.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value.repo))) &&
    sha(value.baseSha) &&
    sha(value.headSha)
  );
}

/**
 * Nobody controlled what a skill-only run's worker could read, so it never counts on a blind
 * scoreboard. Every scoreboard must call this.
 */
export function isSkillOnlyRun(run: Pick<Run, 'importProvenance'>): boolean {
  return run.importProvenance?.origin?.kind === 'skill-only';
}

export function isRunBundleManifest(value: unknown): value is RunBundleManifest {
  if (!value || typeof value !== 'object') return false;
  const record = value as RunBundleManifest;
  return (
    record.version === RUN_BUNDLE_VERSION &&
    isRunBundleProfile(record.profile) &&
    typeof record.exportedAt === 'string' &&
    typeof record.bundleId === 'string' &&
    !!record.source &&
    typeof record.source.farmslotRoot === 'string' &&
    Array.isArray(record.source.runIds) &&
    typeof record.remapPolicy === 'string' &&
    Array.isArray(record.runs) &&
    !!record.entries &&
    typeof record.entries === 'object'
  );
}

/** The reader and collector must pin the same captured decision snapshot. */
export function decisionArtifactBundleRef(
  run: Pick<Run, 'output'>,
  payload: RunDecisionPayload | undefined,
): RunArtifactBundleRef | undefined {
  if (payload?.kind === 'ready') return payload.prPackage?.artifactBundle;
  if (payload?.kind === 'review') return payload.artifactBundle;
  if (payload?.kind === 'output-review')
    return (
      payload.artifactBundle ??
      (payload.manifestDigest === run.output?.manifestDigest
        ? run.output.artifactBundle
        : undefined)
    );
  return undefined;
}
