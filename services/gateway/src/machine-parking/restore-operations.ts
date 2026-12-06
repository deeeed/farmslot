import { randomUUID } from 'node:crypto';

import {
  MachineParkEligibilityCodes,
  type MachineParkRecord,
  type MachinePauseRestoreParams,
  type MachinePauseRestorePreviewRun,
  type MachinePauseRestoreResult,
  parkOriginalSlotId,
  type QueueRestoreTrigger,
} from '@farmslot/protocol';

import { withMachineRunTransition } from '../run-lifecycle/transition-coordinator.js';

import { settleUnexpectedFailure } from './durability.js';
import { MachinePausePreviewStaleError } from './preview-errors.js';
import {
  cachePreview,
  idempotentRecords,
  optionalPressure,
  patchRecord,
  recordRestoreRefusal,
  recordsForOperation,
  requirePreview,
  requireRun,
} from './record-store.js';
import { restoreOne } from './restore-execute.js';
import {
  buildRestorePreview,
  persistRestoreIntents,
  settleZeroEffectRestore,
} from './restore-preview.js';
import { slotAcceptsRestore } from './restore-slot-checks.js';
import {
  assertExactTargets,
  assertMachine,
  assertReviewedRecords,
  assertSelector,
  expectedRestoreRunnerState,
  isSlotBusyRestoreRefusal,
  lastError,
  operationOutcome,
  owesFreedSlotStages,
  stableJson,
} from './state-helpers.js';
import type { MachineParkGateRestoreResult, ParkingContext } from './types.js';

/** Persist deferred-restore queue metadata on a parked run's park record. */
export async function markRestorePending(
  ctx: ParkingContext,
  runId: string,
  queueItemId: string,
  trigger: QueueRestoreTrigger,
): Promise<MachineParkRecord> {
  return patchRecord(ctx, runId, (record) => ({
    ...record,
    restorePending: true,
    restoreQueueItemId: queueItemId,
    restoreTrigger: trigger,
  }));
}

/** Clear deferred-restore queue metadata once restored or aborted. */
export async function clearRestorePending(ctx: ParkingContext, runId: string): Promise<void> {
  const current = ctx.deps.getRun(runId)?.park;
  if (!current || (!current.restorePending && !current.restoreQueueItemId)) return;
  await patchRecord(ctx, runId, (record) => ({
    ...record,
    restorePending: undefined,
    restoreQueueItemId: undefined,
    restoreTrigger: undefined,
  }));
}

export async function executeBatchRestore(
  ctx: ParkingContext,
  params: MachinePauseRestoreParams,
): Promise<MachinePauseRestoreResult> {
  const machine = assertMachine(params.machine);
  assertSelector(params.selector);
  if (params.execute !== true) {
    const preview = await buildRestorePreview(ctx, machine, params.selector);
    cachePreview(preview.previewId, { kind: 'restore', restore: preview });
    return {
      ok: true,
      outcome: 'preview',
      execute: false,
      previewId: preview.previewId,
      machine,
      selector: params.selector,
      runs: preview.runs,
      records: [],
      ...(await optionalPressure(ctx, machine)),
    };
  }
  const operationId = params.operationId?.trim() || ctx.deps.operationId();
  return withMachineRunTransition(machine, async () => {
    const idempotent = idempotentRecords(ctx, operationId, machine);
    if (idempotent.length > 0) {
      assertReviewedRecords(idempotent, params.reviewedTargets, params.previewId);
      const outcome = operationOutcome(idempotent, 'restored');
      return {
        ok: outcome === 'complete',
        outcome,
        execute: true,
        previewId: params.previewId,
        operationId,
        machine,
        selector: params.selector,
        runs: await restoreOutcomeRuns(ctx, idempotent),
        records: idempotent,
        ...(await optionalPressure(ctx, machine)),
      };
    }
    const cached = requirePreview(params.previewId, 'restore').restore!;
    if (cached.machine !== machine || stableJson(cached.selector) !== stableJson(params.selector)) {
      throw new Error('restore preview does not match requested machine and selector');
    }
    const fresh = await buildRestorePreview(ctx, machine, params.selector);
    if (fresh.previewId !== params.previewId) {
      throw new MachinePausePreviewStaleError(
        'machine restore preview is stale; preview the batch again',
      );
    }
    const selected = fresh.runs.filter((item) => item.selected);
    if (selected.length === 0) throw new Error('machine restore selection resolved to no runs');
    assertExactTargets(
      selected.map((run) => ({ runId: run.runId, generation: run.generation })),
      params.reviewedTargets,
    );
    const deferrable = selected.filter(
      (item) =>
        !item.eligibility.eligible &&
        owesFreedSlotStages(item.record) &&
        isSlotBusyRestoreRefusal(item.eligibility.code, item.eligibility.reason),
    );
    const hardRejected = selected.filter(
      (item) => !item.eligibility.eligible && !deferrable.includes(item),
    );
    if (hardRejected.length > 0) {
      throw new Error(
        `restore batch rejected before mutation: ${hardRejected.map((run) => `${run.runId}: ${run.eligibility.reason}`).join('; ')}`,
      );
    }
    const immediate = selected.filter((item) => item.eligibility.eligible);
    const queuedRestoreItems: Array<{ runId: string; queueItemId: string }> = [];
    for (const item of deferrable) {
      const run = requireRun(ctx, item.runId);
      if (!ctx.deps.enqueueRestore) {
        throw new Error(
          `restore batch rejected before mutation: ${item.runId}: ${item.eligibility.reason}`,
        );
      }
      const queued = await ctx.deps.enqueueRestore({
        runId: run.id,
        project: run.project,
        machineId: machine,
        slotId: item.record.slotId,
        trigger: 'manual',
      });
      await markRestorePending(ctx, run.id, queued.id, 'manual');
      queuedRestoreItems.push({ runId: run.id, queueItemId: queued.id });
    }
    let records: MachineParkRecord[] = [];
    let outcome: 'complete' | 'partial' | 'failed' = 'complete';
    if (immediate.length > 0) {
      const intent = await persistRestoreIntents(ctx, immediate, operationId, params.previewId);
      if (intent.durable) {
        for (const item of immediate) {
          try {
            if (item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR') {
              await settleZeroEffectRestore(ctx, item, operationId, params.previewId);
            } else {
              await restoreOne(ctx, item.runId, expectedRestoreRunnerState(item.record));
            }
          } catch (error) {
            await settleUnexpectedFailure(
              ctx,
              item.runId,
              'partial',
              'machine-restore.unexpected',
              error,
              // Only restore can legitimately advance the run generation, via a
              // gate replay, so only restore may adopt it.
              { syncGeneration: true },
            );
          }
        }
      }
      records = intent.durable ? recordsForOperation(ctx, operationId, machine) : intent.records;
      outcome = operationOutcome(records, 'restored');
    }
    for (const queued of queuedRestoreItems) {
      const current = ctx.deps.getRun(queued.runId)?.park;
      if (current) records.push(structuredClone(current));
    }
    ctx.pressureCache.delete(machine);
    const allQueued = immediate.length === 0 && queuedRestoreItems.length > 0;
    return {
      ok: allQueued ? true : outcome === 'complete',
      outcome: allQueued ? 'complete' : outcome,
      execute: true,
      previewId: params.previewId,
      operationId,
      machine,
      selector: params.selector,
      runs: await restoreOutcomeRuns(ctx, records),
      records,
      ...(queuedRestoreItems.length > 0
        ? {
            restored: false,
            restoreQueued: true,
            queueItemId: queuedRestoreItems[0]!.queueItemId,
            queuedRestoreItems,
          }
        : {}),
      ...(await optionalPressure(ctx, machine)),
    };
  });
}

/**
 * Restore a freed gate park because its operator is answering the gate.
 *
 * ADR-054: resolving a gate on a parked run cannot just consume the decision
 * — the worker is stopped and the slot may belong to someone else. So the
 * resolution restores FIRST and only consumes the decision if that succeeded.
 * A refusal changes nothing the operator has to undo: the record stays
 * parked, the decision stays pending, and the reason is durable on the record
 * so a client that reconnects can still explain it.
 *
 * Deliberately not the public `machine.pause.restore` shape. There is no
 * preview to review and no batch to reconcile: the operator already made
 * their decision, and asking them to review a restore they did not ask for
 * would be a second gate in front of the first.
 */
export async function executeGateRestore(
  ctx: ParkingContext,
  runId: string,
): Promise<MachineParkGateRestoreResult> {
  const initial = requireRun(ctx, runId);
  const record = initial.park;
  if (!record || record.mode !== 'release' || record.slotDisposition !== 'freed') {
    throw new Error(`Run ${runId} has no gate park to restore`);
  }
  const machine = record.machine;
  return withMachineRunTransition(machine, async () => {
    // Re-read INSIDE the machine transition. A concurrent restore serializes
    // ahead of this one and may have finished the very restoration this call
    // was queued to perform; throwing "no park record" there would report a
    // failure for work that succeeded, and the operator's gate answer would
    // be lost to a race they cannot see.
    const settledFirst = ctx.deps.getRun(runId)?.park;
    if (settledFirst && settledFirst.phase === 'restored') {
      return completedGateRestore(runId, settledFirst);
    }
    const preview = await buildRestorePreview(ctx, machine, {
      kind: 'include',
      runIds: [runId],
    });
    const item = preview.runs.find((entry) => entry.runId === runId);
    if (!item) {
      return refusedGateRestore(ctx, runId, record.slotId, 'NOT_PARKED', 'no park record');
    }
    if (!item.eligibility.eligible) {
      return refusedGateRestore(
        ctx,
        runId,
        record.slotId,
        item.eligibility.code,
        item.eligibility.reason,
      );
    }
    const operationId = `gate-restore-${randomUUID()}`;
    const intent = await persistRestoreIntents(ctx, [item], operationId, preview.previewId);
    if (!intent.durable) {
      return refusedGateRestore(
        ctx,
        runId,
        // The slot AFTER the transition, not the snapshot taken before it. A
        // re-home moves the record mid-call, and reporting the pre-move slot
        // would name the one a successor holds — which is where the operator
        // would then go looking.
        ctx.deps.getRun(runId)?.park?.slotId ?? record.slotId,
        'RESTORE_PARTIAL',
        lastError(intent.records[0] ?? record),
      );
    }
    try {
      if (item.eligibility.code === 'ELIGIBLE_ZERO_EFFECT_REPAIR') {
        await settleZeroEffectRestore(ctx, item, operationId, preview.previewId);
      } else {
        await restoreOne(ctx, runId, expectedRestoreRunnerState(item.record));
      }
    } catch (error) {
      await settleUnexpectedFailure(ctx, runId, 'partial', 'machine-restore.unexpected', error, {
        syncGeneration: true,
      });
    }
    ctx.pressureCache.delete(machine);
    const settled = requireRun(ctx, runId).park!;
    if (settled.phase !== 'restored') {
      return refusedGateRestore(ctx, runId, settled.slotId, 'RESTORE_PARTIAL', lastError(settled));
    }
    return completedGateRestore(runId, settled);
  });
}

/**
 * The result for a restoration that finished, whether this call performed it
 * or a concurrent one did.
 *
 * The proof is REQUIRED, not defaulted from the handle. A restore whose
 * reload started the worker and then failed to get an acknowledgement leaves
 * a running process and no proof, and falling back to the handle's session id
 * there would report a reload that was never acknowledged — which is exactly
 * the evidence gate consumption is supposed to depend on.
 *
 * BOTH acknowledgement kinds satisfy consumption, and the rule is worth
 * stating. The question consumption asks is "is this run's worker back on its
 * persisted session", not "did we personally relaunch it". `adopted` answers
 * that through the structured live-binding check on a pane the current slot
 * binding says is this run's — which is the same evidence the reload path
 * verifies AFTER relaunching. What neither may be is inferred from occupancy.
 */
function completedGateRestore(
  runId: string,
  settled: MachineParkRecord,
): MachineParkGateRestoreResult {
  const proof = settled.recoveryProof;
  const acknowledged =
    proof?.acknowledgement.kind === 'structured' || proof?.acknowledgement.kind === 'adopted';
  if (!proof || proof.live !== true || !acknowledged) {
    return {
      ok: false,
      runId,
      slotId: settled.slotId,
      code: MachineParkEligibilityCodes.restoreRunnerReloadFailed,
      reason: 'the restore recorded no acknowledged runner session reload',
      record: settled,
    };
  }
  const restoredGeneration = settled.restoredGeneration ?? settled.generation;
  return {
    ok: true,
    runId,
    slotId: settled.slotId,
    restoredGeneration,
    reloadedSessionId: proof.sessionId,
    // Only a replay advances the generation; a hold restore leaves it where
    // the park found it. That is the difference between "the gate you are
    // answering is still the live one" and "the gate was re-presented".
    gateReplayed: restoredGeneration > settled.generation,
    record: settled,
  };
}

/**
 * The preview-shaped entries describing what a restore attempt actually did.
 *
 * `available` comes from the SAME question the preview asks — can that slot
 * take this run back right now — rather than from the record's obligation
 * marker. Reading the marker reported a partial that is sitting in its own
 * slot as unavailable, so the same record answered two different ways
 * depending on which call the client happened to make.
 */
async function restoreOutcomeRuns(
  ctx: ParkingContext,
  records: MachineParkRecord[],
): Promise<MachinePauseRestorePreviewRun[]> {
  return Promise.all(
    records.map(async (record) => ({
      runId: record.runId,
      generation: record.generation,
      selected: true,
      eligibility:
        record.phase === 'restored'
          ? {
              eligible: true as const,
              code: 'RESTORE_COMPLETE',
              reason: 'The reviewed parked run was restored.',
            }
          : record.restorePending
            ? {
                eligible: true as const,
                code: 'RESTORE_QUEUED',
                reason:
                  'Restore was queued and will run automatically as soon as a compatible slot frees up.',
              }
            : {
                eligible: false as const,
                code: 'RESTORE_PARTIAL',
                reason: lastError(record),
              },
      restoreTarget: {
        slotId: record.slotId,
        originalSlotId: parkOriginalSlotId(record),
        disposition: record.slotDisposition ?? 'retained',
        available: (await slotAcceptsRestore(ctx, record.slotId, record.runId)).ok,
      },
      record,
    })),
  );
}

async function refusedGateRestore(
  ctx: ParkingContext,
  runId: string,
  slotId: string,
  code: string,
  reason: string,
): Promise<MachineParkGateRestoreResult> {
  const record = await recordRestoreRefusal(ctx, runId, code, reason);
  return { ok: false, runId, slotId, code, reason, record };
}
