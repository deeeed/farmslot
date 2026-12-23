import path from 'node:path';

import {
  canActivateRunOnSlot,
  completesWithoutPublication,
  DEFAULT_TASK_DIR,
  Events,
  FLOW_STEPS,
  PipelineSteps,
  type RunActivateOnSlotParams,
  type RunActivateOnSlotResult,
  type RunAutoRecoveryStopParams,
  type RunAutoRecoveryStopResult,
  type RunCIWatchPokeParams,
  type RunCIWatchPokeResult,
  type RunRefreshMirrorParams,
  type RunRefreshMirrorResult,
  type RunRefreshPublishPackageParams,
  type RunRefreshPublishPackageResult,
  type RunRefreshReviewGateParams,
  type RunRefreshReviewGateResult,
} from '@farmslot/protocol';

import { pokeCIPoll } from '../../ci-monitor/service.js';
import { loadSlotVars, resolveProjectTaskDirName, type SlotVars } from '../../core/config.js';
import { claimSlotStatusIf, updateSlotStatusIf } from '../../core/index.js';
import { slotFileExists } from '../../core/slot-io.js';
import { loadFleetStatus } from '../../fleet/state.js';
import { FreedTrialOutputRefusedError } from '../../run-completion/freed-trial.js';
import { captureRunOutput, failRunOutputCapture } from '../../run-completion/output.js';
import { refreshResultDecisionAfterCapture } from '../../run-completion/result-decision.js';
import { pinnedActivationProfile, runPrepareIsPinned } from '../../run-engine/pinned-prepare.js';
import { loadProjectVarsOrNull } from '../../run-engine/project-vars.js';
import { refreshPublishPackageForCaller } from '../../run-engine/publish-package-refresh.js';
import { refreshReviewGate } from '../../run-engine/review-gate.js';
import { copyTaskFilesToSlot } from '../../run-engine/task-sync.js';
import { workerTaskDirectory } from '../../run-engine/worker-task-dir.js';
import { getRun, updateRun } from '../../runs/store.js';
import { assertRetainedTaskCheckout } from '../../tasks/retained-checkout.js';
import {
  capturePressureAdmissionDecisionsLightweight,
  PressureAdmissionRejectedError,
  resolveExecutePressureOutcome,
} from '../dispatch/index.js';
import {
  SLOT_CLAIM_REFUSED_CODE,
  slotClaimBlockedByHandoff,
  slotClaimBlockedByRelease,
} from '../dispatch/slot-scoring.js';

import { runReplayStep } from './replay-step.js';

type Emit = (event: string, payload: unknown) => void;

interface ActivationTaskAllocation {
  vars: SlotVars;
  workerTaskDir: string;
}

export function runAutoRecoveryStop(
  params: RunAutoRecoveryStopParams,
  emit: Emit,
): RunAutoRecoveryStopResult {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const updated = updateRun(params.runId, {
    autoRecoveryDisabled: true,
    recoveryProposal: { status: 'disabled', generation: run.engineState?.generation ?? 0 },
  });
  emit(Events.RUN_UPDATED, { run: updated });
  return { run: updated };
}

export function runCIWatchPoke(params: RunCIWatchPokeParams): RunCIWatchPokeResult {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const res = pokeCIPoll(params.runId);
  if (!res.ok) return { ok: false, reason: res.reason ?? 'poke failed' };
  return { ok: true, woken: res.woken === true };
}

export async function runRefreshReviewGate(
  params: RunRefreshReviewGateParams,
  _emit: Emit,
): Promise<RunRefreshReviewGateResult> {
  const run = await refreshReviewGate(params.runId);
  return { run };
}

export async function runRefreshPublishPackage(
  params: RunRefreshPublishPackageParams,
  _emit: Emit,
  context: { callerConnected: () => boolean },
): Promise<RunRefreshPublishPackageResult> {
  return refreshPublishPackageForCaller(params, { callerConnected: context.callerConnected });
}

export async function runRefreshMirror(
  params: RunRefreshMirrorParams,
  emit: Emit,
): Promise<RunRefreshMirrorResult> {
  const run = getRun(params.runId);
  if (!run) return { ok: false, reason: `Run not found: ${params.runId}` };
  if (!run.slotId) return { ok: false, reason: 'Run not attached to a slot' };
  const taskFile = run.taskFile;
  const generation = run.engineState?.generation;
  try {
    const copied = await captureRunOutput(run.id);
    await refreshResultDecisionAfterCapture(run.id);
    emit(Events.RUN_UPDATED, { run: getRun(run.id) });
    return { ok: true, copied };
  } catch (err) {
    // The retained output is a freed trial's evidence: the refusal changed nothing to retire.
    if (err instanceof FreedTrialOutputRefusedError) return { ok: false, reason: err.message };
    // A failed mirror can leave partial files. Retire any review of that snapshot
    // until a successful refresh establishes a fingerprinted output again.
    const current = getRun(run.id);
    if (
      current &&
      current.taskFile === taskFile &&
      current.engineState?.generation === generation
    ) {
      failRunOutputCapture(run.id, err);
      await refreshResultDecisionAfterCapture(run.id);
      emit(Events.RUN_UPDATED, { run: getRun(run.id) });
    }
    return { ok: false, reason: (err as Error).message };
  }
}

/**
 * Re-bind an existing run onto a slot and re-drive PREPARE→DISPATCH with the
 * cheapest warm prepare profile (ADR-024 Activate-on-Slot addendum). Lets the
 * operator switch between hot runs across slots without a fresh `run.create`.
 *
 * NOTE: this re-runs the worker (resets PREPARE-onward, relaunches the runner on
 * TASK.md) and therefore DESTROYS any gate state the run is parked at. It is no
 * longer surfaced as a UI button — re-driving a healthy gate-held run on its own
 * slot is a footgun (see ADR-024 addendum "UI surface removed"). It survives as
 * an operator escape hatch reachable via RPC/CLI (`run.activateOnSlot`) for the
 * rare real cases: re-running a terminal run, moving a run to a different slot,
 * or recovering a dead worker. For "load this run's branch into a slot to
 * inspect / replay the recipe" use the bind-only `slot.prepare` path instead —
 * it does NOT re-drive the pipeline.
 */
export async function runActivateOnSlot(
  params: RunActivateOnSlotParams,
  emit: Emit,
): Promise<RunActivateOnSlotResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  if (run.output?.closedAt)
    throw new Error(
      'Execution was closed after output review; start a fresh run for further validation',
    );
  if (run.readOnly) {
    throw new Error(
      `Run ${params.runId.slice(0, 8)} is a read-only imported reference and cannot be activated on a slot`,
    );
  }

  // Activate re-drives from PREPARE; flows without a PREPARE step (e.g. update-branch)
  // have no prepare step object to replay and cannot be re-bound this way.
  if (!FLOW_STEPS[run.flowType]?.includes(PipelineSteps.PREPARE)) {
    throw new Error(
      `Cannot activate run ${params.runId.slice(0, 8)}: flow '${run.flowType}' has no PREPARE step.`,
    );
  }

  // Only terminal/blocked runs are re-bindable — re-driving an active run would
  // kill its live worker mid-task.
  if (!canActivateRunOnSlot(run.status)) {
    throw new Error(
      `Run ${params.runId.slice(0, 8)} is currently ${run.status}; wait for it to finish or cancel it before activating it on a slot.`,
    );
  }

  const targetSlot = params.slotId?.trim() || run.slotId;
  if (!targetSlot) {
    throw new Error(
      `Cannot activate run ${params.runId.slice(0, 8)}: no target slot. Pass slotId, or activate a run that already has one.`,
    );
  }

  // Artifact-only/comparison work branches are kept local-only (start-ref-policy), so
  // they can only be re-activated on their origin slot until portable replay deltas
  // land (ADR-030 follow-up #8).
  if (completesWithoutPublication(run) && targetSlot !== run.slotId) {
    throw new Error(
      `Run ${params.runId.slice(0, 8)} is ${run.completionPolicy} (local-only branch); activating it on a different slot is not supported yet. Re-activate on its origin slot ${run.slotId ?? '(none)'}.`,
    );
  }

  const slot = (await loadFleetStatus()).slots.find((s) => s.slot === targetSlot);
  if (!slot) throw new Error(`Slot not found: ${targetSlot}`);
  if (slot.agent === 'working' && slot.currentRunId && slot.currentRunId !== run.id) {
    throw new Error(
      `Slot ${targetSlot} is actively running ${slot.currentRunId.slice(0, 8)}; release it or pick another slot before activating ${run.id.slice(0, 8)}.`,
    );
  }

  let taskAllocation: ActivationTaskAllocation | undefined;
  if (run.taskFile) {
    const vars = await loadSlotVars(targetSlot);
    const project = await loadProjectVarsOrNull(run.project, 'run activation', run.id);
    const workerTaskDir = workerTaskDirectory(
      run.taskFile,
      vars.remoteRepo,
      project ? resolveProjectTaskDirName(project.projectJson) : DEFAULT_TASK_DIR,
    );
    // A stale run.slotId cannot authorize moving a producer-pinned task.
    // Refuse before claiming the slot or staging any retained files.
    await assertRetainedTaskCheckout(run, vars, workerTaskDir);
    taskAllocation = { vars, workerTaskDir };
  }

  // Operator-authorized re-bind: claim the slot for this run so the replay re-claim
  // (replaySlotReclaimCheck owner===runId) passes. The prior run is left untouched —
  // its monitor owns its own lifecycle (ADR-024 §7 nudge precedent).
  // Activation re-drives PREPARE→DISPATCH, i.e. a fresh worker launch: the
  // same pre-claim pressure admission as every FIND_SLOT binding applies (the
  // launch-boundary gate inside DISPATCH recomputes again). A consumed or
  // stale override on the replayed run rejects here; the kill switch is the
  // deliberate bypass.
  {
    const decision = capturePressureAdmissionDecisionsLightweight(
      [slot.machine],
      run.pressureOverride
        ? {
            override: {
              machine: run.pressureOverride.machine,
              pressureGeneration: run.pressureOverride.pressureGeneration,
              reason: run.pressureOverride.reason,
            },
            principalId: run.pressureOverride.principalId,
          }
        : {},
    ).get(slot.machine);
    const outcome = resolveExecutePressureOutcome({
      machine: slot.machine,
      decision,
      storedOverride: run.pressureOverride,
      admissionRef: run.pressureAdmissionRef,
    });
    if (outcome.rejection) throw new PressureAdmissionRejectedError(outcome.rejection);
  }

  const priorRunId = slot.currentRunId ?? null;
  const priorSlotId = run.slotId;
  const priorRequestedSlotId = run.requestedSlotId;
  console.log(
    `[run] activate-on-slot slot=${targetSlot} reassigning current_run_id ${
      priorRunId ? priorRunId.slice(0, 8) : '-'
    } -> ${run.id.slice(0, 8)} (operator-approved)`,
  );
  const rebind = await claimSlotStatusIf(
    targetSlot,
    (slot) =>
      slotClaimBlockedByRelease(slot) === null && slotClaimBlockedByHandoff(slot, run.id) === null,
    { current_run_id: run.id },
  );
  if (!rebind.claimed) {
    throw Object.assign(
      new Error(`Slot ${targetSlot} is mid-release; activate-on-slot cannot claim it`),
      { code: SLOT_CLAIM_REFUSED_CODE },
    );
  }
  updateRun(params.runId, { slotId: targetSlot, requestedSlotId: targetSlot });

  // Re-drive PREPARE→DISPATCH for the existing run with the cheapest warm profile.
  // runReplayStep persists prepareProfile, re-claims the slot, resets PREPARE-onward,
  // and re-enters the engine; `attach` falls back to the project warm default (ADR-037).
  // It can throw synchronously (ticket validation, step-not-found, slot reclaim) — roll
  // back the operator re-bind so a failed activate never strands the slot assigned to a
  // run that never re-drove.
  try {
    if (taskAllocation) {
      const { vars, workerTaskDir } = taskAllocation;
      // Initialized tasks skip prepare's copy. Restore a missing allocation even
      // if already rebound, but preserve documents on an intact worker task.
      if (
        !(await slotFileExists(vars, path.join(workerTaskDir, 'TASK.md'))) ||
        !(await slotFileExists(vars, path.join(workerTaskDir, 'artifacts/harness-provenance.json')))
      )
        await copyTaskFilesToSlot(run.id, { slotId: targetSlot });
    }
    return await runReplayStep(
      {
        runId: params.runId,
        stepName: PipelineSteps.PREPARE,
        // A pinned run keeps a stored profile listed for the target slot's platform,
        // otherwise takes that platform's pinned default; attach installs nothing.
        prepareProfile:
          params.prepareProfile ??
          ((await runPrepareIsPinned(run))
            ? await pinnedActivationProfile(run, (await loadSlotVars(targetSlot)).platform)
            : 'attach'),
        skipPrepare: false,
        triggeredBy: 'operator',
      },
      emit,
      { preserveDispatchBaseline: true },
    );
  } catch (err) {
    // Roll back only OUR claim: a newer claim that took the slot after this
    // activate must not be clobbered by the restore.
    await updateSlotStatusIf(
      targetSlot,
      (slot) =>
        slot.current_run_id === run.id && (Number(slot.slot_epoch) || 0) === (rebind.epoch ?? -1),
      { current_run_id: priorRunId },
    );
    updateRun(params.runId, { slotId: priorSlotId, requestedSlotId: priorRequestedSlotId });
    throw err;
  }
}
