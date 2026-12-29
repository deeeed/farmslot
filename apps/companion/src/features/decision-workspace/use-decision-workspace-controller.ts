import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ScrollViewInstance, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Methods, type RunGetResult, type TaskProgressResult } from '@farmslot/protocol';
import { canActOn, resourceQuery } from '@farmslot/protocol/client-cache';
import {
  gateReviewLineageOptions,
  ReviewDispatchViewModel,
  reviewLineagesForRun,
  reviewRequestContextForRun,
} from '@farmslot/review-dispatch';

import { useGateCriterionDrafts } from '../../hooks/useGateCriterionDrafts';
import { useHumanGateGuard } from '../../hooks/useHumanGateGuard';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useRunAcceptance } from '../../hooks/useRunAcceptance';
import { currentFarmConnection } from '../../lib/connection-authority';
import { presentDecision } from '../../lib/decision-presentation';
import { decisionRunId, enrichDecisionWithRunContext } from '../../lib/decision-run-context';
import { nativeDecisionsQuery } from '../../lib/gateway-run-sync';
import { getResourceCache } from '../../lib/resource-cache';
import { readErrorMessage } from '../../lib/resource-read-status';
import { taskProgressRequestForRun } from '../../lib/task-progress';
import { supersedingResultDecisionId } from '../../lib/workspace-decisions';
import {
  type DecisionScreenLocalSearchParams,
  decisionWorkspaceRouteParams,
  targetWorkspaceRouteContextParams,
} from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';
import { useDecisionStore } from '../../store/decisions';
import { heldConnectionCurrent } from '../../store/held-connection';
import { useReviewPublication } from '../workspace-shared/use-review-publication';

import {
  type DecisionDetail,
  decisionDetailFromRun,
  type DecisionSectionKey,
  deriveDecisionWorkspaceSummary,
  deriveOutputReviewContext,
  routeParamString,
  shouldRedirectToGateWorkspace,
} from './decision-workspace-model';
import { useDecisionActions } from './use-decision-actions';
import { useDecisionArtifacts } from './use-decision-artifacts';
import { useDecisionCIContext } from './use-decision-ci-context';
import { useDecisionMediaViewers } from './use-decision-media-viewers';
import { useDecisionNavigation } from './use-decision-navigation';
import { useDecisionPostureGate } from './use-decision-posture-gate';

export interface DecisionWorkspaceScreenProps {
  embedded?: boolean;
  showReviewHistory?: boolean;
  decisionId?: string;
  runId?: string;
}

export function useDecisionWorkspaceController({
  embedded = false,
  decisionId: suppliedDecisionId,
  runId: suppliedRunId,
}: DecisionWorkspaceScreenProps) {
  const params = useLocalSearchParams<DecisionScreenLocalSearchParams>();
  const {
    id,
    decisionId,
    runId: urlRunId,
    recipeRun: routeRecipeRun,
    artifact: routeArtifactPath,
  } = params;
  const pin = useMemo(
    () => ({
      evidenceDecision: routeParamString(params.evidenceDecision).trim(),
      bundleDigest: routeParamString(params.bundleDigest).trim(),
    }),
    [params.bundleDigest, params.evidenceDecision],
  );
  const routeRunId = suppliedRunId ?? urlRunId;
  const resolvedDecisionId =
    suppliedDecisionId ?? (routeParamString(decisionId) || routeParamString(id));
  const reviewPicker = useMemo(
    () =>
      new ReviewDispatchViewModel({
        context: { allowedActions: ['request-review'], allowSequence: true },
      }),
    [resolvedDecisionId],
  );
  const insets = useSafeAreaInsets();
  const viewport = useWindowDimensions();
  const router = useRouter();
  const isFocused = useIsFocused();
  const client = useConnectionStore((s) => s.client);
  const profileId = useConnectionStore((s) => s.activeProfileId);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const storeDecision = useDecisionStore((s) =>
    s.decisions.find((d) => d.id === resolvedDecisionId),
  );
  const decisionsObservation = useDecisionStore((s) => s.observation);

  const scopeKey = JSON.stringify([resolvedDecisionId, profileId, authorityEpoch]);
  const scope = useRef({ key: scopeKey, client });
  if (scope.current.key !== scopeKey || scope.current.client !== client) {
    scope.current = { key: scopeKey, client };
  }
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const captureCurrent = useCallback(() => {
    const owner = scope.current;
    const connected = client ? currentFarmConnection(client) : () => false;
    return () => mounted.current && scope.current === owner && connected();
  }, [client]);

  const sourceRunId =
    decisionRunId(storeDecision ?? null) ?? (routeParamString(routeRunId).trim() || null);
  const sourceQuery = useMemo(
    () =>
      sourceRunId ? resourceQuery<RunGetResult>('run.get', { runId: sourceRunId }) : undefined,
    [sourceRunId],
  );
  const sourceObservation = useResourceQuery(sourceQuery);
  const sourceRun = sourceObservation.data?.run ?? null;
  const progressQuery = useMemo(() => {
    const target = taskProgressRequestForRun(sourceRun);
    return target ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, target) : undefined;
  }, [sourceRun?.id, sourceRun?.slotId, sourceRun?.reviewWorkspace?.workspaceId]);
  const progressObservation = useResourceQuery(progressQuery);
  const taskProgress = progressObservation.data?.structured ?? null;
  const progressReadError = readErrorMessage(progressObservation, heldConnectionCurrent());
  const taskProgressError = progressReadError
    ? `Task progress unavailable: ${progressReadError}`
    : null;

  const sourceDecision = sourceRun?.decisions.find((item) => item.id === resolvedDecisionId);
  const decision = useMemo<DecisionDetail | null>(
    () =>
      sourceRun && sourceDecision
        ? decisionDetailFromRun(sourceRun, sourceDecision)
        : (storeDecision ?? null),
    [sourceRun, sourceDecision, storeDecision],
  );
  const actionsCurrent =
    // A live reread keeps the held data usable, so the dock does not flash on every fleet change.
    canActOn(decisionsObservation, client?.connectionState === 'connected') &&
    (!sourceRunId || canActOn(sourceObservation, client?.connectionState === 'connected'));

  const [actionError, setError] = useState<string | null>(null);
  const error =
    actionError ??
    readErrorMessage(sourceObservation, heldConnectionCurrent()) ??
    progressReadError ??
    readErrorMessage(decisionsObservation, heldConnectionCurrent()) ??
    (decisionsObservation.status === 'ready' &&
    (!sourceRunId || sourceObservation.status === 'ready') &&
    !decision
      ? 'Decision is no longer pending.'
      : null);

  useEffect(() => {
    // ADR-063 Amendment 5: a gate lists its lineages; rows preselect their runner's latest
    // available one in WARM.
    const lineageOptions = gateReviewLineageOptions(sourceRun, resolvedDecisionId);
    reviewPicker.setContext({
      ...reviewPicker.context,
      reviewLineages: reviewLineagesForRun(sourceRun),
      reviewContext: lineageOptions ? undefined : reviewRequestContextForRun(sourceRun),
      lineageOptions,
    });
  }, [resolvedDecisionId, reviewPicker, sourceRun]);

  useEffect(() => {
    setError(null);
  }, [scopeKey]);

  const scrollRef = useRef<ScrollViewInstance>(null);
  const sectionOffsetsRef = useRef<Partial<Record<DecisionSectionKey, number>>>({});
  const requestedArtifactPath = routeParamString(routeArtifactPath).trim();

  const refreshDecision = useCallback(() => {
    const cache = getResourceCache();
    if (!cache) return;
    setError(null);
    const current = captureCurrent();
    void Promise.all([
      cache.retry(nativeDecisionsQuery),
      ...(sourceQuery ? [cache.retry(sourceQuery)] : []),
      ...(progressQuery ? [cache.retry(progressQuery)] : []),
    ]).catch((failure: unknown) => {
      if (current()) setError(failure instanceof Error ? failure.message : String(failure));
    });
  }, [sourceQuery, progressQuery, captureCurrent]);

  const decisionWithRunContext = useMemo(
    () => enrichDecisionWithRunContext(decision, sourceRun),
    [decision, sourceRun],
  );
  const reviewPublication = useReviewPublication(sourceRun, decision);
  const presentation = useMemo(
    () => (decisionWithRunContext ? presentDecision(decisionWithRunContext) : null),
    [decisionWithRunContext],
  );
  const ciContext = useDecisionCIContext(
    decisionWithRunContext,
    presentation?.prNumber ?? null,
    sourceRun?.project ?? presentation?.project ?? null,
    presentation?.repo ?? null,
  );
  const decisionRouteContext = useMemo(
    () => decisionWorkspaceRouteParams(presentation?.kind),
    [presentation?.kind],
  );
  const diffRouteContext = useMemo(
    () => targetWorkspaceRouteContextParams('diff', decisionRouteContext.decisionKind),
    [decisionRouteContext.decisionKind],
  );

  // The gate review's publish guard applies here too: this tab sends the same actions.
  const humanGate = useHumanGateGuard(client, sourceRun, decision);
  const draftState = useGateCriterionDrafts({
    runId: sourceRunId,
    decision,
    acceptance: humanGate?.acceptance,
    client,
  });

  const supersedingResultId = supersedingResultDecisionId(decision, sourceRun);
  useEffect(() => {
    if (supersedingResultId) router.setParams({ decisionId: supersedingResultId });
  }, [router, supersedingResultId]);

  useEffect(() => {
    if (!shouldRedirectToGateWorkspace(embedded, sourceRunId, presentation?.kind)) return;
    router.replace({
      pathname: '/workspace/run/[runId]/gate',
      params: {
        runId: sourceRunId!,
        decisionId: resolvedDecisionId,
        ...decisionWorkspaceRouteParams(presentation!.kind),
      },
    });
  }, [embedded, presentation, resolvedDecisionId, router, sourceRunId]);

  // A held run's output review carries the evidence and overrides shown under its result decision.
  const { outputReviewDecision, outputReviewPayload } = useMemo(
    () => deriveOutputReviewContext(decision, sourceRun),
    [decision, sourceRun],
  );
  const outputAcceptance = useRunAcceptance(client, outputReviewPayload ? sourceRun : null, {
    reportSnapshot: outputReviewPayload,
    decisionId: outputReviewPayload ? outputReviewDecision?.id : undefined,
  });
  const reviewBudget =
    decision?.payload?.kind === 'ready' ? decision.payload.reviewRoundBudget : null;

  const posture = useDecisionPostureGate({
    client,
    sourceRunId,
    sourceRunUpdatedAt: sourceRun?.updatedAt ?? '',
    resolvedDecisionId,
    hasRunMeta: Boolean(decision?.runMeta),
  });

  const checkedEvidenceModel =
    humanGate?.acceptance.evidenceModel ?? outputAcceptance.evidenceModel;
  const evidenceAcceptance =
    humanGate?.acceptance ?? (outputReviewPayload ? outputAcceptance : null);

  const artifacts = useDecisionArtifacts({
    sourceRunId,
    gatewayUrl,
    presentation,
    checkedEvidenceModel,
  });

  const media = useDecisionMediaViewers({
    scopeKey,
    captureCurrent,
    sourceRun,
    decision,
    presentation,
    gatewayUrl,
    artifactAuthHeaders,
    checkedEvidenceModel,
    outputEvidenceModel: outputAcceptance.evidenceModel,
    recipeFallbackPairs: artifacts.recipeFallbackPairs,
    actionsCurrent,
  });

  const actions = useDecisionActions({
    client,
    router,
    embedded,
    resolvedDecisionId,
    sourceRunId,
    sourceRun,
    decision,
    decisionWithRunContext,
    presentation,
    outputReviewDecisionId: outputReviewDecision?.id,
    outputEvidenceModel: outputAcceptance.evidenceModel,
    humanGate,
    draftState,
    reviewPublication,
    actionsCurrent,
    captureCurrent,
    setError,
    postureGate: posture.postureGate,
    postureAvailability: posture.postureAvailability,
    gateKey: posture.gateKey,
    runPostureState: posture.runPostureState,
    pollPostureTransition: posture.pollPostureTransition,
  });

  const summary = useMemo(
    () =>
      decision && presentation
        ? deriveDecisionWorkspaceSummary({
            decision,
            presentation,
            sourceRun,
            taskProgress,
            recipeArtifactCount: artifacts.recipeArtifactCount,
            routeRecipeRun,
            requestedArtifactPath,
            diffArtifactPath: artifacts.diffArtifact?.path,
          })
        : null,
    [
      artifacts.diffArtifact?.path,
      artifacts.recipeArtifactCount,
      decision,
      presentation,
      requestedArtifactPath,
      routeRecipeRun,
      sourceRun,
      taskProgress,
    ],
  );

  const navigation = useDecisionNavigation({
    router,
    scrollRef,
    sectionOffsetsRef,
    decision,
    decisionWithRunContext,
    presentation,
    sourceRun,
    sourceRunId,
    outputReviewDecisionId: outputReviewDecision?.id,
    outputAcceptance,
    decisionRouteContext,
    diffRouteContext,
    pin,
    routeRecipeRun,
    workspaceRecipeRunId: summary?.workspaceRecipeRunId ?? null,
    requestedArtifactPath,
    focusedArtifactPath: summary?.focusedArtifactPath ?? null,
    diffArtifact: artifacts.diffArtifact,
    diffAvailable: summary?.diffAvailable ?? false,
    recipeAvailable: summary?.recipeAvailable,
    primaryPair: artifacts.primaryPair,
    primaryPairIsRecipeFallback: artifacts.primaryPairIsRecipeFallback,
    priorityCompareRecipeRunId: artifacts.priorityCompareRecipeRunId,
    visualReviewSource: artifacts.visualReviewSource,
    openVisualArtifact: media.openVisualArtifact,
  });

  const readStatusObservations = useMemo(
    () => [
      { observation: decisionsObservation, label: 'decisions' },
      ...(sourceRunId ? [{ observation: sourceObservation, label: 'run' }] : []),
      ...(progressQuery ? [{ observation: progressObservation, label: 'task progress' }] : []),
    ],
    [decisionsObservation, progressObservation, progressQuery, sourceObservation, sourceRunId],
  );

  const canRetryTaskProgress = Boolean(taskProgressRequestForRun(sourceRun));

  return {
    insets,
    viewport,
    isFocused,
    gatewayUrl,
    artifactAuthHeaders,
    scrollRef,
    sourceRun,
    sourceRunId,
    decision,
    decisionWithRunContext,
    presentation,
    reviewPicker,
    reviewPublication,
    reviewBudget,
    ciContext,
    humanGate,
    draftState,
    outputReviewPayload,
    outputAcceptance,
    evidenceAcceptance,
    canRetryTaskProgress,
    actionsCurrent,
    error,
    taskProgressError,
    requestedArtifactPath,
    decisionRouteContext,
    readStatusObservations,
    artifacts,
    posture,
    media,
    actions,
    summary,
    navigation,
    refreshDecision,
  };
}
