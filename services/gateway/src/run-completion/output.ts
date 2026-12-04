import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type ArtifactRef,
  FLOW_WORKER_REPORT_ARTIFACTS,
  isTerminalRunStatus,
  PipelineSteps,
  RecordedEvidenceReadError,
  type Run,
  runClaimOverrideSnapshotIdentity,
  type RunDecision,
  type RunOutput,
  runOutputReviewEnabled,
  type RunStatus,
} from '@farmslot/protocol';
import {
  isRunBundleMedia,
  OPTIONAL_RECEIPT_UNAVAILABLE,
  parseRunBundleMissingData,
  waitForRunBundleQueueTurn,
} from '@farmslot/run-bundle';

import { getCopilotRuntime } from '../copilot-runtime/controller.js';
import { GATEWAY_OWNED_DIFF_ARTIFACT_PATHS } from '../core/artifact-copy-policy.js';
import { failedBeforeWorkerLaunch } from '../run-lifecycle/pre-worker-failure.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';

import { type ArtifactMirrorOptions, refreshArtifactMirror } from './artifact-mirror.js';
import { timeCompletePhase } from './phase-timing.js';
import {
  publicationBaselineContext,
  resolvePublicationManifest,
  scanArtifacts,
} from './publication-artifacts.js';
import { writePublicationSelectionSnapshot } from './recorded-publication-evidence.js';
import {
  createRunArtifactAcquisition,
  readRetainedRunText,
  retainCapturedRunArtifacts,
  retainedRunArtifactManifest,
  retainedRunBundleRef,
  retainedRunExcludedPaths,
} from './retained-artifacts.js';

// Completion writes the gateway diff files after the worker output gate opens.
// Keep them browsable without changing the report and evidence being reviewed. The retained
// capture key still names their content, so a capture after they change keeps the new bytes.
export function outputManifestDigest(artifacts: ArtifactRef[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [...artifacts]
          .filter((artifact) => !GATEWAY_OWNED_DIFF_ARTIFACT_PATHS.has(artifact.path))
          .sort((a, b) => a.path.localeCompare(b.path))
          .map(({ path: file, sha256, sizeBytes }) => ({ path: file, sha256, sizeBytes })),
      ),
    )
    .digest('hex');
}

/** Only report-producing artifact runs request acknowledgement. Eval packages
 * and publication reviews keep their own existing decisions. */
export function outputReviewDecisions(run: Run, output: RunOutput): RunDecision[] {
  const decisions = structuredClone(run.decisions);
  const prior = decisions.filter((decision) => decision.payload?.kind === 'output-review');
  const sameCapture = (decision: RunDecision) =>
    decision.payload?.kind === 'output-review' &&
    decision.payload.manifestDigest === output.manifestDigest &&
    decision.payload.reportPath === output.reportPath;
  const eligible =
    !output.closedAt &&
    output.workerFinished &&
    output.reportPath &&
    !output.captureError &&
    runOutputReviewEnabled(run);
  if (
    eligible &&
    prior.some(
      (decision) =>
        sameCapture(decision) && (!decision.resolvedAt || decision.resolvedAction === 'close-run'),
    )
  )
    return decisions;
  for (const decision of prior) {
    if (!decision.resolvedAt) {
      decision.resolvedAt = new Date().toISOString();
      decision.resolvedAction = 'superseded';
    }
  }
  if (!eligible || !output.reportPath) return decisions;
  const reviewed = prior.some(
    (decision) => decision.resolvedAction === 'mark-reviewed' && sameCapture(decision),
  );
  const capturedReview = prior
    .slice()
    .reverse()
    .find((decision) => sameCapture(decision))?.payload;
  decisions.push({
    id: randomUUID(),
    type: 'engine_output_review',
    title: reviewed ? 'Close reviewed run output' : 'Review run output',
    description:
      'The worker has produced a report. Review its findings, gaps and evidence. Marking it reviewed does not approve a release, publish anything or change the worker outcome.',
    actions: [
      {
        id: 'close-run',
        label: 'Close run',
        style: 'primary',
        description:
          'Close finished execution and release its resources. Keep the recorded verdict and all coverage gaps; do not publish or approve a release.',
      },
      ...(!reviewed
        ? [
            {
              id: 'mark-reviewed',
              label: 'Mark reviewed',
              style: 'secondary' as const,
              description:
                'Acknowledge this exact report and evidence snapshot. The recorded verdict stays unchanged.',
            },
          ]
        : []),
    ],
    createdAt: new Date().toISOString(),
    payload: {
      kind: 'output-review',
      ...(output.artifactBundle ? { artifactBundle: output.artifactBundle } : {}),
      manifestDigest: output.manifestDigest,
      reportPath: output.reportPath,
      ...(capturedReview?.kind === 'output-review'
        ? {
            ...(capturedReview.claimOverrideReceiptIds
              ? { claimOverrideReceiptIds: capturedReview.claimOverrideReceiptIds }
              : {}),
            ...(capturedReview.visualJudgmentReceiptIds
              ? { visualJudgmentReceiptIds: capturedReview.visualJudgmentReceiptIds }
              : {}),
          }
        : {}),
    },
  });
  return decisions;
}

/**
 * Statuses that can follow the worker's last turn: a capture there (a reviewer reading the
 * output, a refresh while a result decision waits) must not turn finished output back into
 * running output, unless the monitor is running again for a relaunched worker.
 */
const AFTER_WORKER_STATUSES: readonly RunStatus[] = [
  'monitoring',
  'paused',
  'blocked',
  'reviewing',
  'needs-decision',
  'human-gating',
  'completing',
];

/** The current monitor step is watching a worker: not started yet, or relaunched. */
function monitorActive(run: Run): boolean {
  const status = run.steps.find((step) => step.name === PipelineSteps.MONITOR)?.status;
  return status === 'pending' || status === 'running';
}

/** The current monitor step ended on the worker's own completion signal. */
function monitorSawWorkerFinish(run: Run): boolean {
  const monitor = run.steps.find((step) => step.name === PipelineSteps.MONITOR);
  const signal = monitor?.outputs?.workerSignal;
  const status =
    signal && typeof signal === 'object' ? (signal as { status?: unknown }).status : undefined;
  return monitor?.status === 'done' && (status === 'complete' || status === 'done');
}

function outputWorkerFinished(run: Run, workerFinished: boolean): boolean {
  return (
    workerFinished ||
    (AFTER_WORKER_STATUSES.includes(run.status) &&
      !monitorActive(run) &&
      (Boolean(run.output?.workerFinished) || monitorSawWorkerFinish(run))) ||
    Boolean(run.completedAt) ||
    isTerminalRunStatus(run.status)
  );
}

/** Keep retained files readable, but retire a review of an invalid snapshot. */
export function failRunOutputCapture(runId: string, error: unknown, workerFinished = false): Run {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);
  const output: RunOutput = {
    workerFinished: outputWorkerFinished(run, workerFinished),
    capturedAt: new Date().toISOString(),
    ...(run.output?.closedAt
      ? {
          closedAt: run.output.closedAt,
          closeError: run.output.closeError,
          cleanupPending: run.output.cleanupPending,
        }
      : {}),
    artifactManifest: run.output?.artifactManifest ?? [],
    manifestDigest: run.output?.manifestDigest ?? '',
    reportPath: run.output?.reportPath,
    ...(run.output?.artifactBundle ? { artifactBundle: run.output.artifactBundle } : {}),
    retentionMissingData: run.output?.retentionMissingData,
    captureError: error instanceof Error ? error.message : String(error),
  };
  return updateRun(runId, { output, decisions: outputReviewDecisions(run, output) });
}

// One capture per run at a time. A replayed review and the recovered review gate both
// snapshotted the same committed bundle, and the one that committed second failed its
// step with "A newer retained capture committed" (F305). A queued capture reads the run
// after the previous one committed, so it builds on that capture, but it still belongs
// to the attempt it was called for.
const capturesInFlight = new Map<string, Promise<void>>();

interface CaptureAttempt {
  taskFile: string;
  generation: number | undefined;
}

/** Capture before completion policy can skip COMPLETE, including partial work. */
export function captureRunOutput(
  runId: string,
  mirror = true,
  workerFinished = false,
  options: ArtifactMirrorOptions = {},
): Promise<number> {
  return queueOutputCapture(runId, mirror, workerFinished, options, 'snapshot');
}

/** Keep final raw artifacts without rewriting the report snapshot the person judged. */
export function retainFinalRunArtifacts(runId: string): Promise<number> {
  return queueOutputCapture(runId, Boolean(getRun(runId)?.slotId), false, {}, 'final-result');
}

/**
 * Decided when the capture runs, after any queued capture committed: a missing source is a
 * loss only once there was output to lose. A run that positively failed before its worker
 * launched and retained nothing has no final result; an empty source then copies and
 * prunes nothing, the gateway's mirrored task files are captured, and release can proceed.
 */
function finalResultMirrorOptions(run: Run): ArtifactMirrorOptions {
  return failedBeforeWorkerLaunch(run) &&
    !run.output?.artifactManifest.length &&
    !run.output?.artifactBundle
    ? { keepMirrorWithoutSource: true }
    : { requireSourceArtifacts: true };
}

type CapturePurpose = 'snapshot' | 'final-result';

function queueOutputCapture(
  runId: string,
  mirror: boolean,
  workerFinished: boolean,
  options: ArtifactMirrorOptions,
  purpose: CapturePurpose,
): Promise<number> {
  const run = getRun(runId);
  if (!run?.taskFile) return Promise.resolve(0);
  const attempt = { taskFile: run.taskFile, generation: run.engineState?.generation };
  const capture = () =>
    captureRunOutputNow(runId, mirror, workerFinished, options, attempt, purpose);
  const previous = capturesInFlight.get(runId) ?? Promise.resolve();
  const next = timeCompletePhase('capture.queue', () =>
    waitForRunBundleQueueTurn(previous, `output capture of run ${runId}`),
  ).then(capture);
  // An expired capture refuses promptly, but its tail still orders followers behind the predecessor.
  const settled = Promise.allSettled([previous, next]).then(() => undefined);
  capturesInFlight.set(runId, settled);
  void settled.then(() => {
    if (capturesInFlight.get(runId) === settled) capturesInFlight.delete(runId);
  });
  return next;
}

async function captureRunOutputNow(
  runId: string,
  mirror: boolean,
  workerFinished: boolean,
  options: ArtifactMirrorOptions,
  attempt: CaptureAttempt,
  purpose: CapturePurpose,
): Promise<number> {
  const run = getRun(runId);
  if (!run?.taskFile) return 0;
  const taskFile = run.taskFile;
  const generation = run.engineState?.generation;
  if (taskFile !== attempt.taskFile || generation !== attempt.generation)
    throw new Error('Run attempt changed while retrieving output; refresh the current attempt');
  const acquisition = options.acquisition ?? createRunArtifactAcquisition(run);
  let sourceEmpty = false;
  const finalPolicy = purpose === 'final-result' ? finalResultMirrorOptions(run) : undefined;
  const mirrorOptions: ArtifactMirrorOptions = finalPolicy?.keepMirrorWithoutSource
    ? {
        ...options,
        ...finalPolicy,
        onEmptySource: () => {
          sourceEmpty = true;
        },
      }
    : { ...options, ...finalPolicy };
  let copied = 0;
  if (mirror && !run.reviewWorkspace)
    copied = await timeCompletePhase('capture.mirror', () =>
      refreshArtifactMirror(run, { ...mirrorOptions, acquisition }),
    );
  else mirrorOptions.onEmptySource?.();
  const scanned = await timeCompletePhase('capture.scan', () =>
    scanArtifacts(path.dirname(taskFile)),
  );
  // A retried release must not replace what an earlier final retention kept (media can be
  // acquired straight into that bundle and its staging copy removed) with a capture of a
  // source the mirror found empty or could not inspect. A retained capture removes its
  // media from the gateway task, so media still there was not retained: rather than a
  // replacement that could drop what the earlier bundle kept, release stops and holds it.
  if (sourceEmpty && run.artifactBundle) {
    const media = scanned.filter((artifact) => isRunBundleMedia(artifact.path));
    // Authored tasks outside the managed roots keep their media after a retained capture,
    // so a file counts as retained when the earlier bundle holds the same bytes.
    const kept = media.length
      ? new Map(
          (await retainedRunArtifactManifest(run, run.artifactBundle))
            .filter((entry) => entry.availability === 'available')
            .map((entry) => [entry.path, entry.sha256]),
        )
      : new Map<string, string | undefined>();
    const unretained = media.filter(
      (artifact) => !artifact.sha256 || kept.get(artifact.path) !== artifact.sha256,
    );
    if (unretained.length === 0) return 0;
    throw new Error(
      `Final result artifacts were not retained: ${unretained.map((artifact) => artifact.path).join(', ')} remain in the gateway task after an earlier final retention`,
    );
  }
  const artifactsByPath = new Map(
    [...scanned, ...acquisition.media].map((artifact) => [artifact.path, artifact]),
  );
  if (workerFinished || options.forPublication) {
    let selection: Awaited<ReturnType<typeof resolvePublicationManifest>> = null;
    try {
      selection = await timeCompletePhase('capture.selection', () =>
        resolvePublicationManifest(
          path.dirname(taskFile),
          undefined,
          undefined,
          run.recordedEvidenceContractVersion ?? 0,
          publicationBaselineContext(
            run,
            [...artifactsByPath.values()],
            options.publicationComparison,
          ),
        ),
      );
    } catch (error) {
      if (!(error instanceof RecordedEvidenceReadError)) throw error;
      // A failed recipe still owns its raw report and diagnostics. The publication
      // gate revalidates this metadata and refuses it before any publication.
      console.warn(
        `[output] Retaining raw output without a publication selection: ${error.message}`,
      );
    }
    if (selection) {
      const snapshot = await writePublicationSelectionSnapshot(
        path.dirname(taskFile),
        selection.manifest,
      );
      artifactsByPath.set(snapshot.path, snapshot);
    }
  }
  const artifacts = [...artifactsByPath.values()];
  if (artifacts.some((artifact) => !artifact.sha256))
    throw new Error('Could not fingerprint all output files');
  const candidates = [
    ...(FLOW_WORKER_REPORT_ARTIFACTS[run.flowType] ?? ['report.md']).map((name) =>
      artifacts.find((artifact) => artifact.path === `artifacts/${name.replace(/\.md$/, '.html')}`),
    ),
    ...(FLOW_WORKER_REPORT_ARTIFACTS[run.flowType] ?? ['report.md']).map((name) =>
      artifacts.find((artifact) => artifact.path === `artifacts/${name}`),
    ),
    ...artifacts.filter(
      (artifact) =>
        artifact.purpose === 'report' &&
        artifact.path.endsWith('.md') &&
        artifact.path.split('/').length === 2,
    ),
  ];
  let report: ArtifactRef | undefined;
  for (const candidate of candidates) {
    if (candidate) {
      const text = await readFile(path.join(path.dirname(taskFile), candidate.path), 'utf8');
      if (text.trim()) {
        report = candidate;
        break;
      }
    }
  }
  const current = getRun(runId);
  if (!current) return copied;
  if (current.taskFile !== taskFile || current.engineState?.generation !== generation)
    throw new Error('Run attempt changed while retrieving output; refresh the current attempt');
  const output: RunOutput = {
    workerFinished: outputWorkerFinished(current, workerFinished),
    ...(current.output?.closedAt
      ? {
          closedAt: current.output.closedAt,
          closeError: current.output.closeError,
          cleanupPending: current.output.cleanupPending,
        }
      : {}),
    capturedAt: new Date().toISOString(),
    artifactManifest: artifacts,
    manifestDigest: outputManifestDigest(artifacts),
    ...(report ? { reportPath: report.path } : {}),
  };
  let committedRef: RunOutput['artifactBundle'];
  const retained = await timeCompletePhase('capture.retain', () =>
    retainCapturedRunArtifacts({
      run: { ...current, output },
      artifacts,
      acquireMedia: acquisition.acquireMedia,
      manifestDigest: output.manifestDigest,
      releaseStagingMedia: true,
      commit: async (ref, missingData) => {
        committedRef = ref;
        const latest = getRun(runId);
        if (
          !latest ||
          latest.taskFile !== taskFile ||
          latest.engineState?.generation !== generation
        )
          throw new Error(
            'Run attempt changed while retaining output; refresh the current attempt',
          );
        if (purpose === 'final-result') {
          await persistRunNow(
            updateRun(runId, { artifactBundle: ref }),
            'retained final result artifacts',
          );
          return;
        }
        const retainedOutput: RunOutput = {
          ...output,
          artifactBundle: ref,
          retentionMissingData: missingData,
        };
        const updated = updateRun(runId, {
          artifactBundle: ref,
          output: retainedOutput,
          decisions:
            latest.status === 'cancelled'
              ? latest.decisions
              : outputReviewDecisions(latest, retainedOutput),
        });
        await persistRunNow(updated, 'retained run output');
      },
    }),
  );
  if (purpose === 'final-result') {
    const missing = retained.missingData.filter((entry) => {
      const { reason } = parseRunBundleMissingData(entry);
      return reason !== 'excluded' && reason !== OPTIONAL_RECEIPT_UNAVAILABLE;
    });
    if (missing.length)
      throw new Error(`Final result artifacts were not retained: ${missing.join(', ')}`);
  }
  if (
    purpose === 'snapshot' &&
    output.workerFinished &&
    report &&
    /\.html$/i.test(report.path) &&
    committedRef?.bundleDigest
  ) {
    try {
      // Omit staging `html` so `linkRunHtmlReport` verifies the `.html` report directly inside the
      // committed retained bundle (never advertising an unretained 404). Indexing failures are
      // recoverable and must never abort run output capture or persistence.
      await getCopilotRuntime().linkRunHtmlReport({
        runId,
        reportPath: report.path,
        bundleDigest: committedRef.bundleDigest,
        ...(current.ticketOrPr
          ? { title: `${current.ticketOrPr} · ${path.basename(report.path)}` }
          : {}),
      });
    } catch (error) {
      console.warn(
        `[output] ${runId} skipped linking retained HTML report ${report.path}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  console.info(
    `[output] ${runId} acquisition scan: files=${retained.acquisitionScan.fileCount} settledDirs=${retained.acquisitionScan.settledDirs} durationMs=${retained.acquisitionScan.durationMs.toFixed(1)}`,
  );
  return copied;
}

export async function verifyRunOutputReview(
  runId: string,
  decisionId: string,
  allowReviewed = false,
  expectedOverrideSnapshot?: string,
): Promise<Run> {
  const run = getRun(runId);
  const decision = run?.decisions.find((candidate) => candidate.id === decisionId);
  if (
    !run?.taskFile ||
    !run.output ||
    decision?.payload?.kind !== 'output-review' ||
    (decision.resolvedAt &&
      !(allowReviewed && ['mark-reviewed', 'close-run'].includes(decision.resolvedAction ?? '')))
  )
    throw new Error('Output review is no longer pending');
  const taskFile = run.taskFile;
  const generation = run.engineState?.generation;
  const expected = decision.payload.manifestDigest;
  const overrideSnapshot = expectedOverrideSnapshot ?? runClaimOverrideSnapshotIdentity(decision);
  assertOutputOverrideSnapshot(run, decisionId, overrideSnapshot);
  const reportPath = decision.payload.reportPath;
  if (
    path.isAbsolute(reportPath) ||
    reportPath.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
  )
    throw new Error('Report path must stay inside retained output');
  if (
    run.output.captureError ||
    run.output.manifestDigest !== expected ||
    run.output.reportPath !== reportPath
  )
    throw new Error('Run output changed; refresh the report before reviewing');
  // The decision reads its immutable capture, never the mutable acquisition mirror.
  const ref = retainedRunBundleRef(run, decisionId);
  const artifacts = (await retainedRunArtifactManifest(run, ref)).filter((artifact) =>
    artifact.path.startsWith('artifacts/'),
  );
  // The bundle never retains sensitive-named files or folders (a `token` or `secret` in a
  // non-media name), so the retained bytes must match the rest of the reviewed capture.
  const excluded = await retainedRunExcludedPaths(run, ref);
  const retainable = excluded.size
    ? outputManifestDigest(
        run.output.artifactManifest.filter((artifact) => !excluded.has(artifact.path)),
      )
    : expected;
  if (
    (excluded.size && outputManifestDigest(run.output.artifactManifest) !== expected) ||
    outputManifestDigest(artifacts) !== retainable
  )
    throw new Error('Run output changed; refresh the report before reviewing');
  if (!artifacts.some((artifact) => artifact.path === reportPath))
    throw new Error('Reviewed report is not in the retained output');
  const report = await readRetainedRunText(run, reportPath, ref);
  if (!report.trim()) throw new Error('The report is empty');
  const current = getRun(runId);
  const pending = current?.decisions.find((candidate) => candidate.id === decisionId);
  if (
    !current ||
    !pending ||
    (pending.resolvedAt &&
      !(allowReviewed && ['mark-reviewed', 'close-run'].includes(pending.resolvedAction ?? ''))) ||
    current.output?.captureError ||
    current.output?.manifestDigest !== expected ||
    current.output?.reportPath !== reportPath ||
    pending.payload?.kind !== 'output-review' ||
    pending.payload.manifestDigest !== expected ||
    pending.payload.reportPath !== reportPath ||
    current.taskFile !== taskFile ||
    current.engineState?.generation !== generation
  )
    throw new Error('Output review changed while it was being checked');
  assertOutputOverrideSnapshot(current, decisionId, overrideSnapshot);
  return current;
}

export function assertOutputOverrideSnapshot(run: Run, decisionId: string, expected: string): void {
  const decision = run.decisions.find((entry) => entry.id === decisionId);
  if (!decision || runClaimOverrideSnapshotIdentity(decision) !== expected)
    throw new Error(
      'The claim override review changed. Refresh and confirm the current output snapshot.',
    );
}

export function outputOverrideSnapshot(runId: string, decisionId: string): string {
  const decision = getRun(runId)?.decisions.find((entry) => entry.id === decisionId);
  if (decision?.payload?.kind !== 'output-review') throw new Error('Output review is unavailable');
  return runClaimOverrideSnapshotIdentity(decision);
}

export async function acknowledgeRunOutput(
  runId: string,
  decisionId: string,
  expectedOverrideSnapshot?: string,
): Promise<Run> {
  const expected = expectedOverrideSnapshot ?? outputOverrideSnapshot(runId, decisionId);
  const current = await verifyRunOutputReview(runId, decisionId, false, expected);
  assertOutputOverrideSnapshot(current, decisionId, expected);
  const decisions = current.decisions.map((entry) =>
    entry.id === decisionId
      ? { ...entry, resolvedAt: new Date().toISOString(), resolvedAction: 'mark-reviewed' }
      : entry,
  );
  const updated = updateRun(runId, {
    decisions: outputReviewDecisions({ ...current, decisions }, current.output!),
  });
  await persistRunNow(updated, 'output review acknowledged');
  return updated;
}
