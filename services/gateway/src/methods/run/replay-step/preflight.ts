import {
  type FlowType,
  isInteractiveDevRun,
  PipelineSteps as PS,
  pipelineStepsForRun,
  PR_BOUND_FLOW_TYPES,
  primaryRoleForFlow,
  type Run,
  type RunReplayStepParams,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';
import { readSlotRow } from '../../../core/index.js';
import { PINNED_SKIP_PREPARE_REFUSAL } from '../../../projects/pinned-prepare-policy.js';
import { hasValidPrNumber } from '../../../run-engine/gate-policy.js';
import {
  replayResumesNativeWorker,
  runPrepareIsPinned,
  shouldReroutePinnedReplayToPrepare,
} from '../../../run-engine/pinned-prepare.js';
import { probeWorkerSignalForRun } from '../../../run-engine/run-monitor.js';
import { validateTicketRef } from '../../dispatch/ticket-ref.js';
import { runtimeCapabilityStatus } from '../../runtime-capabilities.js';
import {
  isInternalArtifactOnlyEvalTicket,
  isLocalDevRef,
  isStoredManualBacklogRun,
} from '../ticket-policy.js';

import {
  blockedMonitorOwnsSlot,
  blockedMonitorProofReady,
  freshBlockedWorkerAttempt,
} from './blocked-worker-resume.js';
import {
  assertNoPendingNativeRecoveryForRestart,
  isNativeFreshRestartForReplay,
  resolveNativeDispatchRestart,
} from './native-dispatch-restart.js';
import { validateReplayPreflightGuards } from './preflight-guards.js';
import { readAdoptableTaskSignal } from './signal-adoption.js';
import { shouldRerouteEvalReplayToPrepare } from './state-helpers.js';
import type { ReplayPlan, ResolvedReplayInput, RunReplayStepHooks } from './types.js';

export async function resolveAndValidateReplayPlan(
  params: RunReplayStepParams,
  existing: Run,
  input: ResolvedReplayInput,
  hooks: RunReplayStepHooks,
): Promise<ReplayPlan> {
  const flowSteps = pipelineStepsForRun(existing);
  const writeTaskIdx = flowSteps ? flowSteps.indexOf(PS.WRITE_TASK) : -1;
  const replayTargetIdx = flowSteps
    ? flowSteps.indexOf(params.stepName as (typeof flowSteps)[number])
    : -1;
  const replayWouldRegenerateTask =
    writeTaskIdx >= 0 && replayTargetIdx >= 0 && replayTargetIdx <= writeTaskIdx;

  // Pre-flight validation: if the stored ticketOrPr doesn't match the flow's expected
  // shape, retrying will hit the same error every time. Fail loudly at the entry so
  // the user understands the run is unrecoverable and needs to be recreated with a
  // correct reference (rather than seeing the same deep "write-task" error repeatedly).
  // Chained follow-ups (update-branch, pr-complete) keep the Jira key in ticketOrPr
  // while prNumber holds the linked PR — same split fetchPRData uses at runtime.
  // Only skip validation for post-write-task replays: write-task still derives PR vars
  // from ticketOrPr and would mis-hydrate tasks if we bypassed on earlier steps.
  const chainedPrReplay =
    PR_BOUND_FLOW_TYPES.has(existing.flowType as FlowType) &&
    hasValidPrNumber(existing) &&
    !replayWouldRegenerateTask;
  if (
    !isInternalArtifactOnlyEvalTicket(existing) &&
    !(isInteractiveDevRun(existing) && isLocalDevRef(existing.ticketOrPr)) &&
    !chainedPrReplay &&
    !isStoredManualBacklogRun(existing)
  ) {
    try {
      validateTicketRef(existing.ticketOrPr, existing.flowType);
    } catch (err) {
      throw new Error(
        `Cannot replay run: ${(err as Error).message}. ` +
          `The stored ticketOrPr is invalid for this flow — delete this run and create a new one with a correct reference.`,
      );
    }
  }

  let replayStepName = params.stepName;
  let targetIdx = replayTargetIdx;
  const findSlotIdx = flowSteps ? flowSteps.indexOf(PS.FIND_SLOT) : -1;
  const prepareIdx = flowSteps ? flowSteps.indexOf(PS.PREPARE) : -1;
  const dispatchIdx = flowSteps ? flowSteps.indexOf(PS.DISPATCH) : -1;
  const monitorIdx = flowSteps ? flowSteps.indexOf(PS.MONITOR) : -1;
  const reviewIdx = flowSteps ? flowSteps.indexOf(PS.REVIEW) : -1;
  const completeIdx = flowSteps ? flowSteps.indexOf(PS.COMPLETE) : -1;
  const humanGateIdx = flowSteps ? flowSteps.indexOf(PS.HUMAN_GATE) : -1;
  const probedTaskSignal =
    replayStepName === PS.DISPATCH ||
    (replayStepName === PS.MONITOR &&
      existing.steps.some((step) => step.name === PS.DISPATCH && step.status === 'failed'))
      ? await (hooks.probeTaskSignal ?? readAdoptableTaskSignal)(existing, {
          freshDispatch: Boolean(params.freshDispatch || input.hasWorkerRunnerOverride),
        })
      : null;
  const adoptedTaskSignal = probedTaskSignal && monitorIdx >= 0 ? probedTaskSignal : null;
  if (adoptedTaskSignal) {
    // Route this replay at monitor, but do NOT record dispatch as delivered yet:
    // the ownership checks and slot reclaim below can still refuse the replay,
    // and a persisted "prompt acknowledged" step would outlive that rejection.
    replayStepName = PS.MONITOR;
    targetIdx = monitorIdx;
    console.log(
      `[run] replay from dispatch — adopted fresh task signal and resumed ${params.runId.slice(0, 8)} at monitor`,
    );
  }
  const previousMonitorSignal = existing.steps.find((step) => step.name === PS.MONITOR)?.outputs
    ?.workerSignal;
  const needsBlockedAttempt =
    !existing.reviewWorkspaceTarget &&
    params.stepName === PS.MONITOR &&
    replayStepName === PS.MONITOR &&
    existing.status === 'blocked' &&
    previousMonitorSignal &&
    typeof previousMonitorSignal === 'object' &&
    'status' in previousMonitorSignal &&
    previousMonitorSignal.status === 'blocked';
  const evalCanRestartFromPrepare = shouldRerouteEvalReplayToPrepare({
    evalExperiment: Boolean(existing.engineState?.evalExperiment),
    adoptedLiveWorker: Boolean(adoptedTaskSignal || hooks.continuesRetainedWorker),
    targetIdx,
    prepareIdx,
    monitorIdx,
  });
  if (needsBlockedAttempt) {
    const slotId = existing.slotId;
    const nextAction =
      findSlotIdx >= 0 ? 'Restart from find-slot' : `Start a new ${existing.flowType} run`;
    const slot = slotId ? await readSlotRow(slotId) : null;
    let blocker: string | null = null;
    if (!slotId) blocker = `This run has no slot. ${nextAction} instead.`;
    else if (!blockedMonitorOwnsSlot(slot, existing.id))
      blocker = `This run no longer owns its slot. ${nextAction} instead.`;
    else {
      const status = await runtimeCapabilityStatus({ slotId });
      if (!blockedMonitorProofReady(existing, status)) {
        blocker =
          status.catalog?.length && !status.proofPlans[existing.id]
            ? `No proof plan is recorded. ${nextAction} instead.`
            : `Proof resources are not healthy after the block. ${nextAction} instead.`;
      }
    }
    if (blocker) {
      if (
        !evalCanRestartFromPrepare ||
        (!blockedMonitorOwnsSlot(slot, existing.id) && findSlotIdx < 0)
      ) {
        throw new Error(blocker);
      }
      if (!blockedMonitorOwnsSlot(slot, existing.id) && findSlotIdx >= 0) {
        replayStepName = PS.FIND_SLOT;
        targetIdx = findSlotIdx;
      } else {
        replayStepName = PS.PREPARE;
        targetIdx = prepareIdx;
      }
    }
  }
  const probeBlockedMonitor = Boolean(needsBlockedAttempt && replayStepName === PS.MONITOR);
  const monitorContext = probeBlockedMonitor
    ? selectAgentContext(existing, { role: primaryRoleForFlow(existing.flowType) })
    : null;
  const probe = probeBlockedMonitor
    ? await probeWorkerSignalForRun(existing.id, existing.slotId, monitorContext)
    : null;
  const blockedAttempt = probe
    ? freshBlockedWorkerAttempt(existing, probe, monitorContext, hooks)
    : null;
  if (
    replayStepName !== PS.FIND_SLOT &&
    shouldRerouteEvalReplayToPrepare({
      evalExperiment: Boolean(existing.engineState?.evalExperiment),
      adoptedLiveWorker: Boolean(
        adoptedTaskSignal || blockedAttempt || hooks.continuesRetainedWorker,
      ),
      targetIdx,
      prepareIdx,
      monitorIdx,
    })
  ) {
    replayStepName = PS.PREPARE;
    targetIdx = prepareIdx;
    console.log(
      `[run] replay from ${params.stepName} — starting at prepare so eval harness is reinstalled`,
    );
  }
  const nativeRestart = await resolveNativeDispatchRestart({
    existing,
    dispatchIdx,
    targetIdx,
    adoptedTaskSignal,
    skipHostProbe: params.freshDispatch === true || input.hasWorkerRunnerOverride,
  });
  // A pinned run restarts from prepare when the replay would re-dispatch, so the
  // slot gets its build again; an eval experiment already took the branch above.
  const pinnedRun = !existing.engineState?.evalExperiment && (await runPrepareIsPinned(existing));
  if (
    replayStepName !== PS.FIND_SLOT &&
    shouldReroutePinnedReplayToPrepare({
      pinned: pinnedRun,
      liveNativeWorker:
        pinnedRun &&
        replayResumesNativeWorker(existing, {
          freshDispatch: params.freshDispatch || nativeRestart.restart,
          workerRunnerOverride: input.hasWorkerRunnerOverride,
        }),
      targetIdx,
      prepareIdx,
      dispatchIdx,
    })
  ) {
    replayStepName = PS.PREPARE;
    targetIdx = prepareIdx;
    console.log(
      `[run] replay from ${params.stepName} — starting at prepare so the pinned build is installed again`,
    );
  }
  if (params.skipPrepare && pinnedRun && targetIdx >= 0 && targetIdx <= dispatchIdx)
    throw new Error(PINNED_SKIP_PREPARE_REFUSAL);
  if (replayStepName === PS.MONITOR && probeBlockedMonitor && !blockedAttempt) {
    if (
      probe?.signal?.attemptId &&
      previousMonitorSignal &&
      typeof previousMonitorSignal === 'object' &&
      'attemptId' in previousMonitorSignal &&
      probe.signal.attemptId === previousMonitorSignal.attemptId
    ) {
      throw new Error(
        'This worker attempt is still blocked. Start a new attempt with ./mark start before resuming monitoring.',
      );
    }
    throw new Error(
      probe?.message || 'A newer worker signal is required before replaying this blocked monitor',
    );
  }

  const nativeFreshRestart = isNativeFreshRestartForReplay(
    existing,
    params,
    nativeRestart.restart,
    input.hasWorkerRunnerOverride,
    { targetIdx, dispatchIdx, prepareIdx },
  );
  if (nativeFreshRestart) assertNoPendingNativeRecoveryForRestart(existing);
  const step = existing.steps.find((s) => s.name === replayStepName);
  if (!step) throw new Error(`Step not found: ${params.stepName}`);

  const guardResult = await validateReplayPreflightGuards({
    runId: params.runId,
    existing,
    flowSteps,
    replayStepName,
    targetIdx,
    findSlotIdx,
    prepareIdx,
    adoptedTaskSignal,
  });

  return {
    ...input,
    flowSteps,
    writeTaskIdx,
    findSlotIdx,
    prepareIdx,
    dispatchIdx,
    monitorIdx,
    reviewIdx,
    completeIdx,
    humanGateIdx,
    replayStepName,
    targetIdx,
    step,
    adoptedTaskSignal,
    blockedAttempt,
    probeBlockedMonitor,
    nativeFreshRestart,
    nativeDispatchStoppedBinding: nativeRestart.confirmedStoppedBinding,
    ...guardResult,
  };
}
