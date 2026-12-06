import {
  PipelineSteps as PS,
  RecordedEvidenceReadError,
  type Run,
  type RunReplayStepParams,
} from '@farmslot/protocol';

import { isFollowUpFlow } from '../../../family-observability/context.js';
import { captureRunOutput } from '../../../run-completion/output.js';
import { markPreparedPackageStale } from '../../../run-completion/prepared-package-stale.js';
import { setRunFlags } from '../../../run-engine/orchestrator.js';
import { requiresPublicationApproval } from '../../../run-engine/publication-policy.js';
import { getRun, updateRun, updateRunStep } from '../../../runs/store.js';

import { hasActiveReviewFix, retainReplayLifetimeUsage } from './state-helpers.js';
import { assertReplayOwnsRun, type ReplayPlan, type RunReplayStepHooks } from './types.js';

/**
 * A worker can continue refining evidence after the original gate was built.
 * Replaying only the human gate must therefore refresh the worker-owned mirror
 * first; otherwise the new decision faithfully republishes stale report text.
 * Similarly, replaying COMPLETE after a failed capture retries the capture first.
 */
export async function refreshGateOrCompleteArtifacts(input: {
  runId: string;
  existing: Run;
  plan: ReplayPlan;
  effectiveSlotId: string | null;
  replayTaskFile: string | null;
  ownedGeneration: number;
  hooks: RunReplayStepHooks;
  assertNativeReplayCurrent: () => void;
}): Promise<void> {
  const {
    runId,
    existing,
    plan,
    effectiveSlotId,
    replayTaskFile,
    ownedGeneration,
    hooks,
    assertNativeReplayCurrent,
  } = input;

  const runBeforeGateReplay = getRun(runId) ?? existing;
  // A failed capture leaves no retained output and a recorded captureError that
  // every completion prerequisite reads. Replaying COMPLETE without recapturing
  // re-reads that same failure and refuses again, however long ago the operator
  // fixed its cause (run 062f6a94: the bundle volume was remounted, and only a
  // separate run.refreshMirror let the next replay pass).
  const recaptureForComplete =
    plan.replayStepName === PS.COMPLETE && Boolean(runBeforeGateReplay.output?.captureError);
  if (
    (plan.replayStepName === PS.HUMAN_GATE || recaptureForComplete) &&
    effectiveSlotId &&
    replayTaskFile &&
    !hasActiveReviewFix(runBeforeGateReplay)
  ) {
    assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
    assertNativeReplayCurrent();
    updateRunStep(runId, recaptureForComplete ? PS.COMPLETE : PS.HUMAN_GATE, {
      detail: recaptureForComplete
        ? 'Retrying the failed artifact capture before re-reading the result'
        : 'Preparing operator decision: collecting worker artifacts',
    });
    // `assertReplayOwnsRun` only compares generations for a `done` run, and
    // `assertNativeReplayCurrent` skips tmux, so neither fences the failed tmux
    // run this fix is for. This does, and it is loaded before the capture so the
    // check and the write that follows it have no await between them: a slow
    // capture must not record its rejection on a newer replay's generation.
    const assertOwnedGeneration = () => {
      const live = getRun(runId);
      if ((live?.engineState?.generation ?? 0) !== ownedGeneration)
        throw new Error(
          `Run ${runId} is owned by a newer replay (generation ${live?.engineState?.generation ?? 0} is not ${ownedGeneration})`,
        );
    };
    const recordCaptureFailure = recaptureForComplete
      ? (await import('../../../run-completion/output.js')).failRunOutputCapture
      : undefined;
    try {
      const copied = await (hooks.captureOutput ?? captureRunOutput)(runId, true, false, {
        forPublication: requiresPublicationApproval(runBeforeGateReplay),
      });
      // Same fence on the success path: the gate that follows must be the one
      // this replay owns, not a newer replay's.
      if (recaptureForComplete) {
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        assertOwnedGeneration();
      }
      console.log(
        `[run] replay from ${plan.replayStepName} — refreshed ${copied} worker artifact(s) before rebuilding the gate`,
      );
    } catch (error) {
      // A recapture that fails again is the completion gate's to report, not the
      // replay's to die on: record the fresh failure so the refusal names the
      // current cause instead of the one the operator already fixed.
      if (recaptureForComplete) {
        // A capture rejects an attempt whose generation moved on, and a second
        // replay may own the run by now. Recording this rejection on that newer
        // generation would describe a capture it never asked for.
        assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
        assertNativeReplayCurrent();
        assertOwnedGeneration();
        recordCaptureFailure!(runId, error);
        console.warn(
          `[run] replay from ${plan.replayStepName} — artifact capture failed again; the gate presents it: ${error instanceof Error ? error.message : String(error)}`,
        );
      } else {
        // Refused publication evidence is the gate's to show: its own package refresh refuses
        // it the same way and presents the reason with an engine waiting. Failing the replay
        // here left ba397e2c's gate with no engine.
        if (!(error instanceof RecordedEvidenceReadError)) throw error;
        // The package prepared before it no longer describes the worker's evidence.
        await markPreparedPackageStale(runId);
        console.warn(
          `[run] replay from ${plan.replayStepName} — publication evidence refused; the gate presents it: ${error.message}`,
        );
      }
    }
  } else if (plan.replayStepName === PS.HUMAN_GATE && hasActiveReviewFix(runBeforeGateReplay)) {
    console.log(
      `[run] replay from ${plan.replayStepName} — active review fix will be resumed before the package mirror`,
    );
  }
}

/**
 * Drop stale branch-affinity nudge hints on replay while preserving/restoring
 * `skipPrepare` for CI-watch chained follow-ups on a warm slot.
 */
export function syncReplaySlotFlags(input: {
  runId: string;
  params: RunReplayStepParams;
  existing: Run;
  plan: ReplayPlan;
  effectiveSlotId: string | null;
  ownedGeneration: number;
  assertNativeReplayCurrent: () => void;
}): void {
  const {
    runId,
    params,
    existing,
    plan,
    effectiveSlotId,
    ownedGeneration,
    assertNativeReplayCurrent,
  } = input;
  const isChainedFollowUp = Boolean(existing.parentRunId) && isFollowUpFlow(existing.flowType);
  const willRerunPrepare =
    plan.targetIdx >= 0 && plan.prepareIdx >= 0 && plan.targetIdx <= plan.prepareIdx;
  const keepHotSlotSkipPrepare =
    params.skipPrepare !== false &&
    !params.prepareProfile &&
    isChainedFollowUp &&
    Boolean(effectiveSlotId);
  assertReplayOwnsRun(runId, ownedGeneration, plan.startedFromDone);
  assertNativeReplayCurrent();
  if (existing.engineState?.flags?.nudgeReuse || existing.engineState?.flags?.skipPrepare) {
    const newFlags = { ...existing.engineState.flags };
    delete newFlags.nudgeReuse;
    if (!keepHotSlotSkipPrepare) {
      delete newFlags.skipPrepare;
    }
    const current = getRun(runId) ?? existing;
    const currentEngineState = current.engineState ?? existing.engineState;
    const retainedUsage = retainReplayLifetimeUsage(current);
    updateRun(runId, {
      ...(retainedUsage !== current.sessionUsage ? { sessionUsage: retainedUsage } : {}),
      engineState: { ...currentEngineState, flags: newFlags },
    });
    console.log(
      keepHotSlotSkipPrepare
        ? `[run] replay from ${plan.replayStepName} — cleared nudgeReuse; preserved skipPrepare (CI-watch chained follow-up)`
        : `[run] replay from ${plan.replayStepName} — cleared nudgeReuse/skipPrepare flags (fresh dispatch)`,
    );
  } else if (keepHotSlotSkipPrepare && willRerunPrepare) {
    // Prior replay may have already cleared skipPrepare — restore hot-slot semantics.
    setRunFlags(runId, { skipPrepare: true });
    console.log(
      `[run] replay from ${plan.replayStepName} — restored skipPrepare (CI-watch chained follow-up)`,
    );
  }
}
