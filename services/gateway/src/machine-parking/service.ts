import type {
  MachineParkRecord,
  MachineParkWorkspace,
  MachinePauseExecuteParams,
  MachinePauseExecuteResult,
  MachinePausePreviewParams,
  MachinePausePreviewResult,
  MachinePauseRecoveryHandle,
  MachinePauseRestoreParams,
  MachinePauseRestoreResult,
  MachinePauseStatusResult,
  QueueRestoreTrigger,
} from '@farmslot/protocol';

import { execOnSlot } from '../core/exec.js';
import { withMachineRunTransition } from '../run-lifecycle/transition-coordinator.js';

import { createDefaultDependencies, loadSlotScoring } from './default-deps.js';
import { settleUnexpectedFailure } from './durability.js';
import { parkOne, persistPauseIntents } from './pause-execute.js';
import { buildPausePreview } from './pause-preview.js';
import { MachinePausePreviewStaleError } from './preview-errors.js';
import { finalizeRunCancel, prepareRunCancel, reconcileMachineParks } from './reconciliation.js';
import {
  cachePreview,
  idempotentRecords,
  optionalPressure,
  recordsForOperation,
  requirePreview,
} from './record-store.js';
import {
  clearRestorePending,
  executeBatchRestore,
  executeGateRestore,
  markRestorePending,
} from './restore-operations.js';
import {
  assertExecutablePreview,
  assertKnownMachine,
  assertMachine,
  assertPauseMode,
  assertReviewedRecords,
  assertSelector,
  operationOutcome,
} from './state-helpers.js';
import type {
  MachineParkGateRestoreResult,
  MachineParkingCancelEffect,
  MachineParkingDependencies,
  ParkingContext,
  PressureCacheEntry,
} from './types.js';

export { defaultReloadRunner } from './default-runner-deps.js';
export {
  buildMachineParkingContinuationPrompt,
  isSlotBusyRestoreRefusal,
} from './state-helpers.js';
export type {
  MachineParkGateRestoreResult,
  MachineParkingCancelEffect,
  MachineParkingDependencies,
  ParkWorkspaceInspection,
  RunnerReloadInspection,
} from './types.js';

const defaultDependencies: MachineParkingDependencies = createDefaultDependencies(execOnSlot);

export class MachineParkingService {
  private readonly recoveryHandles = new Map<string, MachinePauseRecoveryHandle>();
  /**
   * The branch identity each freeing preview reviewed, keyed like the recovery
   * handles. Execute re-proves it against the live tree before detaching, so a
   * stale entry can only cause a refusal, never a wrong checkout.
   */
  private readonly parkWorkspaces = new Map<string, MachineParkWorkspace>();
  private readonly pressureCache = new Map<string, PressureCacheEntry>();
  private readonly ctx: ParkingContext;

  constructor(private readonly deps: MachineParkingDependencies = defaultDependencies) {
    this.ctx = {
      deps: this.deps,
      recoveryHandles: this.recoveryHandles,
      parkWorkspaces: this.parkWorkspaces,
      pressureCache: this.pressureCache,
      loadSlotScoring,
    };
  }

  async preview(params: MachinePausePreviewParams): Promise<MachinePausePreviewResult> {
    const machine = assertMachine(params.machine);
    assertPauseMode(params.mode);
    assertSelector(params.selector);
    const result = await buildPausePreview(this.ctx, { ...params, machine });
    cachePreview(result.previewId, { kind: 'pause', pause: result });
    return result;
  }

  async execute(params: MachinePauseExecuteParams): Promise<MachinePauseExecuteResult> {
    const machine = assertMachine(params.machine);
    assertPauseMode(params.mode);
    const operationId = params.operationId?.trim() || this.deps.operationId();
    return withMachineRunTransition(machine, async () => {
      const idempotent = idempotentRecords(this.ctx, operationId, machine);
      if (idempotent.length > 0) {
        if (idempotent.some((record) => record.mode !== params.mode)) {
          throw new Error('operationId was already used for a different pause mode');
        }
        assertReviewedRecords(idempotent, params.reviewedTargets, params.previewId);
        const outcome = operationOutcome(idempotent, 'parked');
        return {
          ok: outcome === 'complete',
          outcome,
          operationId,
          machine,
          mode: params.mode,
          records: idempotent,
          ...(await optionalPressure(this.ctx, machine)),
        };
      }
      const cached = requirePreview(params.previewId, 'pause').pause!;
      if (cached.machine !== machine || cached.mode !== params.mode) {
        throw new Error('preview does not match requested machine and pause mode');
      }
      const fresh = await buildPausePreview(this.ctx, {
        machine,
        mode: params.mode,
        selector: cached.selector,
      });
      if (fresh.previewId !== params.previewId) {
        throw new MachinePausePreviewStaleError(
          'machine pause preview is stale; preview the batch again',
        );
      }
      assertExecutablePreview(fresh.runs, params.reviewedTargets);
      const intent = await persistPauseIntents(this.ctx, fresh, operationId);
      if (intent.durable) {
        for (const record of intent.records) {
          try {
            await parkOne(this.ctx, record.runId);
          } catch (error) {
            await settleUnexpectedFailure(
              this.ctx,
              record.runId,
              'partial',
              'machine-pause.unexpected',
              error,
            );
          }
        }
      }
      this.pressureCache.delete(machine);
      const completed = intent.durable
        ? recordsForOperation(this.ctx, operationId, machine)
        : intent.records;
      const outcome = operationOutcome(completed, 'parked');
      return {
        ok: outcome === 'complete',
        outcome,
        operationId,
        machine,
        mode: params.mode,
        records: completed,
        ...(await optionalPressure(this.ctx, machine)),
      };
    });
  }

  async status(machineInput: string): Promise<MachinePauseStatusResult> {
    const machine = assertMachine(machineInput);
    const records = this.deps
      .allRuns()
      .flatMap((run) => (run.park?.machine === machine ? [structuredClone(run.park)] : []))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (records.length === 0) assertKnownMachine(machine, await this.deps.loadFleet());
    return {
      machine,
      records,
      ...(await optionalPressure(this.ctx, machine)),
    };
  }

  async restore(params: MachinePauseRestoreParams): Promise<MachinePauseRestoreResult> {
    return executeBatchRestore(this.ctx, params);
  }

  /**
   * Restore any freed-slot parked run (gate-held, needs-decision, blocked, or paused).
   * Used by the dispatch queue's deferred `restore` priority lane (ADR-075).
   */
  async restoreRun(runId: string): Promise<MachineParkGateRestoreResult> {
    return this.restoreForGateResolution(runId);
  }

  /** Persist deferred-restore queue metadata on a parked run's park record. */
  async markRestorePending(
    runId: string,
    queueItemId: string,
    trigger: QueueRestoreTrigger,
  ): Promise<MachineParkRecord> {
    return markRestorePending(this.ctx, runId, queueItemId, trigger);
  }

  /** Clear deferred-restore queue metadata once restored or aborted. */
  async clearRestorePending(runId: string): Promise<void> {
    return clearRestorePending(this.ctx, runId);
  }

  async restoreForGateResolution(runId: string): Promise<MachineParkGateRestoreResult> {
    return executeGateRestore(this.ctx, runId);
  }

  async reconcile(): Promise<{ reconciled: number; partial: number }> {
    return reconcileMachineParks(this.ctx);
  }

  async prepareRunCancel(runId: string): Promise<boolean> {
    return prepareRunCancel(this.ctx, runId);
  }

  async finalizeRunCancel(
    runId: string,
    effects: readonly MachineParkingCancelEffect[],
  ): Promise<void> {
    return finalizeRunCancel(this.ctx, runId, effects);
  }
}

export const machineParkingService = new MachineParkingService();

export const machinePausePreview = (params: MachinePausePreviewParams) =>
  machineParkingService.preview(params);
export const machinePauseExecute = (params: MachinePauseExecuteParams) =>
  machineParkingService.execute(params);
export const machinePauseStatus = (machine: string) => machineParkingService.status(machine);
export const machineParkRestoreForGateResolution = (runId: string) =>
  machineParkingService.restoreForGateResolution(runId);
export const machineParkRestoreRun = (runId: string) => machineParkingService.restoreRun(runId);
export const machineParkMarkRestorePending = (
  runId: string,
  queueItemId: string,
  trigger: QueueRestoreTrigger,
) => machineParkingService.markRestorePending(runId, queueItemId, trigger);
export const machineParkClearRestorePending = (runId: string) =>
  machineParkingService.clearRestorePending(runId);
export const machinePauseRestore = (params: MachinePauseRestoreParams) =>
  machineParkingService.restore(params);
