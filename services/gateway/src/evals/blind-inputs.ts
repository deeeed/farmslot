import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import {
  EVAL_EXPOSED_TRIAL_REASON,
  type EvalBlindTrial,
  type EvalComparisonEligibility,
  type ResultPackageManifest,
  type Run,
} from '@farmslot/protocol';
import { parseUnifiedDiff } from '@farmslot/protocol/client-cache';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import { isSourceCodePath, type SourceDiffFilter } from '../core/source-diff-filter.js';

import { usesEvalTrialCapsule } from './trial-policy.js';

const auditScript = readFileSync(new URL('./blind-inputs.py', import.meta.url), 'utf8');
export const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export function stablePatchId(diff: string): Promise<string> {
  if (!diff.trim()) return Promise.resolve('');
  if (!diff.startsWith('diff --git '))
    throw new Error('A native contribution diff is required for comparison.');
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['patch-id', '--stable'], { signal: AbortSignal.timeout(30_000) });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.resume();
    child.once('error', reject);
    child.stdin.once('error', reject);
    child.once('close', (code) => {
      const lines = output.trim().split('\n');
      const id = lines[0]?.split(/\s+/)[0] ?? '';
      if (code !== 0 || lines.length !== 1 || !FULL_COMMIT.test(id))
        reject(new Error('Could not compute a single stable contribution patch identity.'));
      else resolve(id);
    });
    child.stdin.end(diff);
  });
}

/** Apply the contribution filter to native reference sections without rewriting hunks. */
export function sourceComparisonDiff(diff: string, filter: SourceDiffFilter): string {
  if (!diff.startsWith('diff --git '))
    throw new Error(
      'A native reference contribution diff is required for blind trials. Archive the existing experiment and recreate it with eval.experiment.create.',
    );
  return diff
    .split(/(?=^diff --git )/m)
    .filter((section) => {
      const files = parseUnifiedDiff(section);
      const file = files[0];
      if (files.length !== 1 || !file || file.malformed || (!file.oldPath && !file.newPath))
        throw new Error('The reference contribution diff cannot be parsed.');
      return [file.oldPath, file.newPath].some((name) => name && isSourceCodePath(name, filter));
    })
    .join('');
}

export function referenceCommits(
  reference: Pick<ResultPackageManifest, 'source' | 'diff' | 'head'>,
): string[] {
  const source = reference.source;
  const candidates = [
    reference.diff.headSha,
    reference.head?.headSha,
    ...(source.kind === 'merged-pr'
      ? [source.headSha, source.prHeadSha, source.mergeCommitSha]
      : []),
    ...(source.kind === 'git-ref' ? [source.headSha] : []),
  ];
  return [
    ...new Set(
      candidates.filter(
        (value): value is string => typeof value === 'string' && FULL_COMMIT.test(value),
      ),
    ),
  ];
}

export function referenceInputMarkers(
  reference: Pick<
    ResultPackageManifest,
    'source' | 'diff' | 'head' | 'familyId' | 'packageId' | 'packageHash'
  >,
  manifestPath: string,
  packagePath: string,
): string[] {
  const commits = referenceCommits(reference);
  const source = reference.source;
  return [
    ...new Set(
      [
        manifestPath,
        packagePath,
        reference.packageId,
        reference.packageHash,
        // The operator family id can name the source PR; workers get an opaque one.
        reference.familyId,
        ...commits.flatMap((sha) => [sha, sha.slice(0, 7)]),
        ...(source.kind === 'merged-pr'
          ? [
              source.url ?? '',
              source.title ?? '',
              `${source.repo}#${source.prNumber}`,
              `#${source.prNumber}`,
              `/pull/${source.prNumber}`,
              `pr${source.prNumber}`,
              // A bare PR id, as in a `<number>-...` slug: matched as a whole token. Shorter
              // numbers are too common to tell apart; the forms above still cover them.
              ...(source.prNumber >= 100 ? [String(source.prNumber)] : []),
            ]
          : []),
        ...(source.kind === 'prior-run' ? [source.runId] : []),
      ].filter(Boolean),
    ),
  ];
}

/**
 * The first marker found in `text`. A purely numeric marker (a bare PR id) matches only as a
 * whole alphanumeric token, so hex digests never match it; every other marker is a substring.
 */
export function blindMarkerIn(text: string, markers: readonly string[]): string | undefined {
  const lower = text.toLowerCase();
  return markers.find((marker) =>
    /^\d+$/.test(marker)
      ? new RegExp(`(?<![0-9a-z])${marker}(?![0-9a-z])`).test(lower)
      : lower.includes(marker.toLowerCase()),
  );
}

/**
 * The blind problem text, once it and every worker-visible name outside the task files (its root
 * path, branch, variant, ticket and launch environment) are free of reference material.
 */
export function assertBlindRunInputs(
  run: Pick<Run, 'ticketData' | 'branch' | 'variant' | 'ticketOrPr'>,
  taskRoot: string,
  launchEnvironment: string | undefined,
  markers: readonly string[],
): string {
  const problem = assertBlindProblem(run.ticketData?.description, markers);
  assertBlindWorkerSurfaces(
    {
      'task root': taskRoot,
      branch: run.branch,
      variant: run.variant,
      ticket: run.ticketOrPr,
      'launch environment': launchEnvironment,
    },
    markers,
  );
  return problem;
}

/** Throws when a worker-visible name carries reference material. */
export function assertBlindWorkerSurfaces(
  surfaces: Record<string, string | null | undefined>,
  markers: readonly string[],
): void {
  for (const [name, value] of Object.entries(surfaces))
    if (value && blindMarkerIn(value, markers) !== undefined)
      throw new Error(`Reference material is present in the worker ${name}.`);
}

export function assertBlindProblem(
  problem: string | undefined,
  markers: readonly string[],
): string {
  const text = problem?.trim();
  if (!text)
    throw new Error(
      'A blind eval requires explicit ticket/problem text. Set the experiment objective; PR descriptions are not used.',
    );
  if (/^diff --git |^@@ /m.test(text) || blindMarkerIn(text, markers) !== undefined)
    throw new Error(
      'The problem statement contains reference material. Supply the ticket problem text only.',
    );
  return text;
}

/** Worker output the audit skips: files under `roots` and files ending in `suffix`. */
export interface BlindWorkerOutputs {
  roots: readonly string[];
  suffix: string;
}

/** Without `workerOutputs`, every file in the task tree is a worker input. */
export function buildBlindInputAuditCommand(
  root: string,
  markers: readonly string[],
  workerOutputs?: BlindWorkerOutputs,
): string {
  const request = { root, markers, ...(workerOutputs ? { worker_outputs: workerOutputs } : {}) };
  return `python3 - ${shSingleQuote(JSON.stringify(request))} <<'FARMSLOT_BLIND_INPUTS_PY'\n${auditScript}\nFARMSLOT_BLIND_INPUTS_PY`;
}

export function blindTrialEligibility(
  blind: EvalBlindTrial | undefined,
): EvalComparisonEligibility {
  if (!blind?.firstOutput || (usesEvalTrialCapsule(blind) && !blind.isolation?.verifiedAt))
    return { status: 'invalid', reason: 'Blind trial provenance or first output is missing.' };
  if (blind.invalidReason) return { status: 'invalid', reason: blind.invalidReason };
  const identity = {
    firstOutputHeadSha: blind.firstOutput.headSha,
    candidatePatchId: blind.firstOutput.patchId,
    referencePatchId: blind.referencePatchId,
  };
  if (blind.exposed) return { ...identity, status: 'invalid', reason: EVAL_EXPOSED_TRIAL_REASON };
  if (blind.proof)
    return blind.firstOutput.proofPackage
      ? { ...identity, status: 'eligible' }
      : { ...identity, status: 'invalid', reason: 'Frozen proof output is missing.' };
  if (blind.reviewInput)
    return blind.firstOutput.reviewPackage
      ? { ...identity, status: 'eligible' }
      : { ...identity, status: 'invalid', reason: 'Frozen review output is missing.' };
  return usesEvalTrialCapsule(blind) &&
    blind.firstOutput.patchId &&
    blind.firstOutput.patchId === blind.referencePatchId
    ? { ...identity, status: 'contaminated', reason: 'First output matches the reference patch.' }
    : { ...identity, status: 'eligible' };
}
