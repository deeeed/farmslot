import { Stack } from 'expo-router';
import { Text, View } from 'react-native';
import Animated from 'react-native-reanimated';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { HUMAN_GATE_DECISION_TYPE } from '../../lib/gate-review';
import { baseStyles } from '../../lib/theme';
import { GateReviewEntryCard } from '../gate-review/components/gate-review-panels';
import { GateReviewSkeleton } from '../gate-review/components/GateReviewSkeleton';
import { VisualReviewEntryCard } from '../visual-review/components/VisualReviewEntryCard';

import { DecisionActionsSection } from './components/DecisionActionsSection';
import { DecisionBeforeAfterPriorityPanel } from './components/DecisionBeforeAfterPriorityPanel';
import { DecisionEvidenceSection } from './components/DecisionEvidenceSection';
import { DecisionFocusedArtifactCard } from './components/DecisionFocusedArtifactCard';
import { DecisionHeaderCard } from './components/DecisionHeaderCard';
import { DecisionModals } from './components/DecisionModals';
import { DecisionRecipeEvidenceSection } from './components/DecisionRecipeEvidenceSection';
import { DecisionReportsAndOutputSection } from './components/DecisionReportsAndOutputSection';
import { DecisionSignalsAndCriteriaSection } from './components/DecisionSignalsAndCriteriaSection';
import { DecisionStickyDock } from './components/DecisionStickyDock';
import { DecisionWorkspaceCockpit } from './components/DecisionWorkspaceCockpit';
import { decisionWorkspaceStyles as styles } from './styles/decision-workspace.styles';
import { decisionScreenTitle } from './decision-workspace-model';
import {
  type DecisionWorkspaceScreenProps,
  useDecisionWorkspaceController,
} from './use-decision-workspace-controller';

export default function DecisionDetailScreen({
  embedded = false,
  showReviewHistory = true,
  decisionId: suppliedDecisionId,
  runId: suppliedRunId,
}: DecisionWorkspaceScreenProps) {
  const controller = useDecisionWorkspaceController({
    embedded,
    showReviewHistory,
    decisionId: suppliedDecisionId,
    runId: suppliedRunId,
  });

  const { decision, presentation, summary, artifacts, posture, media, actions, navigation } =
    controller;

  if (!decision || !presentation || !summary) {
    return (
      <View
        style={[baseStyles.container, styles.center, { paddingBottom: controller.insets.bottom }]}
      >
        <GateReviewSkeleton
          error={controller.error ?? undefined}
          retry={controller.refreshDecision}
        />
      </View>
    );
  }

  return (
    <View style={baseStyles.container}>
      <ResourceReadStatus observations={controller.readStatusObservations} />
      {!embedded ? (
        <Stack.Screen options={{ title: decisionScreenTitle(presentation.kind) }} />
      ) : null}
      <Animated.ScrollView
        testID="companion-screen-decision-workspace"
        collapsable={false}
        ref={controller.scrollRef}
        style={baseStyles.container}
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingBottom:
              styles.scrollContent.paddingBottom +
              (actions.dockState.kind === 'hidden' ? controller.insets.bottom : 0),
          },
        ]}
      >
        <DecisionHeaderCard
          decision={decision}
          presentation={presentation}
          sourceRun={controller.sourceRun}
          embedded={embedded}
        />

        {decision.type === HUMAN_GATE_DECISION_TYPE &&
        !decision.resolvedAt &&
        controller.sourceRunId ? (
          <GateReviewEntryCard
            testID="companion-decision-open-gate-review"
            onOpen={navigation.openGateReview}
          />
        ) : null}

        {!embedded && controller.requestedArtifactPath ? (
          <DecisionFocusedArtifactCard
            artifactPath={controller.requestedArtifactPath}
            runId={presentation.runId}
            slotId={presentation.terminalSlotId}
            familyId={presentation.familyId}
            prNumber={presentation.prNumber}
            recipeAvailable={summary.recipeAvailable}
            recipeRunId={summary.workspaceRecipeRunId}
            contextLabel={
              presentation.kind === 'retrospective' ? 'retro context' : 'review context'
            }
            comparePairCount={artifacts.priorityPairs.length}
            {...navigation.focusedArtifactHandlers}
          />
        ) : null}

        {!embedded && artifacts.primaryPair ? (
          <DecisionBeforeAfterPriorityPanel
            pair={artifacts.primaryPair}
            pairCount={artifacts.priorityPairs.length}
            kindLabel={presentation.kindLabel}
            recipeFallback={artifacts.primaryPairIsRecipeFallback}
            authHeaders={controller.artifactAuthHeaders}
            artifactCount={presentation.artifactManifest.length}
            recipeArtifactCount={artifacts.recipeArtifactCount}
            recipeAvailable={summary.recipeAvailable}
            diffValue={summary.decisionDiffValue}
            slotId={presentation.terminalSlotId}
            familyId={presentation.familyId}
            prNumber={presentation.prNumber}
            {...navigation.beforeAfterHandlers}
          />
        ) : null}

        {!embedded || controller.ciContext.view ? (
          <DecisionWorkspaceCockpit
            ci={controller.ciContext.view}
            ciBusy={controller.ciContext.busy}
            ciError={controller.ciContext.error}
            onRefreshCI={controller.ciContext.refresh}
            onOpenCILink={controller.ciContext.openLink}
            compact={embedded}
            presentation={presentation}
            currentDecisionId={decision.id}
            readyDecisionId={summary.readyDecisionId}
            reviewDecisionId={summary.reviewDecisionId}
            retroDecisionId={summary.retroDecisionId}
            diffPath={artifacts.diffArtifact?.path}
            recipeArtifactCount={artifacts.recipeArtifactCount}
            recipeAvailable={summary.recipeAvailable}
            diffAvailable={summary.diffAvailable}
            visualPairCount={artifacts.priorityPairs.length}
            compareArtifactPath={artifacts.primaryPair?.after.path ?? null}
            compareRecipeRunId={artifacts.priorityCompareRecipeRunId}
            focusedArtifactPath={summary.focusedArtifactPath}
            workspaceRecipeRunId={
              summary.workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM
            }
            activeTaskProgress={summary.activeTaskProgress}
            fallbackTaskProgress={summary.fallbackTaskProgress}
            sourceRun={controller.sourceRun}
            decisionRouteContext={controller.decisionRouteContext}
            {...navigation.jumpHandlers}
          />
        ) : null}

        {controller.error ? <Text style={styles.errorText}>{controller.error}</Text> : null}
        {artifacts.recipeAvailabilityError ? (
          <Text style={styles.errorText}>{artifacts.recipeAvailabilityError}</Text>
        ) : null}

        {!embedded && presentation.runId && artifacts.visualReviewSource ? (
          <VisualReviewEntryCard onOpen={navigation.openVisualReview} />
        ) : null}

        <DecisionSignalsAndCriteriaSection
          embedded={embedded}
          showReviewHistory={showReviewHistory}
          sourceRun={controller.sourceRun}
          presentation={presentation}
          activeTaskProgress={summary.activeTaskProgress}
          fallbackTaskProgress={summary.fallbackTaskProgress}
          taskProgressError={controller.taskProgressError}
          diffPath={artifacts.diffArtifact?.path}
          compareArtifactPath={artifacts.primaryPair?.after.path}
          compareRecipeRunId={artifacts.priorityCompareRecipeRunId}
          decisionRouteContext={controller.decisionRouteContext}
          onLayoutProgress={navigation.sectionLayoutHandlers.progress}
          onLayoutSignals={navigation.sectionLayoutHandlers.signals}
        />

        {!embedded && presentation.artifactManifest.length > 0 && presentation.runId ? (
          <DecisionEvidenceSection
            runId={presentation.runId}
            gatewayUrl={controller.gatewayUrl}
            artifacts={presentation.artifactManifest}
            pairs={artifacts.pairs}
            authHeaders={controller.artifactAuthHeaders}
            actionsCurrent={controller.actionsCurrent}
            canRetryTaskProgress={controller.canRetryTaskProgress}
            humanGate={controller.humanGate}
            outputAcceptance={controller.outputAcceptance}
            evidenceAcceptance={controller.evidenceAcceptance}
            loadingDocument={media.loadingDocument}
            onFocusClaim={navigation.focusEvidenceClaimOffset}
            onOpenRecordedEvidence={media.openRecordedEvidence}
            onOpenVisual={media.openVisualArtifact}
            onAnnotateVisual={media.annotator.openAnnotator}
            onOpenDocument={media.openDocumentArtifact}
            onOpenDiff={navigation.openDiffArtifact}
            onOpenArtifactWorkspace={navigation.openArtifactWorkspaceForDecision}
            onLayoutEvidence={navigation.sectionLayoutHandlers.evidence}
          />
        ) : null}

        {!embedded && presentation.runId && artifacts.recipeRuns.length > 0 ? (
          <DecisionRecipeEvidenceSection
            runId={presentation.runId}
            recipeArtifactCount={artifacts.recipeArtifactCount}
            recipeAvailable={summary.recipeAvailable}
            previewArtifacts={artifacts.recipePreviewArtifacts}
            primaryPair={artifacts.recipeVisualPairs[0] ?? null}
            authHeaders={controller.artifactAuthHeaders}
            gatewayUrl={controller.gatewayUrl}
            onOpenRecipeArtifacts={navigation.openRecipeArtifacts}
            onOpenRecipeArtifact={navigation.openRecipeArtifact}
          />
        ) : null}

        <DecisionReportsAndOutputSection
          embedded={embedded}
          viewportHeight={controller.viewport.height}
          presentation={presentation}
          actionsCurrent={controller.actionsCurrent}
          canRetryTaskProgress={controller.canRetryTaskProgress}
          outputReviewPayload={controller.outputReviewPayload}
          outputAcceptance={controller.outputAcceptance}
          outputReport={media.outputReport}
          onMarkOutputClaimUntestable={actions.markOutputClaimUntestable}
          onOpenOutputAcceptanceEvidence={navigation.openOutputAcceptanceEvidence}
          onOpenReportSection={media.openReportSection}
          onOpenTerminalSection={navigation.openTerminalSection}
          onLayoutReports={navigation.sectionLayoutHandlers.reports}
          onLayoutTerminal={navigation.sectionLayoutHandlers.terminal}
        />

        <DecisionActionsSection
          embedded={embedded}
          decision={decision}
          hasRunMeta={Boolean(controller.decisionWithRunContext?.runMeta)}
          sourceRun={controller.sourceRun}
          sourceRunId={controller.sourceRunId}
          actionsCurrent={controller.actionsCurrent}
          reviewBudget={controller.reviewBudget}
          reviewPublication={controller.reviewPublication}
          reviewPicker={controller.reviewPicker}
          postureGate={posture.postureGate}
          postureAvailability={posture.postureAvailability}
          onSelectPostureChoice={posture.selectPostureChoice}
          slotPicker={actions.slotPicker}
          onSelectSlot={actions.setSelectedSlot}
          humanGate={controller.humanGate}
          draftState={controller.draftState}
          acceptingGateId={actions.acceptingGateId}
          onAcceptingGateIdChange={actions.setAcceptingGateId}
          evaluatedActions={actions.evaluatedActions}
          onOpenAskCopilot={navigation.openAskCopilot}
          onFocusGateClaim={navigation.focusGateClaim}
          onRequestAnotherRound={actions.requestAnotherRound}
          onRefreshPublishPackage={actions.refreshPublishPackage}
          onResolveAction={actions.resolveAction}
          onLayoutActions={navigation.sectionLayoutHandlers.actions}
        />

        <DecisionModals
          isFocused={controller.isFocused}
          sourceRunId={controller.sourceRunId}
          actionsCurrent={controller.actionsCurrent}
          artifactAuthHeaders={controller.artifactAuthHeaders}
          viewerUri={media.viewerUri}
          viewerItems={media.viewerItems}
          viewerIndex={media.viewerIndex}
          canShowViewer={media.canShowViewer}
          onCloseViewer={media.closeViewer}
          annotator={media.annotator}
          documentViewer={media.documentViewer}
          onCloseDocumentViewer={media.closeDocumentViewer}
          outputReport={media.outputReport}
          outputAcceptance={controller.outputAcceptance}
          onOpenOutputReportEvidence={navigation.openOutputReportEvidence}
          onOpenOutputReportArtifact={navigation.openOutputReportArtifact}
        />
      </Animated.ScrollView>
      <DecisionStickyDock
        state={actions.dockState}
        bottomInset={controller.insets.bottom}
        onAction={actions.onDockAction}
        onJumpToActions={navigation.jumpHandlers.onJumpActions}
      />
    </View>
  );
}
