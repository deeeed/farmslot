import * as Haptics from 'expo-haptics';
import { type useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  evidenceAttestationAvailable,
  improvementApplyOutcome,
  type ImprovementApplyResult,
  isValidEvidenceAttestationReason,
  Methods,
  resourcePostureTransitionBaseline,
  type Run,
  RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS,
  type RunDecision,
  slotPickerViewModel,
} from '@farmslot/protocol';

import { type useGateCriterionDrafts } from '../../hooks/useGateCriterionDrafts';
import { type useHumanGateGuard } from '../../hooks/useHumanGateGuard';
import { requestClaimUntestableOverride } from '../../lib/claim-overrides';
import { type DecisionPresentation } from '../../lib/decision-presentation';
import {
  decisionResolveRequest,
  gateActionReasons,
  roadmapRequestTarget,
  sendDecisionResolveRequest,
} from '../../lib/decision-resolve';
import { onCurrentDecisions, pendingDecisionRead } from '../../lib/decision-resolve-freshness';
import { showConfirm, toast } from '../../lib/feedback';
import { requestAnotherReviewRound } from '../../lib/review-budget';
import { assertNativeDecisionReady, assertNativeRunReady } from '../../lib/run-collections';
import {
  canResolveWithPostureChoice,
  postureChoiceForResolve,
  postureResolveBlock,
  runPostureGateForContext,
  type RunPostureGateState,
} from '../../lib/run-posture-gate';
import { type useConnectionStore } from '../../store/connection';
import { type useReviewPublication } from '../workspace-shared/use-review-publication';

import { deriveDecisionDockState, evaluateDecisionActions } from './decision-dock-model';
import { type DecisionDetail } from './decision-workspace-model';
import { type useDecisionPostureGate } from './use-decision-posture-gate';

type ConnectionClient = ReturnType<typeof useConnectionStore.getState>['client'];
type RouterInstance = ReturnType<typeof useRouter>;
type HumanGateGuardResult = ReturnType<typeof useHumanGateGuard>;
type GateCriterionDraftsResult = ReturnType<typeof useGateCriterionDrafts>;
type ReviewPublicationResult = ReturnType<typeof useReviewPublication>;
type DecisionPostureResult = ReturnType<typeof useDecisionPostureGate>;

export interface UseDecisionActionsInput {
  client: ConnectionClient;
  router: RouterInstance;
  embedded: boolean;
  resolvedDecisionId: string;
  sourceRunId: string | null;
  sourceRun: Run | null;
  decision: DecisionDetail | null;
  decisionWithRunContext: DecisionDetail | null;
  presentation: DecisionPresentation | null;
  outputReviewDecisionId: string | undefined;
  outputEvidenceModel: EvidenceReviewModel | null | undefined;
  humanGate: HumanGateGuardResult;
  draftState: GateCriterionDraftsResult;
  reviewPublication: ReviewPublicationResult;
  actionsCurrent: boolean;
  captureCurrent: () => () => boolean;
  setError: (error: string | null) => void;
  postureGate: RunPostureGateState;
  postureAvailability: DecisionPostureResult['postureAvailability'];
  gateKey: string;
  runPostureState: DecisionPostureResult['runPostureState'];
  pollPostureTransition: DecisionPostureResult['pollPostureTransition'];
}

/** Whether both are still what the gateway holds; says so when they are not. */
function decisionStillCurrent(decision: DecisionDetail, sourceRun: Run | null): boolean {
  try {
    assertNativeDecisionReady(decision.id);
    if (sourceRun) assertNativeRunReady(sourceRun.id, sourceRun);
    return true;
  } catch (failure) {
    toast.error(
      'Decision is not current',
      failure instanceof Error ? failure.message : String(failure),
    );
    return false;
  }
}

export function useDecisionActions({
  client,
  router,
  embedded,
  resolvedDecisionId,
  sourceRunId,
  sourceRun,
  decision,
  decisionWithRunContext,
  presentation,
  outputReviewDecisionId,
  outputEvidenceModel,
  humanGate,
  draftState,
  reviewPublication,
  actionsCurrent,
  captureCurrent,
  setError,
  postureGate,
  postureAvailability,
  gateKey,
  runPostureState,
  pollPostureTransition,
}: UseDecisionActionsInput) {
  const [selectedSlot, setSelectedSlot] = useState<{ decisionId: string; slotId: string } | null>(
    null,
  );
  const [acceptingGateId, setAcceptingGateId] = useState<string | null>(null);

  const slotPicker = useMemo(
    () =>
      decision?.payload?.kind === 'slot_picker'
        ? slotPickerViewModel(
            decision.payload,
            selectedSlot?.decisionId === decision.id ? selectedSlot.slotId : null,
          )
        : null,
    [decision, selectedSlot],
  );

  const withheldActions = useMemo(
    () =>
      new Map(
        (humanGate?.actions ?? []).flatMap((action) =>
          action.disabledReason ? [[action.id, action.disabledReason] as const] : [],
        ),
      ),
    [humanGate],
  );
  const withheldActionsRef = useRef(withheldActions);
  withheldActionsRef.current = withheldActions;

  const markOutputClaimUntestable = useCallback(
    async (claimId: string, reason: string) => {
      const gate = sourceRun?.decisions.find(
        ({ id }) => id === (outputReviewDecisionId ?? resolvedDecisionId),
      );
      if (!client || !sourceRun || !gate || !outputEvidenceModel) return;
      try {
        assertNativeRunReady(sourceRun.id, sourceRun);
        await requestClaimUntestableOverride(
          client,
          sourceRun.id,
          gate,
          outputEvidenceModel,
          claimId,
          reason,
        );
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [client, outputEvidenceModel, outputReviewDecisionId, resolvedDecisionId, setError, sourceRun],
  );

  /** The gate's blocker actions: skip a criterion, or give it one more review round. */
  const gateBlockerAction = useCallback(
    async (send: (gate: RunDecision, runId: string) => Promise<unknown>) => {
      if (!client || !sourceRun || !decision) return;
      const current = captureCurrent();
      try {
        await pendingDecisionRead();
        assertNativeRunReady(sourceRun.id, sourceRun);
        assertNativeDecisionReady(decision.id);
        await send(decision, sourceRun.id);
      } catch (failure) {
        if (current()) setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [captureCurrent, client, decision, setError, sourceRun],
  );

  const requestAnotherRound = useCallback(
    (brief: string) =>
      gateBlockerAction((gate, runId) => {
        if (!client) throw new Error('Not connected to the gateway.');
        return requestAnotherReviewRound(client, runId, gate, brief);
      }),
    [client, gateBlockerAction],
  );

  const refreshPublishPackage = useCallback(
    () =>
      gateBlockerAction((gate, runId) => {
        if (!client) throw new Error('Not connected to the gateway.');
        // The gateway may first wait for a worker still finishing its turn.
        return client.request(
          Methods.RUN_REFRESH_PUBLISH_PACKAGE,
          { runId, decisionId: gate.id },
          RUN_REFRESH_PUBLISH_PACKAGE_TIMEOUT_MS,
        );
      }),
    [client, gateBlockerAction],
  );

  const resolveHeld = useCallback(
    (actionId: string, selectionData?: Record<string, unknown>, reason?: string) => {
      if (!client || !decision) return;
      const roadmap = roadmapRequestTarget(decision, actionId);
      if (roadmap) {
        router.push(roadmap.path);
        if (roadmap.notice) toast.info('Roadmap item opened', roadmap.notice);
        return;
      }
      if (!decisionStillCurrent(decision, sourceRun)) return;
      const gateReasons = gateActionReasons(
        actionId,
        draftState.attestationReason,
        evidenceAttestationAvailable(
          decision.payload?.kind === 'ready' ? decision.payload.gateReadiness : undefined,
          actionId,
        ),
      );
      if (
        (gateReasons.evidenceAttestationReason !== undefined || gateReasons.reason !== undefined) &&
        !isValidEvidenceAttestationReason(draftState.attestationReason)
      ) {
        toast.warn(
          'Written reason required',
          actionId === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION
            ? 'Explain the evidence policy attestation before approving.'
            : 'Explain why you accept these findings before publishing.',
        );
        return;
      }
      if (slotPicker && actionId === 'pick' && !slotPicker.selectedSlotId) {
        toast.warn('Choose a slot', 'Select an available candidate before using this action.');
        return;
      }
      // A choice the Gateway already refused, or one whose effect is still
      // unproven, must not be sent: the decision would be consumed and the
      // refusal repeated with nothing left to undo.
      // Re-derived here rather than trusting the effect to have run: a decision
      // that cannot carry a choice, or a run that has left the wait, must not be
      // blocked by a verdict about a choice that no longer applies to it.
      const withheld = withheldActionsRef.current.get(actionId);
      if (withheld) {
        toast.warn('Publish approval is disabled', withheld);
        return;
      }
      const gate = runPostureGateForContext(postureGate, { gateKey, ...postureAvailability });
      const postureBlock = postureResolveBlock(gate, postureAvailability);
      if (!canResolveWithPostureChoice(gate, postureAvailability)) {
        toast.warn('Resource posture', postureBlock.message);
        return;
      }
      const resourcePosture = postureChoiceForResolve(gate, postureAvailability);
      const curatedPost = decision.type === 'engine_review_posting' && actionId === 'post';
      if (curatedPost && (!reviewPublication.curation || !decisionWithRunContext?.runMeta)) {
        toast.warn('Review unavailable', 'Load the review run before posting selected findings.');
        return;
      }
      const reviewStillCurrent = curatedPost ? reviewPublication.captureCurrent() : null;
      const resolveRequest = decisionResolveRequest(
        curatedPost ? decisionWithRunContext! : decision,
        actionId,
        resourcePosture,
        curatedPost
          ? reviewPublication.selectionData
          : slotPicker && actionId === 'pick'
            ? { slotId: slotPicker.selectedSlotId }
            : selectionData,
        gateReasons.evidenceAttestationReason,
        reason ?? gateReasons.reason,
      );
      const { method } = resolveRequest;

      // Transition ids already on screen. `run.resolveDecision` returns before
      // reconciliation finishes, so the run it returns still carries the previous
      // transition; anything already in this baseline is not this resolution's
      // outcome and must never be reported as one.
      const baseline = resourcePostureTransitionBaseline(runPostureState, resourcePosture ?? null);

      const actionLabel =
        decision.actions.find((action) => action.id === actionId)?.label ?? actionId;
      showConfirm('Confirm action', `${actionLabel} for ${decision.title}?`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Send',
          onPress: onCurrentDecisions(() => {
            if (!decisionStillCurrent(decision, sourceRun)) return;
            if (reviewStillCurrent && !reviewStillCurrent()) {
              toast.warn('Review changed', 'Inspect the current review before posting.');
              return;
            }
            // The guard may have changed while the confirmation was open.
            const withheldNow = withheldActionsRef.current.get(actionId);
            if (withheldNow) {
              toast.warn('Publish approval is disabled', withheldNow);
              return;
            }
            const current = captureCurrent();
            const scope = draftState.model.scopeVersion;
            // Writes stay direct; the cached run and decisions observe their notifications.
            void draftState
              .submit({
                run: sourceRun,
                decision,
                actionId,
                reason: draftState.reasonInput,
                selectionData,
                resourcePosture,
                applied: () => {},
                fallback: () => sendDecisionResolveRequest(client, resolveRequest),
              })
              .then((result) => {
                if (!current() || scope !== draftState.model.scopeVersion) return;
                if (method === Methods.IMPROVEMENT_APPLY) {
                  const outcome = improvementApplyOutcome(result as ImprovementApplyResult);
                  if (!outcome.passed) {
                    toast.warn('Improvement remains pending', outcome.message);
                    return;
                  }
                }
                Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
                if (embedded && sourceRunId) {
                  router.replace({
                    pathname: '/workspace/run/[runId]/evidence',
                    params: { runId: sourceRunId },
                  });
                } else {
                  router.back();
                }
                // The decision is resolved either way, so navigation is not held
                // for reconciliation. Only a choice the operator actually made is
                // worth following: without one there is no outcome they asked for.
                if (resourcePosture && sourceRunId) {
                  pollPostureTransition(baseline, resourcePosture, sourceRunId);
                }
              })
              .catch((err: Error) => {
                if (current()) draftState.reportError(scope, 'Failed to resolve')(err);
              });
          }),
        },
      ]);
    },
    [
      captureCurrent,
      client,
      decision,
      decisionWithRunContext,
      draftState,
      embedded,
      gateKey,
      pollPostureTransition,
      postureAvailability,
      postureGate,
      reviewPublication,
      router,
      runPostureState,
      slotPicker,
      sourceRun,
      sourceRunId,
    ],
  );

  const resolveAction = useMemo(() => onCurrentDecisions(resolveHeld), [resolveHeld]);

  const evaluatedActions = useMemo(
    () =>
      presentation && decision
        ? evaluateDecisionActions(presentation.actions, {
            actionsCurrent,
            withheldActionIds: withheldActions,
            attestedActionId: APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
            attestationValid: isValidEvidenceAttestationReason(draftState.attestationReason),
            hasRunMeta: Boolean(decisionWithRunContext?.runMeta),
            isReviewPosting: decision.type === 'engine_review_posting',
            reviewPostBlocked:
              !reviewPublication.curation ||
              reviewPublication.disabled ||
              reviewPublication.busy ||
              reviewPublication.postBlocked,
            hasSlotPicker: Boolean(slotPicker),
            hasSelectedSlot: Boolean(slotPicker?.selectedSlotId),
          })
        : [],
    [
      actionsCurrent,
      decision,
      decisionWithRunContext?.runMeta,
      draftState.attestationReason,
      presentation,
      reviewPublication.busy,
      reviewPublication.curation,
      reviewPublication.disabled,
      reviewPublication.postBlocked,
      slotPicker,
      withheldActions,
    ],
  );

  const dockState = useMemo(
    () =>
      decision
        ? deriveDecisionDockState({
            embedded,
            resolved: Boolean(decision.resolvedAt),
            isHumanGate: Boolean(humanGate),
            isResultDecision: decision.payload?.kind === 'result-decision',
            requiresInlineSlotSelection: Boolean(slotPicker && !slotPicker.selectedSlotId),
            actions: evaluatedActions,
          })
        : ({ kind: 'hidden' } as const),
    [decision, embedded, evaluatedActions, humanGate, slotPicker],
  );

  const onDockAction = useCallback((actionId: string) => resolveAction(actionId), [resolveAction]);

  return {
    selectedSlot,
    setSelectedSlot,
    acceptingGateId,
    setAcceptingGateId,
    slotPicker,
    evaluatedActions,
    dockState,
    markOutputClaimUntestable,
    requestAnotherRound,
    refreshPublishPackage,
    resolveAction,
    onDockAction,
  };
}
