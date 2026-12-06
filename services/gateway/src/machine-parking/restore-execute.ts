import { randomUUID } from 'node:crypto';

import {
  type MachineParkRecord,
  machineParkRestoreComplete,
  type MachineParkRestoreEffect,
  type MachinePauseRecoveryHandle,
  type SlotResource,
} from '@farmslot/protocol';

import {
  captureSlotResourceLifecycle,
  runWithResourceLifecycleContext,
} from '../core/resource-lifecycle-log.js';
import type { RunResumeAcknowledgement } from '../methods/run/lifecycle-control.js';

import { buildColdContinuationPrompt } from './cold-continuation.js';
import { observeResiduals } from './durability.js';
import {
  appendError,
  beginRestoreStage,
  completeRestoreStage,
  patchRecord,
  recordRestoreEffect,
  requireRun,
  withQueuedEmit,
} from './record-store.js';
import { restoreSlotResources } from './restore-resources.js';
import { parkHostOwnership } from './restore-slot-checks.js';
import { reclaimFreedSlot, settleCompletedRestore } from './restore-slot-stage.js';
import { resolveRestoreSlotTarget } from './restore-target.js';
import { rollBackDetachedWorkspace } from './slot-free.js';
import { buildMachineParkingContinuationPrompt, owesFreedSlotStages } from './state-helpers.js';
import type { ParkingContext } from './types.js';

export async function restoreOne(
  ctx: ParkingContext,
  runId: string,
  expectedRunnerState: 'stopped' | 'stopped-or-live',
): Promise<void> {
  const initial = requireRun(ctx, runId);
  // Re-read after the rebind, which may re-home the record onto a different
  // slot. Everything below resolves its target through this snapshot.
  let record = initial.park!;
  const state = { failed: false };
  let resumeAcknowledgement: RunResumeAcknowledgement | null = null;
  // The handle the reload will use. A freed park's recorded pane is routinely
  // gone, so this is re-bound below; every later runner call reads THIS rather
  // than the record's snapshot, or it would address a pane that no longer
  // exists.
  let handle = record.recoveryHandle!;
  const freedSlot = owesFreedSlotStages(record);
  // The attempt these stages belong to. The record's own operation id, so a
  // retry that re-drives the same record keeps one continuous stage history
  // rather than starting a parallel one.
  const restoreOperationId = record.operationId;
  if (record.mode === 'release') {
    if (freedSlot) {
      // FIRST, before any resource or runner work. Everything that follows
      // acts on the slot, and acting on a slot this run does not own would
      // reach into whatever dispatch handed it to. A refusal here throws with
      // the slot untouched.
      const resolved = await resolveRestoreSlotTarget(
        ctx,
        initial,
        record,
        await ctx.deps.loadFleet(),
      );
      if (!resolved.ok) throw new Error(resolved.reason);
      await reclaimFreedSlot(ctx, runId, record, restoreOperationId, resolved.target);
      // The rebind may have moved this record's slot and its recovery handle.
      // Every line below reads `record` for the slot it acts on — the resource
      // observations, the capability acquires, the host re-bind — so a stale
      // snapshot here would boot the ORIGINAL slot's resources and reload the
      // worker into a pane a successor owns.
      record = requireRun(ctx, runId).park!;
      handle = record.recoveryHandle!;
    } else {
      await ctx.deps.inspectRecoveryHandle(initial, record.recoveryHandle!, expectedRunnerState);
    }
    // The idle cap owns only its durable stop intents. Re-prepare those before
    // verifying the park's retained-resource contract; unexplained deaths still refuse.
    await ctx.deps.prepareIdleDevServers?.(record.slotId, runId);
    // Ordered FIRST, before anything acquires. A provider's acquire action is
    // frequently its resource's own boot action — the shipped gateway/UI
    // provider is exactly that — so acquiring first would revive a retained
    // resource that died while the run was parked and let the restore report
    // success over it. Park never stopped these, so restore must find them
    // already up or refuse; it may not boot its way to a green result.
    // One observation taken before anything acquires, feeding the retained
    // check below. What each acquisition and boot actually did is reported by
    // the code that performs it, not inferred from observations around it.
    if (freedSlot) await beginRestoreStage(ctx, runId, restoreOperationId, 'reacquire');
    await patchRecord(ctx, runId, (current) => ({ ...current, restoreEffects: [] }));
    let preAcquire: Map<string, SlotResource['status']> | null = null;
    try {
      preAcquire = new Map(
        (await ctx.deps.observeResources(record.slotId)).map((resource) => [
          resource.id,
          resource.status,
        ]),
      );
    } catch (error) {
      await appendError(ctx, runId, 'resources-restoring', 'resource.retained-verify', error);
    }
    // Every boot, shutdown, and relaunch on this slot from here on is
    // reported by the code that runs it, including the ones a capability
    // acquire reaches. A retained resource must never be booted at all, so a
    // boot against one is recorded as an effect that should not have
    // happened, whatever state it was in beforehand.
    const retainedIds = new Set(
      record.resourceManifest.resources
        .filter((resource) => resource.releaseEffect === 'retain' && !resource.warmAffinityRetained)
        .map((resource) => resource.resourceId),
    );
    const performed: MachineParkRestoreEffect[] = [];
    /** Resources the restore acted on, so a verification is not added on top. */
    const actedOn = new Set<string>();
    // Only hooks this restore itself initiates carry this id, so an operator
    // control or a cleanup shutdown landing on the same slot mid-restore is
    // not recorded as something the restore did.
    const lifecycleContextId = `machine-park-restore:${runId}:${randomUUID()}`;
    const stopCapture = captureSlotResourceLifecycle(
      { contextId: lifecycleContextId, slotId: record.slotId },
      (event) => {
        actedOn.add(event.resourceId);
        const action = event.action === 'shutdown' ? ('stopped' as const) : ('booted' as const);
        const forbidden = action === 'booted' && retainedIds.has(event.resourceId);
        performed.push({
          resourceId: event.resourceId,
          action,
          at: ctx.deps.now(),
          ok: forbidden ? false : event.ok,
          ...(forbidden
            ? {
                reason: `a retained resource must never be booted by a restore; '${event.action}' ran anyway`,
              }
            : event.detail
              ? { reason: event.detail }
              : {}),
        });
      },
    );
    const drainPerformed = async (): Promise<void> => {
      while (performed.length > 0) {
        const effect = performed.shift()!;
        if (!effect.ok) state.failed = true;
        await recordRestoreEffect(ctx, runId, effect);
      }
    };
    try {
      await runWithResourceLifecycleContext(lifecycleContextId, async () => {
        await restoreSlotResources(ctx, {
          runId,
          record,
          freedSlot,
          restoreOperationId,
          preAcquire,
          actedOn,
          drainPerformed,
          state,
        });
        if (!state.failed) {
          handle = await reloadRestoredRunner(ctx, {
            runId,
            record,
            handle,
            freedSlot,
            restoreOperationId,
            state,
          });
        }
      });
    } finally {
      // Always: the context id never recurs, so a listener left behind cannot
      // catch a later operation, but it would hold this restore's closure and
      // its effect buffer for the life of the process.
      stopCapture();
      await drainPerformed();
    }
  }
  // BEFORE the resume, because the resume may replay the gate and a replay
  // ADVANCES the run generation. A reattach failure after that advance would
  // settle `partial` carrying the pre-replay generation, and every later
  // restore preview would then reject GENERATION_CHANGED — the record could
  // never be retried even once the checkout problem cleared. Failing here
  // instead leaves the generation untouched, so a retry is still possible.
  //
  // A park that detached and then failed to roll back leaves the branch out of
  // the working tree. Restoring on top of that would report success over a
  // workspace the run cannot use, and lift the fence while the detach is still
  // outstanding. Retry the reattach and PROVE it landed before going on.
  if (!state.failed && requireRun(ctx, runId).park?.preservedWorkspace?.detachedAt) {
    await rollBackDetachedWorkspace(ctx, runId);
    if (requireRun(ctx, runId).park?.preservedWorkspace?.detachedAt) {
      state.failed = true;
      await appendError(
        ctx,
        runId,
        'orchestration-resuming',
        'workspace.reattach',
        new Error(
          'the parked branch is still detached; restore cannot complete until it is back in the working tree',
        ),
      );
    }
  }
  if (!state.failed) {
    try {
      await patchRecord(ctx, runId, (current) => ({
        ...current,
        phase: 'orchestration-resuming',
      }));
      resumeAcknowledgement = await withQueuedEmit(ctx, (emit) =>
        ctx.deps.resumeRun(runId, emit, {
          suppressMonitorNudge: record.mode === 'release',
        }),
      );
      // A gate-park restore re-drives nothing — the run never left its gate —
      // so it is acknowledged with an UNCHANGED generation by design. Demanding
      // an advance there would reject the very restore this branch exists to
      // allow, after the reload had already landed.
      // `gateParkHold` re-drives nothing and must NOT advance; every other
      // shape, including a gate whose loop had exited and was replayed, takes
      // ownership and must.
      const generationAdvanced = resumeAcknowledgement.gateParkHold
        ? resumeAcknowledgement.generation === resumeAcknowledgement.previousGeneration
        : resumeAcknowledgement.generation > resumeAcknowledgement.previousGeneration;
      const expectedStepName = record.prePauseCurrentStep?.name ?? '';
      if (
        resumeAcknowledgement.run.id !== runId ||
        !generationAdvanced ||
        resumeAcknowledgement.stepName !== expectedStepName
      ) {
        throw new Error('run resume acknowledgement did not match the parked generation/step');
      }
    } catch (error) {
      state.failed = true;
      await appendError(ctx, runId, 'orchestration-resuming', 'run.resume', error);
      // Bring the record's generation up to the run's. A replay inside the
      // resume advances it before it can fail the acknowledgement check, and a
      // record left describing a generation that no longer exists is refused by
      // the preview's GENERATION_CHANGED check forever — the retry this partial
      // exists to allow could never happen. This is the ONLY failure path that
      // can follow an advance: the reattach is verified before the resume.
      const generation = requireRun(ctx, runId).engineState?.generation ?? record.generation;
      await patchRecord(ctx, runId, (current) => ({ ...current, generation }));
    }
  }
  const latest = requireRun(ctx, runId);
  const residuals = await observeResiduals(ctx, latest, latest.park!);
  await patchRecord(ctx, runId, (current) => ({
    ...current,
    phase: state.failed ? 'partial' : 'restored',
    residuals,
    ...(state.failed
      ? {}
      : {
          restoredAt: ctx.deps.now(),
          restoredGeneration: resumeAcknowledgement?.generation ?? current.generation,
          restorePending: undefined,
          restoreQueueItemId: undefined,
          restoreTrigger: undefined,
          detachedCiWatch: false,
        }),
  }));
  if (!state.failed) {
    ctx.deps.setRunDetachedCiWatch?.(runId, false);
  }
  // The obligation ends here and nowhere earlier: `slotFreedAt` and the
  // write-ahead marker both say "this record owes freed-slot stages", and a
  // restore that settles `partial` still owes them.
  if (!state.failed && freedSlot) {
    if (!machineParkRestoreComplete(requireRun(ctx, runId).park?.restoreProgress)) {
      throw new Error(
        `restore for run ${runId} reported success with unfinished stages; refusing to clear its freed-slot marker`,
      );
    }
    await settleCompletedRestore(ctx, runId, record);
  }
  // AFTER the record settles `restored`, because that is what makes the run
  // no longer parked; recording the posture first would describe a state the
  // record still contradicts. A restore that failed settles `partial` and
  // skips this, leaving the run's posture reading `parked` — which is honest:
  // its worker did not come back.
  if (!state.failed) {
    try {
      await ctx.deps.recordParkRestoredPosture(runId);
    } catch (error) {
      // The restore itself is durable and complete. A posture note that could
      // not be written is a reporting gap, not a reason to report a restore
      // that happened as failed — but it is never silent.
      await appendError(ctx, runId, 'restored', 'posture.record-restored', error);
    }
  }
}

async function reloadRestoredRunner(
  ctx: ParkingContext,
  params: {
    runId: string;
    record: MachineParkRecord;
    handle: MachinePauseRecoveryHandle;
    freedSlot: boolean;
    restoreOperationId: string;
    state: { failed: boolean };
  },
): Promise<MachinePauseRecoveryHandle> {
  const { runId, record, freedSlot, restoreOperationId, state } = params;
  let handle = params.handle;
  try {
    if (freedSlot) await beginRestoreStage(ctx, runId, restoreOperationId, 'reload');
    const isColdContinuation =
      record.reloadTier === 'cold-continuation' && Boolean(ctx.deps.reloadColdContinuation);
    if (freedSlot) {
      // The park handed this slot's tmux session to the next
      // occupant, whose dispatch replaced its windows. The session id
      // is the identity that survives; the pane is a host the restore
      // re-creates. Refuses rather than respawning over a live runner
      // it cannot prove this run owns.
      const ownership = await parkHostOwnership(ctx, requireRun(ctx, runId), record);
      const host =
        isColdContinuation && ctx.deps.rehostColdContinuationTarget
          ? await ctx.deps.rehostColdContinuationTarget(requireRun(ctx, runId), handle)
          : await ctx.deps.rehostParkTarget(requireRun(ctx, runId), handle, ownership);
      if (!host.ok) throw new Error(host.reason);
      handle = host.recoveryHandle;
      await patchRecord(ctx, runId, (current) => ({
        ...current,
        recoveryHandle: structuredClone(handle),
      }));
      await ctx.deps.rebindAgentContextTarget(requireRun(ctx, runId), handle);
    }
    if (isColdContinuation) {
      await patchRecord(ctx, runId, (current) => ({
        ...current,
        phase: 'runner-reloading',
        reloadTier: 'cold-continuation',
      }));
      const current = requireRun(ctx, runId);
      const artifacts =
        (await ctx.deps.readColdContinuationArtifacts?.(current, current.park!)) ?? {};
      const coldPrompt = buildColdContinuationPrompt({
        run: current,
        record: current.park!,
        artifacts,
      });
      const proof = await ctx.deps.reloadColdContinuation!(
        current,
        handle,
        coldPrompt,
        current.park!,
      );
      if (!proof.live || proof.acknowledgement.kind !== 'structured') {
        throw new Error(
          'Tier-2 cold continuation returned without structured acceptance and live-target proof',
        );
      }
      await patchRecord(ctx, runId, (park) => ({
        ...park,
        reloadTier: 'cold-continuation',
        recoveryProof: structuredClone(proof),
      }));
    } else {
      const runner = await ctx.deps.runnerRunning(requireRun(ctx, runId), handle);
      if (runner === 'stopped' || (handle.version === 2 && runner === 'running')) {
        await patchRecord(ctx, runId, (current) => ({
          ...current,
          phase: 'runner-reloading',
          reloadTier: current.reloadTier ?? 'warm-session',
        }));
        const current = requireRun(ctx, runId);
        const proof = await ctx.deps.reloadRunner(
          current,
          handle,
          buildMachineParkingContinuationPrompt(current, current.park!),
        );
        if (
          proof.sessionId !== handle.sessionId ||
          !proof.live ||
          proof.acknowledgement.kind !== 'structured'
        ) {
          throw new Error('runner reload proof does not match the persisted recovery handle');
        }
        await patchRecord(ctx, runId, (park) => ({
          ...park,
          reloadTier: park.reloadTier ?? 'warm-session',
          recoveryProof: structuredClone(proof),
        }));
      } else if (runner === 'running' && handle.version === 1) {
        const paneId = handle.target.paneId;
        await patchRecord(ctx, runId, (park) => ({
          ...park,
          reloadTier: park.reloadTier ?? 'warm-session',
          recoveryProof: {
            sessionId: handle.sessionId,
            live: true,
            acknowledgement: {
              kind: 'adopted',
              source: 'runner-session-binding',
              reason: `the live worker on pane ${paneId} owns this run's persisted session`,
            },
            acceptedAt: ctx.deps.now(),
          },
        }));
      } else {
        throw new Error('runner residual state is unknown; refusing an ambiguous reload');
      }
    }
    if (freedSlot) {
      await completeRestoreStage(ctx, runId, restoreOperationId, 'reload');
    }
  } catch (error) {
    state.failed = true;
    await appendError(ctx, runId, 'runner-reloading', 'runner.reload', error);
  }
  return handle;
}
