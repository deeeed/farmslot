// terminal-transition.ts — the `complete` / `fail` / `block` plans for ADR-053's
// transition router.
//
// ADR-053 guaranteed publish-before-cleanup only for cancel. The engine's other
// three terminal paths did the opposite: `executeCompleteStep` and
// `executeCIWatchStep` ran `slotRelease` inside the step body, so the run only
// reached `done` after tmux teardown finished, and the fail/block branches wrote
// the terminal status but broadcast it only after `cleanupSlotAfterRunFailure`
// returned. Slow provider or tmux cleanup therefore delayed terminal visibility
// for every client.
//
// Here the caller hands over the patch it already built — the same status,
// error, metrics, and step records as before, so nothing about the run's
// content changes — and the router applies it, publishes through `onMutated`,
// and only then runs the teardown as awaited after-effects.

import {
  isSlotFreedByPark,
  isTerminalRunStatus,
  type Run,
  runOutputCloseUnavailableReason,
} from '@farmslot/protocol';

import { markBacklogRunObserved } from '../backlog/store.js';
import { whileSlotReleases } from '../core/gateway-drain.js';
import { scheduledGraphOf } from '../run-engine/stack-base.js';
import { withTerminalTeardown } from '../run-engine/terminal-teardown-registry.js';
import { getRun, updateRun, updateRunDurably } from '../runs/store.js';
import { schedulerTick } from '../work-graph/store.js';

import { EPISODE_AFTER_CALLER_RELEASE, episodeCaptureEffect } from './episode-capture-effect.js';
import {
  effectFailed,
  routeRunTransition,
  type RunTransitionActor,
  type RunTransitionDeps,
  type RunTransitionEffect,
  type RunTransitionPlan,
  RunTransitionRefusedError,
  type RunTransitionRequest,
  type RunTransitionResult,
  type RunTransitionSyncEffect,
} from './transition-router.js';

/** The three terminal transitions the run engine owns. */
export type TerminalTransitionKind = 'complete' | 'fail' | 'block';

export interface TerminalTransitionCollaborators {
  settleBacklog(run: Run): Promise<void>;
  tickWorkGraph(graphId: string): Promise<unknown>;
  /** Eval harness teardown, ahead of the slot so its artifacts survive the reset. */
  cleanupEvalHarness: ((run: Run) => Promise<void>) | null;
  /**
   * Slot teardown, or `null` when this transition owes none.
   *
   * Null is the load-bearing case, not an optimisation: a CI-watch chain hands
   * the slot to its successor, a publication gate holds it for the operator, and
   * a run that never claimed one has nothing to release. Tearing down there
   * would take the slot out from under whoever holds it now.
   */
  cleanupSlot: ((run: Run) => Promise<void>) | null;
  /** Owned static workspace cleanup is independent of a slot lease. */
  cleanupWorkspace?: ((run: Run) => Promise<void>) | null;
  /**
   * False when the caller releases the slot after this transition returns; that
   * caller captures the episode after its release (`captureEpisodeAfterRelease`).
   */
  captureEpisode?: boolean;
  /** Awaited by the router via `onMutated`, so a broadcast failure is reportable. */
  emit(run: Run): void | Promise<void>;
}

function terminalEffects(collaborators: TerminalTransitionCollaborators): RunTransitionEffect[] {
  return [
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
      // Same ordering rule as cancel: the scheduler reads backlog state, so a
      // tick that ran first would act on a pre-terminal item, and a tick after a
      // FAILED settle would schedule against state we know is stale.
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
      name: 'eval-harness-cleanup',
      severity: 'advisory',
      // Before the slot: the harness reads the slot's tree to finalize its
      // candidate package, and a reset slot no longer has one.
      apply: async ({ run }) => {
        if (!collaborators.cleanupEvalHarness) return 'skipped';
        await collaborators.cleanupEvalHarness(run);
      },
    },
    {
      name: 'review-workspace-cleanup',
      severity: 'advisory',
      apply: async ({ run }) => {
        if (!run.reviewWorkspace || collaborators.cleanupWorkspace === null) return 'skipped';
        if (!collaborators.cleanupWorkspace)
          throw new Error('Workspace terminal cleanup is unavailable');
        await collaborators.cleanupWorkspace(run);
        return 'ok';
      },
    },
    {
      name: 'review-publication',
      severity: 'advisory',
      // A completed review the operator chose to publish posts now, not at the next PR-rules
      // sweep; the run shows publishing until a receipt or an error lands.
      apply: async ({ run }) => {
        if (run.flowType !== 'review-pr') return 'skipped';
        const { publishCompletedReview } = await import('../methods/pr-rules.js');
        publishCompletedReview(run.id);
        return 'ok';
      },
    },
    {
      name: 'slot-cleanup',
      severity: 'advisory',
      // The last teardown, and the whole reason this module exists: tmux teardown is slow and
      // the terminal state was already published through `onMutated`, so no
      // client waits on it.
      apply: async ({ run }) => {
        const cleanupSlot = collaborators.cleanupSlot;
        if (!cleanupSlot) {
          return { status: 'skipped' as const, detail: 'this transition owes no slot teardown' };
        }
        if (!run.slotId) return 'skipped';
        // A gate park already stopped this run's resources and published the
        // slot for dispatch. Killing agent windows or resetting a slot this run
        // no longer occupies would tear down its new occupant.
        if (isSlotFreedByPark(run)) {
          return {
            status: 'skipped' as const,
            detail: 'park already released slot ownership; the slot is free',
          };
        }
        await withTerminalTeardown(run.slotId, () => cleanupSlot(run));
        return 'ok';
      },
    },
    // After the teardown, so writing history never delays the slot.
    episodeCaptureEffect(
      collaborators.captureEpisode === false ? EPISODE_AFTER_CALLER_RELEASE : undefined,
    ),
  ];
}

export interface TerminalTransitionRequest {
  runId: string;
  kind: Exclude<RunTransitionRequest['kind'], 'cancel'>;
  actor: RunTransitionActor;
  /**
   * The patch the caller already built. Applied as the router's single
   * mutation, unchanged: this module owns ORDERING, never the run's content.
   */
  patch: Partial<Run> | ((run: Run) => Partial<Run>);
  /**
   * The terminal status a previous writer already put on the run, when this
   * transition only settles it.
   *
   * The engine's backstop for a step that flipped `failed`/`blocked` without
   * throwing arrives with the run already terminal, so the default guard would
   * refuse it. Naming the status here relaxes the guard to exactly that value:
   * a run some other path settled — a cancel that won the race — is still
   * refused.
   */
  settlingStatus?: Run['status'];
  persist?: RunTransitionDeps['persist'];
  /** Record the transition with one durable write first (`updateRunDurably`), for this reason. */
  durable?: string;
  before?: RunTransitionSyncEffect[];
  collaborators: TerminalTransitionCollaborators;
}

export function terminalPlan(
  request: TerminalTransitionRequest,
): (transitionRequest: RunTransitionRequest, run: Run) => RunTransitionPlan {
  return () => ({
    before: request.before ?? [],
    // Write-ahead repair marker, in the SAME durable write as the terminal
    // status — ADR-053 parity with cancel, which has done this since it was
    // written. The router publishes the terminal run before the awaited backlog
    // settle, so archive and delete must see the marker synchronously and
    // refuse eviction until `markBacklogRunObserved` clears it after its own
    // durable write. Recording it only after a FAILED settle left a window
    // where a crash between the publish and the settle lost the projection with
    // nothing to rebuild it from.
    //
    // ONLY for a run linked to a backlog item. The marker's whole purpose is a
    // backlog projection that can fall behind the run, and the only repair that
    // rebuilds one — `reconcileBacklogLinks` — walks backlog ITEMS. An ad-hoc
    // run has no item to walk from, so a marker on it could never be cleared by
    // repair: a crash between the terminal persist and the settle left it
    // standing forever, and `archiveRun`/`deleteRun` refuse a marked run. The
    // load-time sweep clears any that predate this rule or arrive by another
    // path.
    mutate: (run) => {
      const patch = typeof request.patch === 'function' ? request.patch(run) : request.patch;
      return (run.backlogItemId ?? patch.backlogItemId)
        ? { ...patch, backlogReconcilePending: true }
        : patch;
    },
    after: terminalEffects(request.collaborators),
  });
}

export function terminalTransitionDeps(request: TerminalTransitionRequest): RunTransitionDeps {
  return {
    getRun,
    updateRun,
    persist: request.persist,
    ...(request.durable
      ? {
          commit: (id: string, patch: Partial<Run>) =>
            updateRunDurably(id, patch, request.durable!),
        }
      : {}),
    planFor: terminalPlan(request),
    onMutated: (run) => request.collaborators.emit(run),
    guard: (run) => {
      if (request.kind === 'force-complete' && run.flowType === 'qa')
        return 'QA cannot be force-completed';
      if (request.kind === 'output-close') {
        const refusal = runOutputCloseUnavailableReason(run);
        if (refusal) return refusal;
      }
      if (request.settlingStatus !== undefined) {
        return run.status === request.settlingStatus
          ? null
          : `Run ${run.id} is '${run.status}', not the '${request.settlingStatus}' this transition settles`;
      }
      return isTerminalRunStatus(run.status)
        ? `Run ${run.id} already in terminal state: ${run.status}`
        : null;
    },
  };
}

/**
 * Applies one terminal transition, publishing before any teardown.
 *
 * Returns `null` when the guard refused — a normal outcome on these paths. An
 * operator cancel that landed while a step was failing already settled the run,
 * and the late engine transition must yield to it rather than throw out of the
 * engine's own catch block and reject `startRun`.
 */
export async function routeTerminalRunTransition(
  request: TerminalTransitionRequest,
): Promise<RunTransitionResult | null> {
  const route = () =>
    routeRunTransition(
      { kind: request.kind, runId: request.runId, actor: request.actor },
      terminalTransitionDeps(request),
    );
  // From the terminal write on: a restart between that and the teardown would strand the slot.
  const slotId = request.collaborators.cleanupSlot ? getRun(request.runId)?.slotId : undefined;
  try {
    return await (slotId ? whileSlotReleases(request.runId, slotId, route) : route());
  } catch (error) {
    if (error instanceof RunTransitionRefusedError) {
      console.log(
        `[run-lifecycle] ${request.kind} transition for ${request.runId.slice(0, 8)} refused: ${(error as Error).message}`,
      );
      return null;
    }
    throw error;
  }
}

/** Operator completion settles stores here; resource release follows outside machine locks. */
export function operatorCompletionCollaborators(
  publish: (run: Run) => Promise<unknown>,
): TerminalTransitionCollaborators {
  return {
    settleBacklog: markBacklogRunObserved,
    tickWorkGraph: (graphId) => schedulerTick({ graphId }),
    cleanupEvalHarness: null,
    cleanupWorkspace: null,
    cleanupSlot: null,
    captureEpisode: false,
    emit: async (run) => {
      await publish(run);
    },
  };
}
