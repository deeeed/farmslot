import React, { useMemo } from 'react';
import { type LayoutChangeEvent, Pressable, Text, View } from 'react-native';

import {
  APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION,
  liveGateParkView,
  type ResourcePostureGateChoice,
  type ReviewRoundBudget,
  reviewRoundBudgetLabel,
  type Run,
  type slotPickerViewModel,
} from '@farmslot/protocol';
import { resultDecisionView, type ReviewDispatchViewModel } from '@farmslot/review-dispatch';

import { ResultDecisionPanel } from '../../../components/ResultDecisionPanel';
import { type useGateCriterionDrafts } from '../../../hooks/useGateCriterionDrafts';
import { type useHumanGateGuard } from '../../../hooks/useHumanGateGuard';
import { type RunPostureGateState } from '../../../lib/run-posture-gate';
import { GateActions } from '../../gate-review/components/gate-review-panels';
import { GateBlockers } from '../../gate-review/components/GateBlockers';
import { PlanningChoices } from '../../planning/PlanningControls';
import { ReviewPublicationPanel } from '../../workspace-shared/ReviewPublication';
import { type useReviewPublication } from '../../workspace-shared/use-review-publication';
import { type evaluateDecisionActions } from '../decision-dock-model';
import { type DecisionDetail } from '../decision-workspace-model';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';
import { type useDecisionPostureGate } from '../use-decision-posture-gate';

import { DecisionInlineActionList } from './DecisionStickyDock';
import {
  ResourcePostureGatePanel,
  ResourcePostureWithheldNotice,
  RunGateParkNotice,
} from './ResourcePostureGatePanel';

type HumanGateGuardResult = ReturnType<typeof useHumanGateGuard>;
type GateCriterionDraftsResult = ReturnType<typeof useGateCriterionDrafts>;
type ReviewPublicationResult = ReturnType<typeof useReviewPublication>;
type SlotPickerView = ReturnType<typeof slotPickerViewModel>;
type EvaluatedActions = ReturnType<typeof evaluateDecisionActions>;
type DecisionPostureAvailability = ReturnType<typeof useDecisionPostureGate>['postureAvailability'];

export interface DecisionActionsSectionProps {
  embedded: boolean;
  decision: DecisionDetail;
  hasRunMeta: boolean;
  sourceRun: Run | null;
  sourceRunId: string | null;
  actionsCurrent: boolean;
  reviewBudget: ReviewRoundBudget | null | undefined;
  reviewPublication: ReviewPublicationResult;
  reviewPicker: ReviewDispatchViewModel;
  postureGate: RunPostureGateState;
  postureAvailability: DecisionPostureAvailability;
  onSelectPostureChoice: (choice: ResourcePostureGateChoice) => void;
  slotPicker: SlotPickerView | null;
  onSelectSlot: (selection: { decisionId: string; slotId: string }) => void;
  humanGate: HumanGateGuardResult;
  draftState: GateCriterionDraftsResult;
  acceptingGateId: string | null;
  onAcceptingGateIdChange: (id: string | null) => void;
  evaluatedActions: EvaluatedActions;
  onOpenAskCopilot: () => void;
  onFocusGateClaim: (claimId: string) => void;
  onRequestAnotherRound: (brief: string) => Promise<void>;
  onRefreshPublishPackage: () => Promise<void>;
  onResolveAction: (
    actionId: string,
    selectionData?: Record<string, unknown>,
    reason?: string,
  ) => void;
  onLayoutActions: (event: LayoutChangeEvent) => void;
}

export const DecisionActionsSection = React.memo(function DecisionActionsSection({
  embedded,
  decision,
  hasRunMeta,
  sourceRun,
  sourceRunId,
  actionsCurrent,
  reviewBudget,
  reviewPublication,
  reviewPicker,
  postureGate,
  postureAvailability,
  onSelectPostureChoice,
  slotPicker,
  onSelectSlot,
  humanGate,
  draftState,
  acceptingGateId,
  onAcceptingGateIdChange,
  evaluatedActions,
  onOpenAskCopilot,
  onFocusGateClaim,
  onRequestAnotherRound,
  onRefreshPublishPackage,
  onResolveAction,
  onLayoutActions,
}: DecisionActionsSectionProps) {
  const slotPickerOptions = useMemo(
    () =>
      slotPicker
        ? slotPicker.candidates.map((candidate) => ({
            value: candidate.slotId,
            label: `${candidate.slotId}\n${candidate.branch || 'default branch'} · ${candidate.machine} · ${candidate.lifecycle} · score ${candidate.score}`,
          }))
        : [],
    [slotPicker],
  );

  const humanGateActions = useMemo(
    () =>
      humanGate
        ? humanGate.actions.map((action) =>
            action.id === APPROVE_PUBLISH_EVIDENCE_ATTESTED_ACTION && !hasRunMeta
              ? { ...action, disabledReason: 'Run context is unavailable.' }
              : action,
          )
        : [],
    [hasRunMeta, humanGate],
  );

  const gateParkView = useMemo(() => (sourceRun ? liveGateParkView(sourceRun) : null), [sourceRun]);

  const resultView = useMemo(
    () =>
      decision.payload?.kind === 'result-decision'
        ? resultDecisionView({ id: decision.id, payload: decision.payload })
        : null,
    [decision.id, decision.payload],
  );

  return (
    <View style={styles.section} onLayout={onLayoutActions}>
      <Text style={styles.sectionTitle}>Evidence-reviewed actions</Text>
      {reviewBudget ? (
        <Text style={styles.safetyText} testID="companion-review-round-budget">
          {reviewRoundBudgetLabel(reviewBudget)}
          {reviewBudget.diagnosis ? `\n${reviewBudget.diagnosis}` : ''}
        </Text>
      ) : null}
      {reviewPublication.curation ? <ReviewPublicationPanel {...reviewPublication} /> : null}
      <View style={styles.safetyCard}>
        <Text style={styles.safetyTitle}>Resolve only from full context</Text>
        <Text style={styles.safetyText}>
          {embedded
            ? 'Use the Evidence, Diff, Timeline, and Files tabs for supporting context before sending a response.'
            : 'Mobile gate shortcuts route here first. Review the summary, criteria, visual evidence, reports, artifacts, and terminal context above before sending a response.'}
        </Text>
      </View>
      <Pressable
        testID="decision-ask-copilot"
        accessibilityRole="button"
        style={styles.askCopilotButton}
        onPress={onOpenAskCopilot}
      >
        <Text style={styles.askCopilotButtonText}>Ask Co-Pilot</Text>
      </Pressable>
      {decision.resolvedAt ? null : (
        <ResourcePostureGatePanel
          gate={postureGate}
          availability={postureAvailability}
          disabled={!actionsCurrent || !sourceRunId}
          onSelect={onSelectPostureChoice}
        />
      )}
      {decision.resolvedAt ? null : (
        <ResourcePostureWithheldNotice gate={postureGate} availability={postureAvailability} />
      )}
      {decision.resolvedAt ? null : <RunGateParkNotice view={gateParkView} />}
      {decision.resolvedAt || !slotPicker ? null : (
        <View>
          <PlanningChoices
            label="Candidate slot"
            testID="companion-decision-slot-picker"
            options={slotPickerOptions}
            value={slotPicker.selectedSlotId ?? ''}
            disabled={!actionsCurrent}
            onChange={(slotId) => onSelectSlot({ decisionId: decision.id, slotId })}
          />
          {slotPicker.candidates.length === 0 ? (
            <Text style={styles.safetyText}>
              No available candidates. Wait for a slot or abort.
            </Text>
          ) : null}
          {slotPicker.unavailableCount > 0 ? (
            <Text style={styles.safetyText}>
              {slotPicker.unavailableCount} busy or disabled slot(s) cannot be selected.
            </Text>
          ) : null}
        </View>
      )}
      {decision.resolvedAt ? (
        <View style={styles.resolvedDecisionCard}>
          <Text style={styles.safetyTitle}>Already resolved</Text>
          <Text style={styles.safetyText}>
            Action: {decision.resolvedAction ?? 'resolved'} ·{' '}
            {new Date(decision.resolvedAt).toLocaleString()}
          </Text>
        </View>
      ) : (
        <>
          {humanGate ? (
            <>
              <GateBlockers
                run={sourceRun}
                decision={decision}
                actions={humanGate.actions}
                evidenceModel={humanGate.acceptance.evidenceModel}
                reviewer={humanGate.acceptance.reviewer}
                busy={!actionsCurrent}
                reviewPicker={reviewPicker}
                onRequestReview={(reviewRequest) =>
                  onResolveAction('request-review', { reviewRequest })
                }
                onReviewEvidence={onFocusGateClaim}
                acceptingFindings={acceptingGateId === decision.id}
                onAcceptFindingsChange={(accepting) =>
                  onAcceptingGateIdChange(accepting ? decision.id : null)
                }
                onAnotherRound={onRequestAnotherRound}
              />
              <GateActions
                inlineBlockers
                run={sourceRun}
                loading={humanGate.acceptance.loading}
                decision={decision}
                actions={humanGateActions}
                disabled={!actionsCurrent}
                reviewDisabled={reviewBudget?.remaining === 0}
                sendingActionId={draftState.model.submissionActionId}
                reviewPicker={reviewPicker}
                claims={humanGate.acceptance.evidenceModel?.claims}
                judgmentRows={humanGate.acceptance.evidenceModel?.judgmentRows(
                  humanGate.acceptance.reviewer,
                )}
                onRecordVisualReview={
                  actionsCurrent && humanGate.acceptance.commandsReady
                    ? humanGate.acceptance.recordVisualReview
                    : undefined
                }
                onRefreshPackage={onRefreshPublishPackage}
                pendingVisualClaimIds={humanGate.acceptance.evidenceModel?.pendingVisualClaimIds}
                readiness={
                  decision.payload?.kind === 'ready' ? decision.payload.gateReadiness : undefined
                }
                onFocusClaim={onFocusGateClaim}
                drafts={draftState.actions}
                criterionDrafts={decision.resolvedAt ? [] : draftState.model.entries}
                attestationReason={draftState.reasonInput}
                onAttestationReason={draftState.setReason}
                onResolve={(action, selection) => onResolveAction(action.id, selection)}
                acceptingFindings={acceptingGateId === decision.id}
                onAcceptFindings={() => onAcceptingGateIdChange(decision.id)}
              />
            </>
          ) : resultView ? (
            <ResultDecisionPanel
              view={resultView}
              disabled={!actionsCurrent}
              onAction={(actionId, reason) => onResolveAction(actionId, undefined, reason)}
            />
          ) : (
            <DecisionInlineActionList
              actions={evaluatedActions}
              actionsCurrent={actionsCurrent}
              reviewBudgetRemaining={reviewBudget?.remaining}
              reviewPicker={reviewPicker}
              onResolve={(actionId, selection) => onResolveAction(actionId, selection)}
            />
          )}
        </>
      )}
      <View
        testID="companion-screen-decision-workspace-end"
        accessible
        collapsable={false}
        accessibilityLabel="End of Decision workspace"
        style={styles.captureEndMarker}
      />
    </View>
  );
});
