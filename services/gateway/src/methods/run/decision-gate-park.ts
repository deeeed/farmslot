// ADR-054 / ADR-075 gate-park restore and deferred-restore queue handoff for decision resolution.
import {
  Events,
  MachineParkEligibilityCodes,
  needsGateParkRestore,
  type QueueVerifiedAttestationReceipt,
  type Run,
  type RunResolveDecisionParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import type { MachineParkGateRestoreResult } from '../../machine-parking/service.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { currentSessionOriginator } from '../../security/work-originator.js';

import type { RunEmit } from './create-types.js';
import type {
  GateParkRestoreAttemptResult,
  RunResolveDecisionDependencies,
} from './decision-types.js';

/**
 * What the operator can actually DO about a refused gate-park restore.
 * Each refusal has a different answer: waiting for the slot is wrong when no
 * other slot exists on the machine or when the runner cannot carry its session
 * across workspaces.
 */
function gateParkRestoreUserAction(code: string, slotId: string): string {
  if (code === MachineParkEligibilityCodes.restoreSlotTaken) {
    return `Wait for ${slotId} to free up and answer the gate again, or cancel the run.`;
  }
  if (code === MachineParkEligibilityCodes.restoreNoRehomeTarget) {
    return `Free a slot on this machine — ${slotId} or any other in the same project — and answer the gate again, or cancel the run.`;
  }
  if (code === MachineParkEligibilityCodes.restoreRehomeSessionNotPortable) {
    return `This run's runner can only resume its session in ${slotId}, so wait for that slot to free up and answer the gate again, or cancel the run.`;
  }
  return 'Resolve the reported problem and answer the gate again, or cancel the run.';
}

// Lazily imported: machine parking reaches back into the run lifecycle, and a
// static edge from here would close that loop at module load.
async function defaultRestoreGatePark(runId: string): Promise<MachineParkGateRestoreResult> {
  const { machineParkRestoreForGateResolution } = await import('../../machine-parking/service.js');
  return machineParkRestoreForGateResolution(runId);
}

async function enqueueDeferredDecisionRestore(
  params: RunResolveDecisionParams,
  run: Run,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  verifiedAttestationReceipt?: QueueVerifiedAttestationReceipt,
): Promise<Extract<GateParkRestoreAttemptResult, { kind: 'queued' }>> {
  const runId = params.runId;
  const enqueue =
    dependencies.enqueueDeferredRestore ??
    (async (req: import('../../backlog/dispatch-queue.js').EnqueueRestoreParams) => {
      const { enqueueRestore } = await import('../../backlog/dispatch-queue.js');
      return enqueueRestore(req, currentSessionOriginator());
    });
  const queued = await enqueue({
    runId,
    project: run.project,
    machineId: run.park?.machine,
    slotId: run.park?.slotId ?? run.slotId ?? undefined,
    trigger: 'decision-resolved',
    pendingDecisionResolution: {
      decisionId: params.decisionId,
      actionId: params.actionId,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
      ...(params.evidenceAttestationReason !== undefined
        ? { evidenceAttestationReason: params.evidenceAttestationReason }
        : {}),
      ...(params.findingsDigest !== undefined ? { findingsDigest: params.findingsDigest } : {}),
      ...(params.selectionData ? { selectionData: structuredClone(params.selectionData) } : {}),
      ...(params.triageAssessmentId !== undefined
        ? { triageAssessmentId: params.triageAssessmentId }
        : {}),
      ...(params.resourcePosture !== undefined ? { resourcePosture: params.resourcePosture } : {}),
      ...(verifiedAttestationReceipt
        ? { verifiedAttestationReceipt: structuredClone(verifiedAttestationReceipt) }
        : {}),
    },
    autoDispatch: false,
  });
  const current = getRun(runId) ?? run;
  const updated = current.park
    ? updateRun(runId, {
        park: {
          ...current.park,
          restorePending: true,
          restoreQueueItemId: queued.id,
          restoreTrigger: 'decision-resolved',
          updatedAt: new Date().toISOString(),
        },
      })
    : current;
  await persistRunNow(updated, 'deferred-restore-queued');
  emit(Events.RUN_UPDATED, { run: updated });
  return { kind: 'queued', run: updated, queueItemId: queued.id };
}

/**
 * Bring a run whose park freed its slot back before its gate is answered.
 *
 * ADR-054: the operator answering the gate IS the restore trigger. A refusal
 * is not a failed run and not a lost answer: the record stays parked and the
 * decision stays pending so the operator can answer again once a slot frees.
 */
export async function restoreGateParkForResolution(
  params: RunResolveDecisionParams,
  run: Run,
  emit: RunEmit,
  dependencies: RunResolveDecisionDependencies,
  verifiedAttestationReceipt?: QueueVerifiedAttestationReceipt,
): Promise<GateParkRestoreAttemptResult> {
  const runId = params.runId;
  // Keyed on what the RESTORE still owes, not on whether the run currently
  // occupies its slot. A restore whose reload started the worker and then
  // failed to get an acknowledgement leaves an occupied slot and a running
  // process, and reading occupancy there skips the restore and consumes the
  // gate with no proof the worker ever came back.
  if (!needsGateParkRestore(run)) return { kind: 'none' };
  const restore = await (dependencies.restoreGatePark ?? defaultRestoreGatePark)(runId);
  if (!restore.ok) {
    const slotBusy =
      restore.code === MachineParkEligibilityCodes.restoreSlotTaken ||
      (restore.code === MachineParkEligibilityCodes.restoreNoRehomeTarget &&
        /sustained pressure/i.test(restore.reason));
    if (slotBusy) {
      return enqueueDeferredDecisionRestore(
        params,
        run,
        emit,
        dependencies,
        verifiedAttestationReceipt,
      );
    }
    throw new GatewayMethodError(
      restore.code,
      `Run ${runId} could not be restored into slot ${restore.slotId}: ${restore.reason}`,
      { userAction: gateParkRestoreUserAction(restore.code, restore.slotId) },
    );
  }
  if (restore.gateReplayed) {
    // The park's gate loop had exited, so the restore had to re-present the
    // gate as a NEW decision. Consuming the old one would resolve a decision
    // nothing is waiting on and leave the fresh gate unanswered.
    throw new GatewayMethodError(
      MachineParkEligibilityCodes.restoreGateReplayed,
      `Run ${runId} was restored, but its gate loop had exited so the gate was re-presented as a new decision`,
      { userAction: 'Answer the gate decision the restored run is now waiting on.' },
    );
  }
  return {
    kind: 'restored',
    gateParkRestore: {
      runId,
      slotId: restore.slotId,
      restoredGeneration: restore.restoredGeneration,
      reloadedSessionId: restore.reloadedSessionId,
    },
  };
}
