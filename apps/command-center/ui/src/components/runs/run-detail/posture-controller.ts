import {
  Methods,
  type ResourcePostureGateChoice,
  type Run,
  type RuntimePosturePreviewResult,
  type RuntimePostureStatusResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { readStored } from '../../shared/read-current.js';
import {
  correlatedPostureTransition,
  isTerminalPostureOutcome,
  pendingDecisionKey,
  POSTURE_TRANSITION_POLL_INTERVAL_MS,
  POSTURE_TRANSITION_POLL_LIMIT,
  postureChoiceBecameInapplicable,
  postureChoicesApply,
  postureGateWithAdoptedTransition,
  postureGateWithSelection,
  postureTransitionAttributed,
  postureTransitionBaseline,
  type PostureTransitionObservation,
  postureTransitionsOf,
  type RunPostureGateStateWithAvailability,
} from '../run-detail-posture-gate-renderers.js';

import type { RunDetailHost } from './types.js';

/**
 * The gate state plus the Gateway's persisted posture for this run, so the
 * choices are only offered where the Gateway would honour them. The posture
 * is read from `runtime.posture.status`, never inferred from run status.
 */
export function postureGateStateForRender(
  host: RunDetailHost,
): RunPostureGateStateWithAvailability {
  // Always set the key, even when unread. An absent property and an explicit
  // `undefined` mean the same thing to the guards, but only the explicit form
  // is enforceable, and the guards require it for exactly that reason.
  return { ...host._postureGate, runPosture: host._postureStatus.state?.posture };
}

/** Whether a preview response still belongs to the run and gate on screen. */
function previewStillCurrent(
  host: RunDetailHost,
  requestSeq: number,
  runId: string,
  gateKey: string,
): boolean {
  return (
    requestSeq === host._posturePreviewRequestSeq &&
    host.runId === runId &&
    host._postureGateKey === gateKey
  );
}

/**
 * Drop a held choice once the Gateway's posture leaves an operator wait.
 *
 * Without this the panel hides itself while the selection stays behind, and a
 * previously refused choice keeps `canResolveWithPostureChoice` false, so
 * Resolve silently does nothing with no control on screen to clear it.
 */
export function maybeClearInapplicablePostureChoice(host: RunDetailHost): void {
  if (!postureChoiceBecameInapplicable(postureGateStateForRender(host))) return;
  // Only the selection and its preview are stale; the resolution rides along.
  host._postureGate = postureGateWithSelection(host._postureGate, {
    choice: null,
    status: 'idle',
  });
  host._posturePreviewRequestSeq++;
}

/** Drop any in-flight or displayed preview; it belongs to the previous gate. */
export function resetPostureGate(host: RunDetailHost): void {
  host._postureGate = { choice: null, status: 'idle' };
  host._postureGateKey = '';
  host._posturePreviewRequestSeq++;
}

/**
 * A preview belongs to the exact set of decisions it was requested for. When
 * one is resolved elsewhere and another opens on the same run, the run id has
 * not changed, so without this the previous gate's plan renders beside the new
 * decision.
 */
export function maybeResetPostureGate(host: RunDetailHost): void {
  const key = pendingDecisionKey(host.run);
  if (key === host._postureGateKey) return;
  // The first observation of a gate is not a change to reset through.
  const hadKey = host._postureGateKey !== '';
  host._postureGateKey = key;
  if (hadKey) {
    // Only the selection and its preview belong to the old gate. A resolution
    // that already happened is not undone by a new decision opening; it ends
    // on a run change, which resets the whole gate.
    host._postureGate = postureGateWithSelection(host._postureGate, {
      choice: null,
      status: 'idle',
    });
    host._posturePreviewRequestSeq++;
  }
}

/**
 * Re-read `runtime.posture.status` whenever the run record changes. The run
 * carries the persisted desired policy, but only the RPC re-merges it with
 * what the providers are observed to be doing, so the panel must not be
 * rendered from `run.resourcePosture` alone.
 */
export function maybeRefreshPostureStatus(host: RunDetailHost): void {
  const run = host.run;
  if (!run) return;
  if (host.mockData) return;
  const key = `${run.id}:${run.updatedAt}`;
  if (key === host._postureStatusKey) return;
  host._postureStatusKey = key;
  void refreshPostureStatus(host, run.id);
}

export async function refreshPostureStatus(host: RunDetailHost, runId: string): Promise<void> {
  const current = host._captureView(runId);
  const requestSeq = ++host._postureStatusRequestSeq;
  const stillCurrent = () => current() && requestSeq === host._postureStatusRequestSeq;
  if (host._postureStatus.status === 'idle') {
    host._postureStatus = { status: 'loading' };
  }
  try {
    const applyStored = (result: RuntimePostureStatusResult) => {
      if (!stillCurrent()) return;
      host._postureStatus = {
        status: 'ready',
        slotId: result.slotId,
        state: result.state,
      };
      // The clear in `updated()` runs before this lands, so a rejection selected
      // at a wait the run has since left would keep blocking until some other
      // shared-state update happened to re-render. Re-check against the posture
      // that just arrived.
      maybeClearInapplicablePostureChoice(host);
    };
    applyStored(
      await readStored<RuntimePostureStatusResult>(
        resourceQuery<RuntimePostureStatusResult>(Methods.RUNTIME_POSTURE_STATUS, { runId }),
        applyStored,
      ),
    );
  } catch (err) {
    if (!stillCurrent()) return;
    // Never fall back to "no posture": an unreadable status is its own state.
    host._postureStatus = {
      status: 'error',
      message: `Posture status unavailable: ${(err as Error).message}`,
    };
  }
}

/**
 * Ask the Gateway what the chosen gate choice would do. The plan shown to the
 * operator is the Gateway's, never one this client assembled.
 */
export async function selectPostureGateChoice(
  host: RunDetailHost,
  runId: string,
  choice: ResourcePostureGateChoice | null,
): Promise<void> {
  const current = host._captureView(runId);
  const requestSeq = ++host._posturePreviewRequestSeq;
  if (!choice) {
    host._postureGate = postureGateWithSelection(host._postureGate, {
      choice: null,
      status: 'idle',
    });
    return;
  }
  // The Gateway only resolves a gate choice while the run is at an operator
  // wait; asking anywhere else would return a plan for a different posture
  // and read as the effect of this choice.
  if (!postureChoicesApply(host._postureStatus.state?.posture)) return;
  const gateKey = host._postureGateKey;
  host._postureGate = postureGateWithSelection(host._postureGate, {
    choice,
    status: 'loading',
  });
  try {
    const plan = await gateway.request<RuntimePosturePreviewResult>(
      Methods.RUNTIME_POSTURE_PREVIEW,
      { runId, gateChoice: choice },
    );
    // Guarded on the run and on the exact gate: a response that lands after
    // the operator moved on must not repopulate cleared state.
    if (!current() || !previewStillCurrent(host, requestSeq, runId, gateKey)) return;
    host._postureGate = postureGateWithSelection(host._postureGate, {
      choice,
      status: 'ready',
      plan,
    });
  } catch (err) {
    if (!current() || !previewStillCurrent(host, requestSeq, runId, gateKey)) return;
    host._postureGate = postureGateWithSelection(host._postureGate, {
      choice,
      status: 'error',
      message: `Posture preview failed: ${(err as Error).message}`,
    });
  }
}

/**
 * The baseline must be built from the choice that is actually forwarded, not
 * the one still selected. When forwarding withholds a retained choice, the
 * Gateway reconciles under the run's own policy, and a baseline carrying the
 * retained choice rejects that record as another choice's and reports pending
 * forever.
 */
export function postureTransitionObservation(
  host: RunDetailHost,
  forwardedChoice: ResourcePostureGateChoice | null,
): PostureTransitionObservation {
  return postureTransitionBaseline(host._postureStatus.state, forwardedChoice);
}

/**
 * Adopt the apply outcome only once it is demonstrably this resolution's.
 * Reconciliation is asynchronous, so the resolve response usually still
 * carries the previous transition; showing that would report an old rejection
 * as the answer to what the operator just did. The posture status refresh
 * below supplies the real one when it lands.
 */
export function adoptResolvedPostureTransition(
  host: RunDetailHost,
  run: Run,
  observation: PostureTransitionObservation,
): void {
  const immediate = correlatedPostureTransition(
    observation,
    postureTransitionsOf(run.resourcePosture),
  );
  if (immediate && isTerminalPostureOutcome(immediate.outcome)) {
    host._postureGate = postureGateWithAdoptedTransition(
      host._postureGate,
      immediate,
      postureTransitionAttributed(observation, immediate),
    );
    host._postureStatusKey = '';
    void refreshPostureStatus(host, run.id);
    return;
  }
  // Reconciliation is asynchronous, so the resolve response usually carries
  // the previous transition or one still in progress. Observe until the
  // Gateway records a terminal outcome for THIS resolution.
  void observePostureTransition(host, run.id, observation);
}

/**
 * Poll `runtime.posture.status` until the Gateway records a terminal outcome
 * for this resolution, bounded.
 *
 * `in-progress` is not an answer: adopting it would report a reconciliation
 * that can still fail as the operator's result. On timeout the gate reports
 * the wait rather than the last thing seen, because "still reconciling" is the
 * truthful state and a stale record is not.
 */
async function observePostureTransition(
  host: RunDetailHost,
  runId: string,
  observation: PostureTransitionObservation,
): Promise<void> {
  const current = host._captureView(runId);
  for (let attempt = 0; attempt < POSTURE_TRANSITION_POLL_LIMIT; attempt += 1) {
    if (!current()) return;
    // One read per attempt. Clearing `_postureStatusKey` here let the refresh
    // in `updated()` fire a second, concurrent read whose sequence number
    // invalidated this loop's own request, doubling the RPCs and burning an
    // attempt. The key is only cleared once the wait is over.
    await refreshPostureStatus(host, runId);
    if (!current()) return;
    const observed = correlatedPostureTransition(
      observation,
      postureTransitionsOf(host._postureStatus.state),
    );
    if (observed && isTerminalPostureOutcome(observed.outcome)) {
      host._postureGate = postureGateWithAdoptedTransition(
        host._postureGate,
        observed,
        postureTransitionAttributed(observation, observed),
      );
      // The run record moved on; let the normal refresh path pick it up again.
      host._postureStatusKey = '';
      return;
    }
    host._postureGate = { ...host._postureGate, reconciliationPending: true };
    await new Promise((resolve) => setTimeout(resolve, POSTURE_TRANSITION_POLL_INTERVAL_MS));
  }
  if (!current()) return;
  // Bounded and honest: say the Gateway has not finished rather than showing
  // an outcome that is not this resolution's.
  host._postureGate = { ...host._postureGate, reconciliationPending: true };
}
