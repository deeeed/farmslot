// The report a project's `native_coverage` hook prints: one JSON object on its last stdout line.
import {
  type EvalHostCoverage,
  type EvalNativeArtifact,
  type ExecResult,
  isRecord,
} from '@farmslot/protocol';

import { parseJsonObject } from '../prepare/pinned-prepare.js';

import { FULL_COMMIT } from './blind-inputs.js';

export type BuildCoverage = Omit<EvalHostCoverage, 'machine' | 'platform' | 'slotId'>;

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function reportedArtifact(value: unknown, baseSha: string): EvalNativeArtifact | undefined {
  if (!isRecord(value)) return undefined;
  const runId = text(value.runId);
  const revision = text(value.revision);
  const { match } = value;
  if (!runId || !revision || !FULL_COMMIT.test(revision)) return undefined;
  if (match !== 'exact' && match !== 'ancestor' && match !== 'fingerprint') return undefined;
  if (match === 'exact' && revision !== baseSha) return undefined;
  const source = text(value.source);
  return { runId, revision, match, ...(source ? { source } : {}) };
}

function reportedCoverage(entry: Record<string, unknown>, baseSha: string): BuildCoverage {
  const nativeFingerprint = text(entry.nativeFingerprint);
  const detail = text(entry.detail);
  const shared = {
    ...(nativeFingerprint ? { nativeFingerprint } : {}),
    ...(detail ? { detail } : {}),
  };
  if (entry.status === 'covered') {
    const artifact = reportedArtifact(entry.artifact, baseSha);
    return artifact
      ? { status: 'covered', artifact, ...shared }
      : { ...shared, status: 'unverified', detail: 'reported covered without a valid artifact' };
  }
  if (entry.status === 'missing-native-build') return { status: 'missing-native-build', ...shared };
  return { status: 'unverified', ...shared, detail: detail ?? 'the hook could not tell' };
}

const lastLine = (output: string) =>
  output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);

/** The hook's answers by commit, or why it gave none. Only a completed hook is believed. */
export function parseCoverageReport(
  result: Pick<ExecResult, 'stdout' | 'stderr' | 'exitCode'>,
): { reports: Map<string, BuildCoverage> } | { failure: string } {
  const line = lastLine(result.stdout);
  if (result.exitCode !== 0)
    return {
      failure: `native_coverage exited ${result.exitCode}: ${lastLine(result.stderr) ?? line ?? 'no output'}`,
    };
  const report = parseJsonObject(line ?? null);
  if (!Array.isArray(report?.cases))
    return { failure: 'native_coverage printed no JSON report on its last line' };
  const reports = new Map<string, BuildCoverage>();
  for (const entry of report.cases) {
    if (!isRecord(entry)) continue;
    const baseSha = text(entry.baseSha);
    if (baseSha) reports.set(baseSha, reportedCoverage(entry, baseSha));
  }
  return { reports };
}
