import { useRouter } from 'expo-router';
import React from 'react';
import { ScrollView, Text, View } from 'react-native';

import {
  type CIDecisionCheckView,
  type Run,
  type TaskProgressStructured,
} from '@farmslot/protocol';
import { taskProgressPercent } from '@farmslot/review-dispatch';

import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { diffArtifactCandidate } from '../../../lib/diff';
import { taskProgressTitle } from '../../../lib/task-progress';
import {
  recipeWorkspaceScopeLabel,
  targetWorkspaceRouteContextParams,
} from '../../../lib/workspace-navigation';
import {
  type DecisionRouteContext,
  deriveDecisionDiffValue,
  type FallbackTaskProgressSummary,
  shortId,
} from '../decision-workspace-model';
import {
  buildDecisionCompareFilesHref,
  buildDecisionEvidenceFilesHref,
  buildDecisionFamilyHref,
  buildDecisionPRHref,
  buildDecisionRecipeFilesHref,
  buildDecisionRunEvidenceHref,
  buildDecisionSiblingHref,
  buildDecisionSlotWorkspaceHref,
  buildDecisionTerminalHref,
} from '../decision-workspace-routes';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { DecisionCIContextCard } from './DecisionCIContextCard';
import { DecisionCockpitAction, DecisionCockpitTile } from './DecisionCockpitPrimitives';

export interface DecisionWorkspaceCockpitProps {
  ci?: CIDecisionCheckView | null;
  ciBusy?: boolean;
  ciError?: string | null;
  onRefreshCI?: () => void;
  onOpenCILink?: (url: string) => void;
  compact?: boolean;
  presentation: DecisionPresentation;
  currentDecisionId: string;
  readyDecisionId: string | null;
  reviewDecisionId: string | null;
  retroDecisionId: string | null;
  diffPath?: string;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  diffAvailable: boolean;
  visualPairCount: number;
  compareArtifactPath: string | null;
  compareRecipeRunId: string;
  focusedArtifactPath: string | null;
  workspaceRecipeRunId: string;
  activeTaskProgress: TaskProgressStructured | null;
  fallbackTaskProgress: FallbackTaskProgressSummary | null;
  sourceRun: Run | null;
  decisionRouteContext: DecisionRouteContext;
  onJumpSignals: () => void;
  onJumpEvidence: () => void;
  onJumpReports: () => void;
  onJumpProgress: () => void;
  onJumpTerminal: () => void;
  onJumpActions: () => void;
}

export const DecisionWorkspaceCockpit = React.memo(function DecisionWorkspaceCockpit({
  ci,
  ciBusy,
  ciError,
  onRefreshCI,
  onOpenCILink,
  compact,
  presentation,
  currentDecisionId,
  readyDecisionId,
  reviewDecisionId,
  retroDecisionId,
  diffPath,
  recipeArtifactCount,
  recipeAvailable,
  diffAvailable,
  visualPairCount,
  compareArtifactPath,
  compareRecipeRunId,
  focusedArtifactPath,
  workspaceRecipeRunId,
  activeTaskProgress,
  fallbackTaskProgress,
  sourceRun,
  decisionRouteContext,
  onJumpSignals,
  onJumpEvidence,
  onJumpReports,
  onJumpProgress,
  onJumpTerminal,
  onJumpActions,
}: DecisionWorkspaceCockpitProps) {
  const router = useRouter();
  if (!presentation.runId && !ci) return null;

  const diffRouteContext = targetWorkspaceRouteContextParams(
    'diff',
    decisionRouteContext.decisionKind,
  );
  const diffValue = deriveDecisionDiffValue({
    diffStat: presentation.diffStat,
    diffPath,
    diffAvailable,
    fallbackSlotId: presentation.slotId,
  });
  const hasTerminal = Boolean(presentation.terminalSlotId);
  const progressValue = activeTaskProgress
    ? `${Math.round(taskProgressPercent(activeTaskProgress))}%`
    : fallbackTaskProgress?.percent != null
      ? `${Math.round(fallbackTaskProgress.percent)}%`
      : fallbackTaskProgress
        ? 'live'
        : '-';
  const progressMeta =
    activeTaskProgress && sourceRun
      ? taskProgressTitle(sourceRun, activeTaskProgress)
      : fallbackTaskProgress
        ? fallbackTaskProgress.meta
        : 'No progress';
  const recipeScopeLabel = recipeWorkspaceScopeLabel(workspaceRecipeRunId);
  const evidenceHint = `${visualPairCount} pair${visualPairCount === 1 ? '' : 's'} · ${diffValue}`;
  const gateHint = `${presentation.artifactManifest.length} file${
    presentation.artifactManifest.length === 1 ? '' : 's'
  } · ${diffValue}`;

  const focusedArtifactIsDiff = Boolean(
    focusedArtifactPath && diffArtifactCandidate([{ path: focusedArtifactPath }]),
  );

  const openDecisionArtifacts = () =>
    router.push(
      buildDecisionEvidenceFilesHref({
        runId: presentation.runId!,
        decisionRouteContext,
        artifactPath: focusedArtifactPath,
      }),
    );
  const openCompareArtifacts = () =>
    router.push(
      buildDecisionCompareFilesHref({
        runId: presentation.runId!,
        decisionRouteContext,
        recipeRunId: compareRecipeRunId,
        artifactPath: compareArtifactPath,
      }),
    );
  const openRecipeArtifacts = () => {
    if (recipeAvailable === false) return;
    router.push(
      buildDecisionRecipeFilesHref({
        runId: presentation.runId!,
        decisionRouteContext,
        workspaceRecipeRunId,
        artifactPath: focusedArtifactPath,
      }),
    );
  };
  const openDiff = () => {
    if (!diffAvailable && presentation.slotId) {
      router.push({
        pathname: '/workspace/slot/[slotId]/diff',
        params: { slotId: presentation.slotId, ...diffRouteContext },
      });
      return;
    }
    router.push({
      pathname: '/workspace/run/[runId]/diff',
      params: {
        runId: presentation.runId!,
        ...diffRouteContext,
        ...(focusedArtifactIsDiff && focusedArtifactPath
          ? { path: focusedArtifactPath }
          : diffPath
            ? { path: diffPath }
            : {}),
        recipeRun: workspaceRecipeRunId,
      },
    });
  };
  const openSlot = () => {
    if (!presentation.slotId) return;
    router.push(
      buildDecisionSlotWorkspaceHref({
        slotId: presentation.slotId,
        runId: presentation.runId!,
        decisionRouteContext,
        workspaceRecipeRunId,
        artifactPath: focusedArtifactPath,
      }),
    );
  };
  const openPR = () => {
    if (!presentation.prNumber) return;
    router.push(
      buildDecisionPRHref({
        prNumber: presentation.prNumber,
        repo: presentation.repo,
        decisionRouteContext,
      }),
    );
  };
  const openDecision = (decisionId: string | null) => {
    if (!decisionId) return;
    router.push(
      buildDecisionSiblingHref({
        decisionId,
        readyDecisionId,
        retroDecisionId,
        runId: presentation.runId!,
        workspaceRecipeRunId,
        artifactPath: focusedArtifactPath,
      }),
    );
  };

  return (
    <View style={styles.workspaceCockpitPanel}>
      {ci ? (
        <DecisionCIContextCard
          ci={ci}
          ciBusy={ciBusy}
          ciError={ciError}
          onRefreshCI={onRefreshCI}
          onOpenCILink={onOpenCILink}
        />
      ) : null}
      <View style={[styles.workspaceCockpitHeader, compact && styles.hidden]}>
        <View style={styles.workspaceCockpitTitleBlock}>
          <Text style={styles.workspaceCockpitTitle}>
            {presentation.kind === 'retrospective'
              ? 'Retro cockpit'
              : presentation.kind === 'ready'
                ? 'Ready cockpit'
                : 'Review cockpit'}
          </Text>
          <Text style={styles.workspaceCockpitMeta} numberOfLines={1}>
            {presentation.ticketOrPr ?? presentation.runId} · {presentation.kindLabel}
          </Text>
        </View>
        <DecisionCockpitAction
          label="Terminal"
          onPress={() => {
            if (!presentation.terminalSlotId) return;
            router.push(
              buildDecisionTerminalHref({
                slotId: presentation.terminalSlotId,
                runId: presentation.runId!,
                decisionRouteContext,
                recipeRunId: workspaceRecipeRunId,
                artifactPath: focusedArtifactPath,
              }),
            );
          }}
          disabled={!hasTerminal}
          primary
        />
      </View>
      <ScrollView
        style={compact ? styles.hidden : undefined}
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.workspaceCockpitRail}
      >
        <DecisionCockpitTile
          label="Signals"
          value={String(presentation.highlights.length)}
          hint={presentation.kindLabel}
          onPress={onJumpSignals}
          disabled={presentation.highlights.length === 0}
        />
        <DecisionCockpitTile
          label="Evidence section"
          value={String(presentation.artifactManifest.length)}
          hint={evidenceHint}
          onPress={onJumpEvidence}
          disabled={presentation.artifactManifest.length === 0}
        />
        <DecisionCockpitTile
          label="Ready gate"
          value={
            readyDecisionId ? (readyDecisionId === currentDecisionId ? 'current' : 'open') : '-'
          }
          hint={readyDecisionId ? gateHint : undefined}
          onPress={() => openDecision(readyDecisionId)}
          disabled={!readyDecisionId || readyDecisionId === currentDecisionId}
        />
        <DecisionCockpitTile
          label="Review gate"
          value={
            reviewDecisionId ? (reviewDecisionId === currentDecisionId ? 'current' : 'open') : '-'
          }
          hint={reviewDecisionId ? gateHint : undefined}
          onPress={() => openDecision(reviewDecisionId)}
          disabled={!reviewDecisionId || reviewDecisionId === currentDecisionId}
        />
        <DecisionCockpitTile
          label="Retro gate"
          value={
            retroDecisionId ? (retroDecisionId === currentDecisionId ? 'current' : 'open') : '-'
          }
          hint={retroDecisionId ? gateHint : undefined}
          onPress={() => openDecision(retroDecisionId)}
          disabled={!retroDecisionId || retroDecisionId === currentDecisionId}
        />
        <DecisionCockpitTile
          label="PR"
          value={presentation.prNumber ? `#${presentation.prNumber}` : '-'}
          onPress={openPR}
          disabled={!presentation.prNumber}
        />
        <DecisionCockpitTile
          label="Slot"
          value={presentation.slotId ?? '-'}
          onPress={openSlot}
          disabled={!presentation.slotId}
        />
        <DecisionCockpitTile
          label="Progress"
          value={progressValue}
          onPress={onJumpProgress}
          disabled={!activeTaskProgress && !fallbackTaskProgress}
          hint={progressMeta}
        />
        <DecisionCockpitTile
          label="Before→After"
          value={String(visualPairCount)}
          hint={diffValue}
          onPress={openCompareArtifacts}
          disabled={visualPairCount === 0}
        />
        <DecisionCockpitTile
          label="Diff view"
          value={diffValue}
          onPress={openDiff}
          disabled={!diffAvailable && !presentation.slotId}
        />
        <DecisionCockpitTile
          label="Report section"
          value={String(presentation.textSections.length)}
          onPress={onJumpReports}
          disabled={presentation.textSections.length === 0}
        />
        <DecisionCockpitTile
          label="Action section"
          value={String(presentation.actions.length)}
          onPress={onJumpActions}
          disabled={presentation.actions.length === 0}
        />
        <DecisionCockpitTile
          label="Artifact files"
          value={String(presentation.artifactManifest.length)}
          onPress={openDecisionArtifacts}
        />
        <DecisionCockpitTile
          label="Recipe files"
          value={
            recipeArtifactCount === null
              ? 'loading'
              : recipeAvailable
                ? String(recipeArtifactCount)
                : '-'
          }
          hint={recipeAvailable ? `${recipeScopeLabel} recipe scope` : undefined}
          onPress={openRecipeArtifacts}
          disabled={recipeAvailable === false}
        />
        <DecisionCockpitTile
          label="Terminal section"
          value={hasTerminal ? 'ready' : '-'}
          onPress={onJumpTerminal}
          disabled={!hasTerminal}
        />
        <DecisionCockpitTile
          label="Family"
          value={presentation.familyId ? shortId(presentation.familyId) : '-'}
          onPress={() =>
            router.push(
              buildDecisionFamilyHref({
                familyId: presentation.familyId!,
                runId: presentation.runId!,
                project: sourceRun?.project ?? presentation.project,
                kind: presentation.kind,
                decisionRouteContext,
                workspaceRecipeRunId,
                artifactPath: focusedArtifactPath,
              }),
            )
          }
          disabled={!presentation.familyId}
        />
        <DecisionCockpitTile
          label="Run"
          value={shortId(presentation.runId)}
          onPress={() =>
            router.push(
              buildDecisionRunEvidenceHref({
                runId: presentation.runId!,
                decisionRouteContext,
                workspaceRecipeRunId,
                artifactPath: focusedArtifactPath,
              }),
            )
          }
        />
      </ScrollView>
    </View>
  );
});
