/**
 * Gateway composition-root adapter wiring upper-layer RPC methods into the
 * dependency-inverted ports declared by `run-engine/`, `machine-parking/`, and
 * `dispatch/`.
 */
import { registerDispatchPrRawReader } from '../dispatch/pr-raw-port.js';
import { registerCompleteMachineParkingMethodPorts } from '../machine-parking/method-ports.js';
import { registerCompleteRunEngineMethodPorts } from '../run-engine/method-ports.js';

export function wireGatewayDomainPorts(): void {
  registerDispatchPrRawReader(
    async (repo, prNum) => {
      const { getPRRawData } = await import('./pr/raw-cache.js');
      return getPRRawData(repo, prNum);
    },
    { onlyIfUnset: true },
  );

  registerCompleteMachineParkingMethodPorts(
    {
      runPauseTransitionLocked: async (params, emit, options) => {
        const { runPauseTransitionLocked } = await import('./run/lifecycle-control.js');
        return runPauseTransitionLocked(params, emit, options);
      },
      runResumeTransitionLocked: async (params, emit, options) => {
        const { runResumeTransitionLocked } = await import('./run/lifecycle-control.js');
        return runResumeTransitionLocked(params, emit, options);
      },
      prStatus: async (params) => {
        const { prStatus } = await import('./pr.js');
        return prStatus(params);
      },
    },
    { onlyIfUnset: true },
  );

  registerCompleteRunEngineMethodPorts(
    {
      dispatchExecute: async (params, emit, options) => {
        const { dispatchExecute } = await import('./dispatch.js');
        return dispatchExecute(params, emit, options);
      },
      nudgeDispatch: async (params, emit) => {
        const { nudgeDispatch } = await import('./dispatch.js');
        return nudgeDispatch(params, emit);
      },
      warmSessionHandoffDispatch: async (params, emit) => {
        const { warmSessionHandoffDispatch } = await import('./dispatch.js');
        return warmSessionHandoffDispatch(params, emit);
      },
      dispatchPreview: async (params, internalOptions) => {
        const { dispatchPreview } = await import('./dispatch.js');
        return dispatchPreview(params, internalOptions);
      },
      prepareSlotForFreshReuse: async (slotId, newRunId) => {
        const { prepareSlotForFreshReuse } = await import('./dispatch.js');
        return prepareSlotForFreshReuse(slotId, newRunId);
      },
      refreshBranches: async (slots, options) => {
        const { refreshBranches } = await import('./dispatch.js');
        return refreshBranches(slots, options);
      },
      collectBranchAffinityNudgeCandidates: async (slots, project, ticketOrPr, options) => {
        const { collectBranchAffinityNudgeCandidates } = await import('./dispatch.js');
        return collectBranchAffinityNudgeCandidates(slots, project, ticketOrPr, options);
      },
      verifyBranchAffinityNudgeStillEligible: async (slot, project, ticketOrPr, options) => {
        const { verifyBranchAffinityNudgeStillEligible } = await import('./dispatch.js');
        return verifyBranchAffinityNudgeStillEligible(slot, project, ticketOrPr, options);
      },
      teardownWorkerOnSlot: async (slotId, incomingRunId) => {
        const { teardownWorkerOnSlot } = await import('./dispatch/nudge.js');
        return teardownWorkerOnSlot(slotId, incomingRunId);
      },
      slotPrepare: async (params, emit, signal, opts) => {
        const { slotPrepare } = await import('./slot.js');
        return slotPrepare(params, emit, signal, opts);
      },
      clearStalePrepareProcess: async (vars, pidFile, label, cleanupPatterns) => {
        const { clearStalePrepareProcess } = await import('./slot.js');
        return clearStalePrepareProcess(vars, pidFile, label, cleanupPatterns);
      },
      reapSlotPrepareScope: async (vars, opts) => {
        const { reapSlotPrepareScope } = await import('./slot.js');
        return reapSlotPrepareScope(vars, opts);
      },
      killSlotAgents: async (slotId, runId) => {
        const { killSlotAgents } = await import('./slot/release.js');
        return killSlotAgents(slotId, runId);
      },
      runCreate: async (params, emit) => {
        const { runCreate } = await import('./run.js');
        return runCreate(params, emit);
      },
      runResolveDecision: async (params, emit) => {
        const { runResolveDecision } = await import('./run.js');
        return runResolveDecision(params, emit);
      },
      runReplayStep: async (params, emit) => {
        const { runReplayStep } = await import('./run/replay-step.js');
        return runReplayStep(params, emit);
      },
      continuePRCompletionStep: async (runId, stepName, emit, acknowledge) => {
        const { continuePRCompletionStep } = await import('./run/replay-step.js');
        return continuePRCompletionStep(runId, stepName, emit, acknowledge);
      },
      releaseCompletedRunSlot: async (run) => {
        const { releaseCompletedRunSlot } = await import('./run/lifecycle-control.js');
        return releaseCompletedRunSlot(run);
      },
      providerAccountsSnapshot: async (params) => {
        const { providerAccountsSnapshot } = await import('./provider-accounts.js');
        return providerAccountsSnapshot(params);
      },
    },
    { onlyIfUnset: true },
  );
}

wireGatewayDomainPorts();
