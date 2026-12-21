import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  Methods,
  RESOURCE_POSTURE_TRANSITION_POLL_LIMIT,
  type ResourcePostureGateChoice,
  type resourcePostureTransitionBaseline,
  type RuntimePosturePreviewResult,
  type RuntimePostureStatusResult,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useRunResourcePosture } from '../../hooks/useRunResourcePosture';
import { toast } from '../../lib/feedback';
import { isGatewayBackgroundPauseError } from '../../lib/recoverable-errors';
import { readStored } from '../../lib/resource-cache';
import {
  initialRunPostureGateState,
  observePostureTransition,
  postureApplyAlert,
  postureGateKey,
  runPostureGateApplied,
  runPostureGateForContext,
  runPostureGatePreviewFailed,
  runPostureGatePreviewLoaded,
  runPostureGateSelect,
  type RunPostureGateState,
} from '../../lib/run-posture-gate';
import { type useConnectionStore } from '../../store/connection';

/** The shared poll bound; the interval is this client's own pacing. */
const POSTURE_APPLY_POLL_ATTEMPTS = RESOURCE_POSTURE_TRANSITION_POLL_LIMIT;
const POSTURE_APPLY_POLL_DELAY_MS = 600;

type ConnectionClient = ReturnType<typeof useConnectionStore.getState>['client'];

export interface UseDecisionPostureGateInput {
  client: ConnectionClient;
  sourceRunId: string | null;
  sourceRunUpdatedAt: string;
  resolvedDecisionId: string;
  hasRunMeta: boolean;
}

export function useDecisionPostureGate({
  client,
  sourceRunId,
  sourceRunUpdatedAt,
  resolvedDecisionId,
  hasRunMeta,
}: UseDecisionPostureGateInput) {
  // ADR-054 gate choices. The posture comes from `runtime.posture.status` and the
  // effect of a choice from `runtime.posture.preview`; nothing on this screen
  // resolves retention policy of its own.
  const { posture: runPostureStatus } = useRunResourcePosture(
    client,
    sourceRunId,
    sourceRunUpdatedAt,
  );
  const runPosture = runPostureStatus.state?.posture;

  // Only `run.resolveDecision` carries a typed `resourcePosture`. A decision
  // reached through the route or `context.runId` alone resolves through
  // `decision.resolve`, which has nowhere to put a choice, so the choices must
  // not be offered for it.
  const postureAvailability = useMemo(
    () => ({ canForwardChoice: hasRunMeta, runPosture }),
    [hasRunMeta, runPosture],
  );
  // Availability as of right now, for async handlers whose closure captured it
  // at request time. A response is only current if the run is still at the wait
  // the operator was answering.
  const postureAvailabilityRef = useRef(postureAvailability);
  useEffect(() => {
    postureAvailabilityRef.current = postureAvailability;
  }, [postureAvailability]);

  const [postureGate, setPostureGate] = useState(initialRunPostureGateState);
  // Mirrors the gate state synchronously. Deriving the next state from the
  // rendered value made two taps in one frame share a request id, so the first
  // choice's preview passed the staleness guard and rendered under the second.
  const postureGateRef = useRef(postureGate);
  const applyPostureGate = useCallback(
    (update: (current: RunPostureGateState) => RunPostureGateState) => {
      const next = update(postureGateRef.current);
      postureGateRef.current = next;
      setPostureGate(next);
      return next;
    },
    [],
  );

  const gateKey = postureGateKey(sourceRunId, resolvedDecisionId);
  useEffect(() => {
    // A plan is only true of the gate it was requested for and only while the
    // Gateway is still at that wait. Rebinding on both drops a preview in flight
    // for a decision the operator left, and clears a previewed rejection that
    // would otherwise keep blocking every action after the choices stop applying.
    applyPostureGate((current) =>
      runPostureGateForContext(current, { gateKey, ...postureAvailability }),
    );
  }, [applyPostureGate, gateKey, postureAvailability]);

  const selectPostureChoice = useCallback(
    (choice: ResourcePostureGateChoice) => {
      if (!client || !sourceRunId) return;
      const next = applyPostureGate((current) =>
        runPostureGateSelect(current, choice, postureAvailability),
      );
      if (!next.choice) return;
      const { gateKey: requestedGateKey, requestId } = next;
      client
        .request<RuntimePosturePreviewResult>(Methods.RUNTIME_POSTURE_PREVIEW, {
          runId: sourceRunId,
          gateChoice: next.choice,
        })
        .then((plan) => {
          applyPostureGate((current) =>
            runPostureGatePreviewLoaded(current, {
              gateKey: requestedGateKey,
              requestId,
              ...postureAvailabilityRef.current,
              plan,
            }),
          );
        })
        .catch((err: Error) => {
          applyPostureGate((current) =>
            runPostureGatePreviewFailed(current, {
              gateKey: requestedGateKey,
              requestId,
              ...postureAvailabilityRef.current,
              message: `Posture preview failed: ${err.message}`,
            }),
          );
        });
    },
    [applyPostureGate, client, postureAvailability, sourceRunId],
  );

  const pollPostureTransition = useCallback(
    (
      baseline: ReturnType<typeof resourcePostureTransitionBaseline>,
      resourcePosture: ResourcePostureGateChoice,
      runId: string,
    ) => {
      void observePostureTransition(
        baseline,
        async () => {
          const status = await readStored<RuntimePostureStatusResult>(
            resourceQuery<RuntimePostureStatusResult>(Methods.RUNTIME_POSTURE_STATUS, {
              runId,
            }),
          );
          return status.state;
        },
        {
          attempts: POSTURE_APPLY_POLL_ATTEMPTS,
          delayMs: POSTURE_APPLY_POLL_DELAY_MS,
          // Backgrounding the app right after resolving pauses gateway
          // requests. That is routine, not an unknown outcome, so the
          // wait rides it out instead of alarming the operator.
          isTransient: isGatewayBackgroundPauseError,
        },
      ).then((observation) => {
        if (observation.status === 'observed') {
          applyPostureGate((current) => runPostureGateApplied(current, observation.transition));
        }
        const alert = postureApplyAlert(observation, resourcePosture);
        if (alert) toast.warn(alert.title, alert.message);
      });
    },
    [applyPostureGate],
  );

  return {
    runPostureState: runPostureStatus.state,
    postureAvailability,
    postureGate,
    gateKey,
    selectPostureChoice,
    pollPostureTransition,
  };
}
