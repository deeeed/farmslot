// cancel-transition.ts — the `cancel` plan for ADR-053's transition router.
//
// This is the first transition migrated off implicit event-bus propagation. Before
// it, `run.cancel` held the per-request `emit` (one socket), so the backlog item kept
// `status: 'running'` and the work-graph node was never told; the scheduler only
// discovered the stop later by polling and inferring it from run fields (#466).

import { closeStepWait, Events, isSlotFreedByPark, type Run } from '@farmslot/protocol';

import { runReachedDispatch } from '../agents/contexts.js';
import { markBacklogRunObserved } from '../backlog/store.js';
import {
  currentReleaseGatewayInstance,
  ownsRunSlotCleanup,
  readSlotField,
  readSlotRow,
  SLOT_CLEANUP_STOP_UNCONFIRMED,
  SLOT_PHASE_RELEASING,
  SLOT_RELEASE_GATEWAY_INSTANCE,
  SLOT_RELEASING_SINCE,
  updateSlotStatusIf,
} from '../core/index.js';
import { runUsesEvalTrialCapsule } from '../evals/trial-policy.js';
import { invalidateWarmReviewerSessions } from '../review/session-mode.js';
import { cancelRunEngine } from '../run-engine/orchestrator.js';
import type { InterruptedCancelFence, InterruptedCancelResult } from '../run-engine/recovery.js';
import { scheduledGraphOf } from '../run-engine/stack-base.js';
import {
  isTerminalTeardownInFlight,
  withTerminalTeardown,
} from '../run-engine/terminal-teardown-registry.js';
import { cancelNativeRunWorkers } from '../runners/native/worker.js';
import { getRun, updateRun } from '../runs/store.js';
import { schedulerTick } from '../work-graph/store.js';

import { episodeCaptureEffect } from './episode-capture-effect.js';
import {
  clearCheckoutRetainedNote,
  fenceRunSlotCleanup,
  recordSlotTeardownSkipped,
  releaseRunOwnedCapabilities,
  releaseRunSlotOwnership,
  type RunSlotCleanupFence,
  settleFailedRunSlotCleanup,
  shutdownRunSlotResources,
  slotOwnershipBlocker,
  stopRunOwnedTmuxAndWatches,
} from './slot-teardown.js';
import { tryWithRunTransition } from './transition-coordinator.js';
import {
  effectFailed,
  type RunTransitionActor,
  type RunTransitionDeps,
  type RunTransitionEffect,
  type RunTransitionPlan,
  type RunTransitionRequest,
  type RunTransitionSyncEffect,
} from './transition-router.js';
import { parksBranchCommits } from './validation-run-commits.js';

interface SkippedSlotRelease {
  skipped: string;
}

export interface CancelCollaborators {
  cancelEngine(runId: string): void;
  invalidateWarmSessions(runId: string): void;
  settleBacklog(run: Run): Promise<void>;
  tickWorkGraph(graphId: string): Promise<unknown>;
  releaseCapabilities(run: Run): Promise<void>;
  releaseSlot(run: Run): Promise<void | SkippedSlotRelease>;
  releaseWorkspace?(run: Run): Promise<void>;
  /** Awaited by the router via `onMutated`, so a broadcast failure is reportable. */
  emit(event: string, payload: unknown): void | Promise<void>;
}

/** An engine- or recovery-driven cancel must not claim an operator did it. */
const DEFAULT_CANCEL_REASON: Record<RunTransitionActor, string> = {
  operator: 'Cancelled by user',
  engine: 'Cancelled by the run engine',
  recovery: 'Cancelled during recovery',
};

function cancelEffects(collaborators: CancelCollaborators): {
  before: RunTransitionSyncEffect[];
  after: RunTransitionEffect[];
} {
  return {
    before: [
      {
        name: 'engine-cancel',
        severity: 'required',
        // Synchronous: aborting the engine must land in the same tick as the
        // mutation, or the engine can publish between the guard and the terminal
        // status. Both collaborators are sync today; the type enforces it.
        apply: ({ run }) => {
          collaborators.cancelEngine(run.id);
        },
      },
      {
        name: 'warm-sessions',
        severity: 'required',
        // A cancelled run's warm reviewer sessions must never be resumable.
        apply: ({ run }) => {
          collaborators.invalidateWarmSessions(run.id);
        },
      },
    ],
    after: [
      {
        name: 'review-workspace',
        severity: 'advisory',
        apply: async ({ run }) => {
          if (!run.reviewWorkspace) {
            // Cancelling an admitted review before allocation frees its slot with nothing to stop.
            if (run.reviewWorkspaceTarget)
              (await import('../review-workspaces/pipeline.js')).dispatchQueuedReviews();
            return 'skipped';
          }
          if (!collaborators.releaseWorkspace)
            throw new Error('Workspace cancellation cleanup is unavailable');
          await collaborators.releaseWorkspace(run);
          return 'ok';
        },
      },
      {
        name: 'backlog-settle',
        severity: 'advisory',
        apply: async ({ run }) => {
          await collaborators.settleBacklog(run);
        },
      },
      {
        name: 'work-graph-tick',
        severity: 'advisory',
        // Ordered after the settle: the scheduler reads backlog state, so ticking
        // first would let it act on a pre-cancel item. If the settle actually
        // failed, ticking would schedule against state we know is stale — the
        // exact shape of the redispatch bug this router exists to prevent — so
        // bail and leave the periodic reconciler to recover.
        apply: async ({ run, outcomes }) => {
          if (effectFailed(outcomes, 'backlog-settle')) {
            return {
              status: 'skipped' as const,
              detail: 'backlog-settle failed; refusing to schedule against stale backlog state',
            };
          }
          // A follow-up without graph links ticks its stacked run's graph.
          const graphId = scheduledGraphOf(run);
          if (!graphId) return 'skipped';
          await collaborators.tickWorkGraph(graphId);
          return 'ok';
        },
      },
      {
        name: 'runtime-capabilities',
        severity: 'advisory',
        apply: async ({ run }) => {
          if (!run.slotId) return 'skipped';
          // Owner-only release cannot affect a successor, and also settles leases
          // left by older parks that kept a provider warm or deferred its cleanup.
          await collaborators.releaseCapabilities(run);
          return 'ok';
        },
      },
      {
        name: 'slot-release',
        severity: 'advisory',
        // The last teardown: tmux teardown is slow, and the terminal state was already published
        // through `onMutated`, so Command Center does not wait on it.
        apply: async ({ run }) => {
          if (!run.slotId) return 'skipped';
          // Same reason, one step further: killing agent windows and resetting a
          // slot this run no longer owns would tear down its new occupant. The
          // park left the slot ready and unowned, which is the end state cancel
          // wants anyway.
          if (isSlotFreedByPark(run)) {
            return {
              status: 'skipped' as const,
              detail: 'park already released slot ownership; the slot is free',
            };
          }
          const result = await collaborators.releaseSlot(run);
          if (result?.skipped) return { status: 'skipped' as const, detail: result.skipped };
          return 'ok';
        },
      },
      // After the teardown, so writing history never delays the slot.
      episodeCaptureEffect(),
    ],
  };
}

export function cancelPlan(
  request: RunTransitionRequest,
  collaborators: CancelCollaborators,
): RunTransitionPlan {
  const { before, after } = cancelEffects(collaborators);
  return {
    before,
    mutate: (run) => {
      const completedAt = new Date().toISOString();
      return {
        status: 'cancelled',
        completedAt,
        error: request.reason ?? DEFAULT_CANCEL_REASON[request.actor],
        // Write-ahead repair marker. The terminal state is published before the
        // awaited backlog settle, so archive/delete must see this synchronously and
        // refuse eviction until markBacklogRunObserved clears it after a durable write.
        backlogReconcilePending: true,
        // A running step ends here: its time so far is its duration, and a wait
        // still open (a slot decision nobody will answer) is queue time.
        steps: run.steps.map((step) => {
          if (step.status === 'pending')
            return { ...step, status: 'skipped' as const, completedAt };
          if (step.status !== 'running') return step;
          const startedMs = step.startedAt ? Date.parse(step.startedAt) : NaN;
          return {
            ...closeStepWait(step, Date.parse(completedAt)),
            status: 'skipped' as const,
            completedAt,
            ...(Number.isFinite(startedMs)
              ? { durationMs: Math.max(0, Date.parse(completedAt) - startedMs) }
              : {}),
          };
        }),
        metrics: { ...run.metrics, outcome: 'cancelled' },
        // Both transports need their exact worker identities during terminal cleanup.
        // Keep them afterward so an unconfirmed stop retains its ownership evidence.
        agentContexts: run.agentContexts ?? [],
      };
    },
    after,
  };
}

export function cancelTransitionDeps(collaborators: CancelCollaborators): RunTransitionDeps {
  return {
    getRun,
    updateRun,
    planFor: (request) => cancelPlan(request, collaborators),
    onMutated: (run) => collaborators.emit(Events.RUN_UPDATED, { run }),
  };
}

/**
 * Publishes to every connected client, not just a requesting socket.
 *
 * A cancel is terminal and changes state every client renders. Leaving
 * publication to the caller made reach depend on which emitter that caller
 * happened to hold: the RPC route's per-request `emit` reaches one socket, while
 * `chat.confirmAction` and `run.interactiveDevResolve` hold their own. Owning it
 * here makes every cancel entry point publish identically.
 *
 * Imported lazily for the same reason `chat-tools.ts` does it: a static import
 * would close a server -> run-lifecycle -> server cycle.
 */
async function broadcastTransitionEvent(event: string, payload: unknown): Promise<void> {
  const { broadcastEvent } = await import('../server.js');
  broadcastEvent(event, payload);
}

/**
 * A run cancelled before its worker was dispatched has nothing to replay. Such a cancel
 * releases the slot instead of holding it (510ed181 kept macpro-mmt-6 held from a cancel
 * during prepare). A flow without a dispatch step keeps the hold.
 */
export function cancelledBeforeDispatch(run: Parameters<typeof runReachedDispatch>[0]): boolean {
  return !runReachedDispatch(run);
}

/**
 * Production collaborators. Slot teardown is imported lazily to keep the
 * `core`/`methods/slot` chain out of the transition module's import graph.
 */
export function defaultCancelCollaborators({
  keepForReplay = true,
  prepareStopTimeoutMs,
}: { keepForReplay?: boolean; prepareStopTimeoutMs?: number } = {}): CancelCollaborators {
  const cleanup = new Map<
    string,
    { fence: RunSlotCleanupFence; blocker: string | null; succeeded: boolean; keep: boolean }
  >();
  // After dispatch a cancel keeps the slot for replay (ADR-054), never on a capsule's isolated Git.
  const keeps = (run: Run) =>
    keepForReplay && !cancelledBeforeDispatch(run) && !runUsesEvalTrialCapsule(run);
  return {
    releaseWorkspace: async (run) => {
      const { teardownReviewWorkspace } = await import('../review-workspaces/pipeline.js');
      await teardownReviewWorkspace(run.id);
    },
    cancelEngine: cancelRunEngine,
    invalidateWarmSessions: invalidateWarmReviewerSessions,
    settleBacklog: (run) => markBacklogRunObserved(run),
    tickWorkGraph: (graphId) => schedulerTick({ graphId }),
    releaseCapabilities: async (run) => {
      if (isSlotFreedByPark(run)) {
        // Only lease ownership remains ours; do not inspect the transferred workspace.
        await releaseRunOwnedCapabilities(run);
        return;
      }
      const state = {
        fence: { before: null } as RunSlotCleanupFence,
        blocker: null as string | null,
        succeeded: false,
        keep: keeps(run),
      };
      cleanup.set(run.id, state);
      // A run cancelled before dispatch may still be preparing its slot. Stop and join that
      // prepare before the slot is released, as slot.release does; one that will not stop
      // keeps the slot held for the run instead of publishing it ready under a live prepare.
      let prepareBlocker: string | null = null;
      if (!state.keep && run.slotId) {
        const { activePrepareAborts } = await import('../methods/slot/shared.js');
        const inflight = activePrepareAborts.get(run.slotId);
        // Only this run's own prepare: a stale slot id must not stop another run's.
        if (inflight?.runId === run.id) {
          const { RELEASE_PREPARE_STOP_TIMEOUT_MS } = await import('../methods/slot/release.js');
          const stopMs = prepareStopTimeoutMs ?? RELEASE_PREPARE_STOP_TIMEOUT_MS;
          inflight.abort();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const stopped = await Promise.race([
            inflight.settled.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), stopMs);
            }),
          ]);
          clearTimeout(timer);
          if (!stopped) {
            state.keep = true;
            prepareBlocker = `In-flight prepare did not stop within ${Math.round(stopMs / 1000)}s; slot kept for the cancelled run`;
          }
        }
      }
      state.fence.before = run.slotId ? await readSlotRow(run.slotId) : null;
      await cancelNativeRunWorkers(run.id, { machineTransitionHeld: true });
      // Cancel stops what the run started; only another active run keeps its slot
      // from it (ADR-054 amendment, 2026-10-19). What could not be stopped is named.
      const survivors = await stopRunOwnedTmuxAndWatches(run, { stopUnverifiedWorkers: true });
      await releaseRunOwnedCapabilities(run);
      const runtimeBlocker = await shutdownRunSlotResources(run);
      const blocker = await slotOwnershipBlocker(run);
      const cleanupBlocker =
        [prepareBlocker, survivors, runtimeBlocker].filter(Boolean).join('; ') || null;
      // A prepare that would not stop is named next to whatever else keeps the slot.
      await recordSlotTeardownSkipped(
        run,
        blocker && prepareBlocker ? `${prepareBlocker}; ${blocker}` : (blocker ?? cleanupBlocker),
      );
      state.blocker = blocker ?? (state.keep ? null : cleanupBlocker);
      state.succeeded = true;
      state.fence = await fenceRunSlotCleanup(
        run,
        state.blocker,
        state.keep ? 'replay' : 'release',
      );
    },
    releaseSlot: async (run) => {
      const state = cleanup.get(run.id);
      const blocker = state
        ? state.succeeded
          ? state.blocker
          : 'Run-owned provider cleanup was not confirmed'
        : await slotOwnershipBlocker(run);
      if (!state) await recordSlotTeardownSkipped(run, blocker);
      const fence =
        state?.fence ??
        (await fenceRunSlotCleanup(run, blocker, keeps(run) ? 'replay' : 'release'));
      cleanup.delete(run.id);
      try {
        await cancelNativeRunWorkers(run.id, { machineTransitionHeld: true });
        if (run.transport === 'native') {
          // A completed handoff can leave the prior run cancellable while its successor
          // owns this slot. Stop only this run's leases and leave the successor's slot alone.
          if ((await readSlotField(run.slotId!, 'current_run_id')) !== run.id) {
            await updateSlotStatusIf(
              run.slotId!,
              (slot) => slot.current_run_id !== run.id && slot.handoff_run_id === run.id,
              { handoff_run_id: null },
            );
            return;
          }
        }
        return await finishCancelledSlot(run, fence, blocker, state ? state.keep : keeps(run));
      } catch (error) {
        await settleFailedRunSlotCleanup(run, fence, error);
        throw error;
      }
    },
    // Returned, not fire-and-forget: the router awaits `onMutated`, so a failed
    // dynamic import or broadcast surfaces as a failed `publish` effect on the cancel
    // result. Swallowing it here would leave other clients stale while the caller was
    // told the transition published cleanly.
    emit: (event, payload) => broadcastTransitionEvent(event, payload),
  };
}

/**
 * The rest of a cancel's slot cleanup once its fence stands: restore a blind trial's Git, settle
 * the replay hold or release the slot, return a parked checkout to idle, and publish the fleet.
 * Shared with reconcile, which finishes a cancel that a gateway restart interrupted. Native
 * workers are stopped before the fence is raised (releaseCapabilities); the live path stops
 * them again just before this, and a restarted gateway has none of this run's left to stop.
 */
export async function finishCancelledSlot(
  run: Run,
  fence: RunSlotCleanupFence,
  blocker: string | null,
  keepSlot: boolean,
): Promise<{ skipped: string } | undefined> {
  const { loadFleetStatus } = await import('../fleet/state.js');
  // Keep replay by default; on-demand selection releases the confirmed owned cleanup.
  // A reclaimed blind trial gets its original Git back while it still owns the slot.
  let releaseBlocker = blocker;
  if (!releaseBlocker && !keepSlot && runUsesEvalTrialCapsule(run)) {
    const { restoreFinishedBlindTrialGit } = await import('../evals/blind-trial.js');
    releaseBlocker = await restoreFinishedBlindTrialGit(run);
    if (releaseBlocker) await recordSlotTeardownSkipped(run, releaseBlocker);
  }
  const kept = await releaseRunSlotOwnership(run, fence, releaseBlocker, {
    keepForReplay: keepSlot,
    collectRecipes: !keepSlot,
  });
  if (releaseBlocker) return { skipped: releaseBlocker };
  if (!kept) return { skipped: 'Slot ownership changed during cancellation' };
  const blindCandidate = Boolean(run.engineState?.evalExperiment?.blind?.firstOutput);
  // A reclaimed artifact-only run cannot replay any more: its own commits are parked.
  if (!keepSlot && (blindCandidate || parksBranchCommits(run))) {
    const { reuseSafeIdleSlot } = await import('./safe-idle-slot.js');
    const result = await reuseSafeIdleSlot(run.slotId!, broadcastTransitionEvent, {
      epoch: Number(fence.before?.slot_epoch) || 0,
      runId: null,
      recordRunId: run.id,
      retainedCandidate: blindCandidate,
    });
    if (result.kind === 'ready') await clearCheckoutRetainedNote(run);
    else await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
  }
  await broadcastTransitionEvent(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
  console.log(
    `[run-lifecycle] ${keepSlot ? 'kept' : 'released'} slot ${run.slotId} for cancelled run ${run.id}`,
  );
  return undefined;
}

/**
 * Finish a cancel's slot cleanup that a gateway restart interrupted, from the intent its fence
 * carries. Runs inside the run's transition and the slot's terminal teardown, and acts only while
 * the row holds exactly the fence reconcile observed, so a manual release, a replay or a revived
 * run that got in first wins. `busy` and `refused` leave the fence; `not-finished` settled the
 * cleanup hold the live cancel settles on failure (see InterruptedCancelResult).
 */
export async function resumeInterruptedCancelCleanup(
  run: Run,
  slotId: string,
  observed: InterruptedCancelFence,
): Promise<InterruptedCancelResult> {
  const result = await tryWithRunTransition(run.id, async (): Promise<InterruptedCancelResult> => {
    const latest = getRun(run.id);
    if (!latest || latest.status !== 'cancelled' || latest.slotId !== slotId)
      return { kind: 'refused', reason: 'the cancelled run changed' };
    // Check and begin in one synchronous step: a release takeover starting now sees the teardown.
    if (isTerminalTeardownInFlight(slotId))
      return { kind: 'busy', reason: 'another teardown owns this slot' };
    let fence: RunSlotCleanupFence | undefined;
    try {
      return await withTerminalTeardown(slotId, async (): Promise<InterruptedCancelResult> => {
        const row = await readSlotRow(slotId);
        if (
          !row ||
          row.phase !== SLOT_PHASE_RELEASING ||
          row.cleanup_release_token !== observed.token ||
          row[SLOT_RELEASE_GATEWAY_INSTANCE] !== observed.instance ||
          observed.instance === currentReleaseGatewayInstance() ||
          row[SLOT_RELEASING_SINCE] !== observed.releasingSince ||
          (Number(row.slot_epoch) || 0) !== observed.slotEpoch ||
          row[SLOT_CLEANUP_STOP_UNCONFIRMED] === true ||
          row.handoff_run_id ||
          row.workspace_recovery ||
          !ownsRunSlotCleanup(row, latest.id) ||
          // The replay hold keeps the slot's owner: a cleanup-only row would lose it.
          (observed.intent === 'replay' && row.current_run_id !== latest.id)
        )
          return { kind: 'refused', reason: 'the release fence changed' };
        fence = { before: row, token: observed.token };
        const stopped = await finishCancelledSlot(
          latest,
          fence,
          null,
          observed.intent === 'replay',
        );
        if (!stopped) return { kind: 'finished' };
        // The finish settled a cleanup hold instead, or lost the fence: publish what it left.
        const { loadFleetStatus } = await import('../fleet/state.js');
        await broadcastTransitionEvent(Events.FLEET_UPDATED, { fleet: await loadFleetStatus() });
        return { kind: 'not-finished', reason: stopped.skipped };
      });
    } catch (error) {
      if (!fence) throw error;
      // As the live cancel does: settle the fence as a visible hold, named on the run.
      return {
        kind: 'not-finished',
        reason: await settleFailedRunSlotCleanup(latest, fence, error),
      };
    }
  });
  return result ?? { kind: 'busy', reason: 'a transition holds the run' };
}
