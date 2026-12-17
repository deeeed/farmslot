import {
  isTerminalRunStatus,
  MachineParkEligibilityCodes,
  type MachineParkResourceManifest,
  type MachineParkSlotDisposition,
  type MachinePauseEligibilityDetails,
  type MachinePauseMode,
  type MachinePausePreviewParams,
  type MachinePausePreviewResult,
  type MachinePausePreviewRun,
  type MachinePauseRecoveryHandle,
  PipelineSteps,
  type Run,
} from '@farmslot/protocol';

import { isGateHeldPublicationRun } from '../run-engine/gate-held-lifecycle.js';
import { RunnerLivenessProbeTimeoutError } from '../runners/session-process.js';

import { inspectCapabilityAndBuildManifest } from './pause-preview-manifest.js';
import { optionalPressure } from './record-store.js';
import {
  assertKnownMachine,
  currentRunStep,
  digestPreview,
  messageOf,
  recoveryHandleKey,
  selectedBySelector,
  selectPauseRuns,
  settledPhase,
} from './state-helpers.js';
import type {
  Fleet,
  ParkingContext,
  ParkWorkspaceInspection,
  RunnerReloadInspection,
} from './types.js';

export async function buildPausePreview(
  ctx: ParkingContext,
  params: MachinePausePreviewParams,
): Promise<MachinePausePreviewResult> {
  const fleet = await ctx.deps.loadFleet();
  assertKnownMachine(params.machine, fleet);
  const selected = selectPauseRuns(ctx.deps.allRuns(), fleet, params.machine, params.selector);
  const runs = await Promise.all(
    selected.map((run) =>
      previewPauseRun(
        ctx,
        run,
        params.machine,
        params.mode,
        fleet,
        selectedBySelector(run.id, params.selector),
      ),
    ),
  );
  const createdAt = ctx.deps.now();
  const previewId = digestPreview('pause', {
    machine: params.machine,
    mode: params.mode,
    selector: params.selector,
    runs: runs.filter((run) => run.selected),
  });
  return {
    previewId,
    machine: params.machine,
    mode: params.mode,
    selector: structuredClone(params.selector),
    createdAt,
    runs,
    eligibleCount: runs.filter((run) => run.selected && run.eligibility.eligible).length,
    rejectedCount: runs.filter((run) => run.selected && !run.eligibility.eligible).length,
    ...(await optionalPressure(ctx, params.machine)),
  };
}

/**
 * Why the run's status or step cannot be parked in `mode`, or undefined. A `held` run (a gate
 * hold or a release-mode operator wait) parks as it stands. A review step waiting on its worker's fix
 * resumes by re-entering that step; release would stop the fix worker, and nothing re-prompts
 * it on restore, so it parks in orchestration mode only.
 */
function pauseStatusRejection(
  run: Run,
  currentStep: ReturnType<typeof currentRunStep>,
  mode: MachinePauseMode,
  held: boolean,
): { code: string; reason: string } | undefined {
  const reviewFixWait = run.status === 'fixing' && currentStep?.name === PipelineSteps.REVIEW;
  if (reviewFixWait && mode === 'release')
    return {
      code: 'STATUS_NOT_ELIGIBLE',
      reason: "a review-fix wait can only be parked in 'orchestration' mode",
    };
  if (held || reviewFixWait) return undefined;
  if (run.status !== 'monitoring' && run.status !== 'ci-watching')
    return {
      code: 'STATUS_NOT_ELIGIBLE',
      reason: `status '${run.status}' is not monitoring or ci-watching`,
    };
  if (!currentStep || (currentStep.name !== 'monitor' && currentStep.name !== 'ci-watch'))
    return { code: 'STEP_NOT_IDEMPOTENT', reason: 'run has no active monitor or ci-watch step' };
  return undefined;
}

async function previewPauseRun(
  ctx: ParkingContext,
  run: Run,
  machine: string,
  mode: MachinePauseMode,
  fleet: Fleet,
  selected: boolean,
): Promise<MachinePausePreviewRun> {
  const generation = run.engineState?.generation ?? 0;
  const currentStep = currentRunStep(run);
  const emptyManifest = (): MachineParkResourceManifest => ({
    capturedAt: ctx.deps.now(),
    resources: [],
    capabilityLeases: [],
  });
  const gateHeld = isGateHeldPublicationRun(run) && currentStep?.name === PipelineSteps.HUMAN_GATE;
  const slotDisposition: MachineParkSlotDisposition = mode === 'release' ? 'freed' : 'retained';
  const base = {
    runId: run.id,
    generation,
    selected,
    slotId: run.slotId,
    status: run.status,
    currentStep,
    slotDisposition,
  };
  const reject = (
    code: string,
    reason: string,
    resourceManifest = emptyManifest(),
    runnerId = run.metrics.runner?.trim() || 'unknown',
    details?: MachinePauseEligibilityDetails,
  ): MachinePausePreviewRun => ({
    ...base,
    eligibility: { eligible: false, code, reason, ...(details ? { details } : {}) },
    recoveryPolicy:
      mode === 'orchestration'
        ? { kind: 'orchestration-only', supported: true }
        : { kind: 'runner-session-reload', supported: false, runnerId, reason },
    resourceManifest,
  });
  if (run.park && !settledPhase(run.park.phase)) {
    return reject('ALREADY_PARKED', `run already has park phase '${run.park.phase}'`);
  }
  if (isTerminalRunStatus(run.status) || run.archivedAt) {
    return reject(
      'STATUS_NOT_ELIGIBLE',
      run.archivedAt
        ? 'archived run is not eligible for parking'
        : `terminal status '${run.status}' is not eligible for parking`,
    );
  }
  if (!run.slotId) return reject('SLOT_REQUIRED', 'run has no assigned slot');
  const slot = fleet.slots.find((candidate) => candidate.slot === run.slotId);
  if (!slot || slot.machine !== machine) {
    return reject('MACHINE_MISMATCH', `run slot is not owned by machine '${machine}'`);
  }
  const operatorWaitHold =
    mode === 'release' && (run.status === 'needs-decision' || run.status === 'blocked');
  const statusRejection = pauseStatusRejection(
    run,
    currentStep,
    mode,
    gateHeld || operatorWaitHold,
  );
  if (statusRejection) return reject(statusRejection.code, statusRejection.reason);
  if (mode === 'orchestration') {
    if (gateHeld) {
      // An orchestration pause would move the run off its gate without
      // freeing anything, stranding the operator decision it is waiting on.
      return reject(
        MachineParkEligibilityCodes.gateParkRequiresRelease,
        "a gate-held run can only be parked in 'release' mode",
      );
    }
    return {
      ...base,
      eligibility: {
        eligible: true,
        code: 'ELIGIBLE_ORCHESTRATION_PAUSE',
        reason: 'The run is in an idempotent monitoring phase; worker and resources stay live.',
      },
      recoveryPolicy: { kind: 'orchestration-only', supported: true },
      resourceManifest: emptyManifest(),
    };
  }
  if (mode === 'release') {
    // Fail closed before anything else touches the slot: stopping a released
    // worker is only safe when the runner itself declares a graceful stop and
    // a persisted session reload to bring it back.
    let reload: RunnerReloadInspection;
    try {
      reload = await ctx.deps.inspectRunnerReload(run);
    } catch (error) {
      return reject(
        MachineParkEligibilityCodes.runnerReloadUnsupported,
        `runner reload capability could not be inspected: ${messageOf(error)}`,
      );
    }
    if (!reload.supported) {
      return reject(
        MachineParkEligibilityCodes.runnerReloadUnsupported,
        reload.reason ?? `runner '${reload.runnerId}' cannot reload a persisted session`,
        emptyManifest(),
        reload.runnerId,
      );
    }
    // Freeing the slot hands this working tree to the next occupant, whose
    // prepare resets the checked-out branch to its base ref. Refuse unless
    // the branch can be taken out of the tree first with nothing lost.
    let workspace: ParkWorkspaceInspection;
    try {
      workspace = await ctx.deps.inspectParkWorkspace(run);
    } catch (error) {
      return reject(
        MachineParkEligibilityCodes.workspaceNotPreservable,
        `slot workspace could not be inspected: ${messageOf(error)}`,
      );
    }
    if (workspace.wipRefusalReason) {
      return reject(
        MachineParkEligibilityCodes.workspaceNotPreservable,
        workspace.wipRefusalReason,
      );
    }
    if (workspace.dirtyPaths.length > 0 && !workspace.branch) {
      return reject(
        MachineParkEligibilityCodes.workspaceNotPreservable,
        `slot workspace is detached with uncommitted changes that freeing the slot would discard: ${workspace.dirtyPaths
          .slice(0, 10)
          .join(', ')}`,
      );
    }
    if (!workspace.headSha) {
      return reject(
        MachineParkEligibilityCodes.workspaceNotPreservable,
        'slot workspace reports no HEAD commit to preserve',
      );
    }
    if (workspace.branch) {
      ctx.parkWorkspaces.set(recoveryHandleKey(run.id, generation), {
        branch: workspace.branch,
        headSha: workspace.headSha,
      });
      while (ctx.parkWorkspaces.size > 512) {
        ctx.parkWorkspaces.delete(ctx.parkWorkspaces.keys().next().value!);
      }
    } else {
      ctx.parkWorkspaces.delete(recoveryHandleKey(run.id, generation));
    }
  }
  if (slot.currentRunId !== run.id) {
    return reject(
      'SLOT_OWNERSHIP_CHANGED',
      `slot '${run.slotId}' is owned by '${slot.currentRunId ?? 'no run'}'`,
    );
  }

  let handle: MachinePauseRecoveryHandle;
  try {
    handle = await ctx.deps.resolveRecoveryHandle(run);
    ctx.recoveryHandles.set(recoveryHandleKey(run.id, generation), structuredClone(handle));
    while (ctx.recoveryHandles.size > 512) {
      ctx.recoveryHandles.delete(ctx.recoveryHandles.keys().next().value!);
    }
  } catch (error) {
    // A liveness probe that ran out of budget decided nothing about this
    // runner's recovery capability. Reporting it as `RUNNER_RECOVERY_UNSUPPORTED`
    // made a transient stall indistinguishable from a runner that genuinely
    // cannot be reloaded, and left every consumer matching the message text to
    // tell them apart.
    if (error instanceof RunnerLivenessProbeTimeoutError) {
      return reject(
        MachineParkEligibilityCodes.runnerLivenessProbeTimeout,
        error.message,
        emptyManifest(),
        undefined,
        { probeBudgetMs: error.probeBudgetMs },
      );
    }
    return reject(
      'RUNNER_RECOVERY_UNSUPPORTED',
      error instanceof Error ? error.message : String(error),
    );
  }

  const manifestResult = await inspectCapabilityAndBuildManifest(ctx, {
    run,
    machine,
    slotId: run.slotId,
    slotDisposition,
    handle,
    emptyManifest,
    reject,
  });
  if (!manifestResult.ok) return manifestResult.preview;

  const eligibilityCode =
    gateHeld || operatorWaitHold
      ? MachineParkEligibilityCodes.eligibleGateRelease
      : 'ELIGIBLE_RELEASE_PAUSE';
  return {
    ...base,
    eligibility: {
      eligible: true,
      code: eligibilityCode,
      reason: gateHeld
        ? 'The gate-held run has an exact reload handle; parking frees its slot and keeps the gate answerable.'
        : operatorWaitHold
          ? `The '${run.status}' run has an exact reload handle; parking preserves its workspace and frees its slot while waiting on the operator.`
          : 'The run has an exact reload handle and a restorable observed-running manifest.',
    },
    recoveryPolicy: {
      kind: 'runner-session-reload',
      supported: true,
      runnerId: handle.runnerId,
    },
    resourceManifest: manifestResult.manifest,
  };
}
