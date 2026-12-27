import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { createEvidenceReviewModel, runEvidencePending } from '@farmslot/adapter-sdk/evidence';
import {
  extractRunArtifactManifest,
  isTerminalRunStatus,
  Methods,
  type RecipeRunArtifactGroup,
  reviewChainForRun,
  runHasTrimmedDetail,
  type RunStep,
  type TaskProgressResult,
  viewTextField,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';
import {
  humanGateBlockingReason,
  pendingOutputReview,
  runResultsSummary,
  runTerminalView,
} from '@farmslot/review-dispatch';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { RunPipelineFull } from '../../components/RunPipeline';
import { TaskAcceptancePanel } from '../../components/TaskAcceptancePanel';
import { TaskProgressPanel } from '../../components/TaskProgressPanel';
import { useViewChoice } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useRunOutputReport } from '../../hooks/useRunOutputReport';
import { useRunResourcePosture } from '../../hooks/useRunResourcePosture';
import {
  type ArtifactManifestEntry,
  artifactsForRecipeRun,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  resolveRecipeRunSelection,
} from '../../lib/artifact-url';
import { currentFarmConnection } from '../../lib/connection-authority';
import {
  buildCompanionRunCopilotDraft,
  companionCopilotWorkspaceKey,
  copilotHandoffRoute,
} from '../../lib/copilot-handoff';
import { diffArtifactCandidate } from '../../lib/diff';
import { showConfirm } from '../../lib/feedback';
import { gateReviewHref } from '../../lib/gate-review';
import { prRepoFromWorkspaceSource } from '../../lib/pr-links';
import { getResourceCache } from '../../lib/resource-cache';
import { readErrorMessage } from '../../lib/resource-read-status';
import {
  archiveCompanionRun,
  canArchiveCompanionRun,
  runArchiveConfirmationCopy,
} from '../../lib/run-archive';
import { assertNativeRunReady, retryNativeRuns } from '../../lib/run-collections';
import { runWorkspaceDiffValue, selectSlotCompareTarget } from '../../lib/slot-workspace';
import {
  effectiveTaskProgressForRun,
  fallbackTaskProgressSummary,
  isWorkerProgressActive,
  taskProgressRequestForRun,
} from '../../lib/task-progress';
import { baseStyles } from '../../lib/theme';
import { recordVisualClaimReview } from '../../lib/visual-claim-review';
import { buildFailedStepDiagnosticDraft } from '../../lib/workspace-copilot';
import { workspaceDecisionKind } from '../../lib/workspace-decisions';
import {
  artifactFilterParamForArtifactPath,
  artifactFilterParamForWorkspaceNav,
  decisionWorkspaceRouteParams,
  familySectionRouteContextParams,
  recipeWorkspaceParam,
  shouldPreserveArtifactForRecipeContext,
  targetWorkspaceForArtifactRoute,
  targetWorkspaceRouteContextParams,
  workspaceRouteContextParams,
} from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';
import { heldConnectionCurrent, useHeldConnection } from '../../store/held-connection';
import { useWatchlistStore } from '../../store/watchlist';
import { isRunInWatchlist } from '../../store/watchlist-model';
import DecisionDetailScreen from '../decision-workspace/DecisionWorkspaceScreen';
import { GateReviewEntryCard } from '../gate-review/components/gate-review-panels';
import { SourceStatusSection } from '../sources/SourceStatusSection';
import { CancelledRunSlotRelease } from '../workspace-shared/CancelledRunSlotRelease';
import { useReviewPackageTab } from '../workspace-shared/review-package-tabs';
import { ReviewPublication } from '../workspace-shared/ReviewPublication';

import { InteractiveOperatorPacketsPanel } from './components/InteractiveOperatorPacketsPanel';
import { ReviewHistoryPanel } from './components/ReviewHistoryPanel';
import {
  decisionPresentationForRun,
  DecisionSummaryCard,
  MetricItem,
  PipelineStepCard,
  routeParamString,
  RunFocusedArtifactCard,
  RunReviewWorkspaceSummary,
} from './components/run-detail-panels';
import { RunDetailHeaderCard } from './components/RunDetailHeaderCard';
import { RunDetailModals } from './components/RunDetailModals';
import { RunDetailSkeleton } from './components/RunDetailSkeleton';
import { RunMetadataSection } from './components/RunMetadataSection';
import { RunResultsCard } from './components/RunResultsCard';
import { RunVisualProofPanel } from './components/RunVisualProofPanel';
import { runDetailStyles as styles } from './styles/run-detail.styles';
import { retryRunDetailReads, runDetailReadObservations } from './run-detail-reads';
import {
  assertRunEvidenceReady,
  isPinnedHistoricalEvidence,
  resolvePinnedRunEvidenceDisplay,
  resolvePinnedWorkspaceGateDecisions,
  resolveRunEvidencePin,
  runAcceptanceEvidenceHref,
  runEvidenceQuery,
} from './run-evidence';
import { selectCompanionVisualEvidence } from './run-visual-proof';
import { useCancelledRunSlotRelease } from './use-cancelled-run-slot-release';
import { useRunDetailRun } from './use-run-detail-run';
import { useRunLiveCaptureAnnotator } from './use-run-live-capture-annotator';

const emptyRecipeRuns: RecipeRunArtifactGroup[] = [];

export default function RunDetailScreen() {
  const {
    id,
    runId,
    recipeRun,
    artifact,
    workspace,
    decisionKind,
    evidenceDecision,
    bundleDigest,
  } = useLocalSearchParams<{
    id?: string | string[];
    runId?: string | string[];
    recipeRun?: string | string[];
    artifact?: string | string[];
    workspace?: string | string[];
    decisionKind?: string | string[];
    evidenceDecision?: string | string[];
    bundleDigest?: string | string[];
  }>();
  const resolvedRunId = routeParamString(id) || routeParamString(runId);
  // Keep explicit snapshot pins (`evidenceDecision` / `bundleDigest`) separate from Gate tab `decisionId`.
  const requestedDecisionId = routeParamString(evidenceDecision).trim() || null;
  const requestedBundleDigest = routeParamString(bundleDigest).trim() || null;
  const reviewPackageTab = useReviewPackageTab();
  const isTimelineTab = reviewPackageTab === 'timeline';
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const client = useConnectionStore((s) => s.client);
  const connectionStatus = useConnectionStore((s) => s.status);
  const heldConnected = useHeldConnection();
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const watchlistItems = useWatchlistStore((s) => s.items);
  const toggleRunWatch = useWatchlistStore((s) => s.toggleRunWatch);
  const profileId = useConnectionStore((s) => s.activeProfileId);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const requestedRecipeRunId = Array.isArray(recipeRun)
    ? (recipeRun[0] ?? null)
    : (recipeRun ?? null);
  const { runQuery, runObservation, runActionable, listObservation, fromList, run, row } =
    useRunDetailRun(resolvedRunId);
  const cancelledSlot = useCancelledRunSlotRelease(run, resolvedRunId, runActionable);
  const outputReview = useMemo(() => pendingOutputReview(run), [run]);
  const evidencePin = useMemo(
    () => resolveRunEvidencePin(run, requestedDecisionId, requestedBundleDigest),
    [run, requestedDecisionId, requestedBundleDigest],
  );
  const pinnedEvidenceParams = useMemo(() => {
    const out: Record<string, string> = {};
    const effectiveDecision =
      evidencePin.status === 'decision' ? evidencePin.decision.id : requestedDecisionId;
    const effectiveBundle =
      evidencePin.status === 'decision' || evidencePin.status === 'run-output'
        ? evidencePin.bundleDigest
        : requestedBundleDigest;
    if (effectiveDecision) {
      out.evidenceDecision = effectiveDecision;
    }
    if (effectiveBundle) out.bundleDigest = effectiveBundle;
    return out;
  }, [evidencePin, requestedBundleDigest, requestedDecisionId]);
  const recipeQuery = useMemo(
    () =>
      runEvidenceQuery(
        resolvedRunId,
        run,
        requestedRecipeRunId,
        requestedDecisionId,
        requestedBundleDigest,
      ),
    [resolvedRunId, run, requestedRecipeRunId, requestedDecisionId, requestedBundleDigest],
  );
  const recipeObservation = useResourceQuery(recipeQuery);
  const evidenceCache = getResourceCache();
  const reviewContext = useMemo(
    () => ({ resolvedRunId, requestedRecipeRunId, profileId, authorityEpoch, client, recipeQuery }),
    [resolvedRunId, requestedRecipeRunId, profileId, authorityEpoch, client, recipeQuery],
  );
  const currentReviewContext = useRef(reviewContext);
  currentReviewContext.current = reviewContext;
  const recipeRuns = recipeObservation.data?.recipeRuns ?? emptyRecipeRuns;
  const recordedEvidence = recipeObservation.data?.recordedEvidence ?? null;
  const recipeRunsLoaded = recipeObservation.data !== undefined;
  const selectedRecipeRunId =
    requestedRecipeRunId === DECISION_EVIDENCE_RECIPE_RUN_PARAM
      ? null
      : resolveRecipeRunSelection(
          recipeRuns,
          requestedRecipeRunId,
          recipeObservation.data?.selectedRecipeRunId,
        );
  const [actionError, setError] = useState<string | null>(null);
  const progressQuery = useMemo(() => {
    const target = taskProgressRequestForRun(run);
    return target ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, target) : undefined;
  }, [run?.id, run?.slotId, run?.reviewWorkspace?.workspaceId]);
  const progressObservation = useResourceQuery(progressQuery);
  const taskProgress = progressObservation.data?.structured ?? null;
  const acceptanceStatus = progressObservation.data?.acceptanceStatus ?? null;
  const acceptanceCriteria = progressObservation.data?.acceptanceCriteria ?? null;
  const progressReadError = readErrorMessage(progressObservation, heldConnectionCurrent());
  const taskProgressError = progressReadError
    ? `Task progress unavailable: ${progressReadError}`
    : null;
  const acceptanceStatusError =
    progressReadError ?? progressObservation.data?.acceptanceStatusError ?? null;
  const error =
    actionError ??
    readErrorMessage(runObservation, heldConnectionCurrent()) ??
    readErrorMessage(recipeObservation, heldConnectionCurrent()) ??
    progressReadError ??
    null;
  const [expandedStep, setExpandedStep] = useViewChoice(viewTextField('step'));
  const [replayingStepName, setReplayingStepName] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const requestedArtifactPath = Array.isArray(artifact) ? (artifact[0] ?? '') : (artifact ?? '');
  const workspaceRouteContext = useMemo(
    () =>
      workspaceRouteContextParams(
        routeParamString(workspace),
        routeParamString(decisionKind),
        'run',
      ),
    [decisionKind, workspace],
  );
  const diffRouteContext = useMemo(
    () => targetWorkspaceRouteContextParams('diff', workspaceRouteContext.decisionKind),
    [workspaceRouteContext.decisionKind],
  );
  const targetRouteContext = useCallback(
    (targetWorkspace: Parameters<typeof targetWorkspaceRouteContextParams>[0]) =>
      targetWorkspaceRouteContextParams(targetWorkspace, workspaceRouteContext.decisionKind),
    [workspaceRouteContext.decisionKind],
  );

  const evidencePending = run ? runEvidencePending(run) : false;
  const hasExplicitPin = Boolean(requestedDecisionId || requestedBundleDigest);
  const pinnedHistorical = isPinnedHistoricalEvidence(run, evidencePin);
  const pinnedDisplay = useMemo(
    () =>
      resolvePinnedRunEvidenceDisplay({
        pin: evidencePin,
        recordedEvidence,
        recipeLoaded: Boolean(recipeObservation.data),
        recipeError: recipeObservation.status === 'error',
      }),
    [evidencePin, recipeObservation.data, recipeObservation.status, recordedEvidence],
  );
  const pinnedActive = pinnedDisplay.pinnedActive;
  const pinnedUnavailableReason = pinnedDisplay.unavailableReason;
  const pinnedAwaitingReport = pinnedDisplay.awaitingReport;
  const pinnedManifest = pinnedDisplay.manifest;
  const shownManifest = useMemo<ArtifactManifestEntry[]>(() => {
    if (pinnedUnavailableReason) return [];
    if (pinnedActive) return pinnedManifest ?? [];
    return run ? extractRunArtifactManifest(run) : [];
  }, [pinnedActive, pinnedManifest, pinnedUnavailableReason, run]);
  const evidenceModel = useMemo(
    () =>
      createEvidenceReviewModel({
        context: 'run-detail',
        reportSnapshot: pinnedActive
          ? evidencePin.status === 'decision' &&
            evidencePin.decision.payload?.kind === 'output-review'
            ? evidencePin.decision.payload
            : undefined
          : outputReview?.payload,
        comparisonSnapshot: pinnedUnavailableReason
          ? undefined
          : recordedEvidence?.comparisonSnapshot,
        artifacts: shownManifest,
        criterionSourceUrl: run?.links?.find((link) => link.label === 'Jira')?.url,
        package: pinnedUnavailableReason ? undefined : recordedEvidence?.input,
        captureLinks: recordedEvidence?.captureLinks,
        contractVersion: recordedEvidence?.contractVersion,
        visualReviewAuthority: recordedEvidence?.visualReviewAuthority,
        visualReviewContext: recordedEvidence?.visualReviewContext,
        readErrors: recordedEvidence?.errors,
        evidencePending: pinnedActive ? false : evidencePending,
        artifactPrefix: recordedEvidence?.artifactPrefix,
        packagePath: recordedEvidence?.packagePath,
        ledger: acceptanceStatus,
        criteria: acceptanceCriteria ?? undefined,
        report: pinnedUnavailableReason ? undefined : recordedEvidence?.report,
      }),
    [
      acceptanceCriteria,
      acceptanceStatus,
      evidencePin,
      outputReview,
      pinnedActive,
      pinnedUnavailableReason,
      recordedEvidence,
      shownManifest,
      evidencePending,
    ],
  );
  const visualEvidence = useMemo(
    () =>
      selectCompanionVisualEvidence({
        runArtifacts: shownManifest,
        recipeRuns,
        selectedRecipeRunId,
        model: evidenceModel,
      }),
    [evidenceModel, recipeRuns, selectedRecipeRunId, shownManifest],
  );
  const visualsLoading =
    Boolean(run && runHasTrimmedDetail(run)) ||
    (!recipeRunsLoaded && recipeObservation.status === 'loading');
  const runResults = useMemo(
    () =>
      run && !pinnedHistorical && !pinnedUnavailableReason && !pinnedAwaitingReport
        ? runResultsSummary(run, extractRunArtifactManifest(run).length)
        : null,
    [pinnedAwaitingReport, pinnedHistorical, pinnedUnavailableReason, run],
  );
  const outputReport = useRunOutputReport({
    evidenceModel,
    runId: run?.id,
    gatewayUrl,
    authHeaders: artifactAuthHeaders,
    contextKey: JSON.stringify([profileId, authorityEpoch, recipeQuery?.id]),
  });
  const liveCaptureAnnotator = useRunLiveCaptureAnnotator({
    run,
    connected: connectionStatus === 'connected',
    commandsReady: connectionStatus === 'connected' && runObservation.status === 'ready',
  });
  const retryRun = useCallback(
    () =>
      retryRunDetailReads({
        fromList,
        listObservation,
        retryList: retryNativeRuns,
        retryReads: async () => {
          if (runQuery) await getResourceCache()?.retry(runQuery);
          if (recipeQuery) await getResourceCache()?.retry(recipeQuery);
          if (progressQuery) await getResourceCache()?.retry(progressQuery);
        },
      }),
    [fromList, listObservation, runQuery, recipeQuery, progressQuery],
  );

  useEffect(() => {
    setError(null);
    setReplayingStepName(null);
    setArchiving(false);
  }, [resolvedRunId, profileId, authorityEpoch]);

  const goBackOrRuns = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace('/(tabs)/runs');
  }, [router]);

  const replayStep = useCallback(
    async (stepName: string, skipPrepare?: boolean) => {
      if (!client || !run) return;
      const isCurrent = currentFarmConnection(client);
      if (!isCurrent()) return;
      setReplayingStepName(stepName);
      setError(null);
      try {
        assertNativeRunReady(run.id, run);
        await client.request(Methods.RUN_REPLAY_STEP, {
          runId: run.id,
          stepName,
          ...(skipPrepare ? { skipPrepare: true } : {}),
        });
        if (!isCurrent()) return;
      } catch (err) {
        if (isCurrent()) setError(`Failed to retry from ${stepName}: ${(err as Error).message}`);
      } finally {
        if (isCurrent()) setReplayingStepName(null);
      }
    },
    [client, run],
  );

  const confirmReplayStep = useCallback(
    (stepName: string, skipPrepare?: boolean) => {
      if (!run) return;
      showConfirm(
        skipPrepare ? 'Warm retry from here?' : 'Retry from here?',
        skipPrepare
          ? `Replay "${stepName}" and subsequent steps for ${run.ticketOrPr}, reusing the warm slot.`
          : `Replay "${stepName}" and all subsequent steps for ${run.ticketOrPr}.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: skipPrepare ? 'Warm retry' : 'Retry',
            style: 'destructive',
            onPress: () => void replayStep(stepName, skipPrepare),
          },
        ],
      );
    },
    [replayStep, run],
  );

  const archiveRun = useCallback(async () => {
    if (!client || !run || archiving) return;
    const isCurrent = currentFarmConnection(client);
    if (!isCurrent()) return;
    setArchiving(true);
    setError(null);
    try {
      assertNativeRunReady(run.id, run);
      await archiveCompanionRun(client, run.id);
      if (!isCurrent()) return;
      void retryNativeRuns().catch(() => undefined);
      goBackOrRuns();
    } catch (err) {
      if (isCurrent()) setError(`Failed to archive run: ${(err as Error).message}`);
    } finally {
      if (isCurrent()) setArchiving(false);
    }
  }, [archiving, client, goBackOrRuns, run]);

  const confirmArchiveRun = useCallback(() => {
    if (!run || archiving) return;
    const copy = runArchiveConfirmationCopy(run);
    showConfirm(copy.title, copy.message, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Archive',
        style: 'destructive',
        onPress: () => void archiveRun(),
      },
    ]);
  }, [archiveRun, archiving, run]);

  const openFailedStepDiagnosis = useCallback(
    (step: RunStep) => {
      if (!run) return;
      router.push({
        pathname: '/(tabs)/copilot',
        params: {
          draft: buildFailedStepDiagnosticDraft({
            runId: run.id,
            ticketOrPr: run.ticketOrPr,
            flowType: run.flowType,
            slotId: run.slotId,
            stepName: step.name,
            stepDetail: step.detail,
          }),
        },
      });
    },
    [router, run],
  );

  const activeTaskProgress = useMemo(
    () => effectiveTaskProgressForRun(run, taskProgress) ?? null,
    [run, taskProgress],
  );
  const pinnedGateDecisions = useMemo(
    () => resolvePinnedWorkspaceGateDecisions(run, evidencePin, hasExplicitPin),
    [run, evidencePin, hasExplicitPin],
  );
  const workspaceGates = pinnedGateDecisions.workspaceGates;
  const activeDiffValue = useMemo(
    () => (run ? runWorkspaceDiffValue(run, workspaceGates[0] ?? null) : '-'),
    [run, workspaceGates],
  );
  const selectedRecipeRun = useMemo(
    () => recipeRuns.find((group) => group.id === selectedRecipeRunId) ?? null,
    [recipeRuns, selectedRecipeRunId],
  );
  const workspaceRecipeRunId =
    requestedRecipeRunId === DECISION_EVIDENCE_RECIPE_RUN_PARAM
      ? DECISION_EVIDENCE_RECIPE_RUN_PARAM
      : selectedRecipeRunId;
  const selectedRecipeArtifactCount = selectedRecipeRun
    ? artifactsForRecipeRun(selectedRecipeRun).length
    : 0;
  const totalRecipeArtifactCount = useMemo(
    () => recipeRuns.reduce((sum, group) => sum + artifactsForRecipeRun(group).length, 0),
    [recipeRuns],
  );
  const recipeAvailable = recipeRunsLoaded ? totalRecipeArtifactCount > 0 : undefined;
  const visibleRecipeArtifactCount = recipeRunsLoaded
    ? totalRecipeArtifactCount || selectedRecipeArtifactCount
    : null;
  // ADR-054: the run carries the persisted desired policy, but only
  // `runtime.posture.status` re-merges it with what the providers are observed
  // to be doing, so the summary is never rendered from `run.resourcePosture`;
  // the panel only sizes its loading card from it.
  const { posture: runPosture } = useRunResourcePosture(
    client,
    resolvedRunId || null,
    run?.updatedAt ?? '',
  );
  const compareTarget = useMemo(
    () =>
      run
        ? selectSlotCompareTarget({
            runArtifacts: extractRunArtifactManifest(run),
            recipeRuns,
            selectedRecipeRunId,
            evidenceModel,
          })
        : null,
    [recipeRuns, run, selectedRecipeRunId, evidenceModel],
  );

  const focusedArtifactPath = requestedArtifactPath.trim() || null;
  // The terminal tile opens from the row as well: it shows before run.get lands.
  const openTerminal = () => {
    const shown = run ?? row;
    if (!shown) return;
    const terminal = runTerminalView(shown);
    if (!terminal.target || terminal.disabledReason) return;
    router.push({
      pathname: terminal.target.slotId ? '/workspace/slot/[slotId]/terminal' : '/terminal/worker',
      params: {
        ...terminal.target,
        ...targetRouteContext('terminal'),
        details: '1',
        ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
        ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
      },
    });
  };

  // Ticket edits act on the detail. The control is in the header from the first paint and
  // stays disabled until run.get is ready.
  const saveLinkedTickets = client
    ? async (linkedTicketRefs: string[]) => {
        if (!currentFarmConnection(client)())
          throw new Error('Wait for the current connection before editing tickets.');
        if (!run) throw new Error('Wait for the run to load before editing tickets.');
        assertNativeRunReady(run.id, run);
        await client.request(Methods.RUN_LINKED_TICKETS_SET, { runId: run.id, linkedTicketRefs });
      }
    : undefined;

  const watchedRunId = run?.id ?? row?.id ?? resolvedRunId;
  const isRunWatched = watchedRunId ? isRunInWatchlist(watchlistItems, watchedRunId) : false;
  const handleToggleRunWatch = useCallback(() => {
    const target = run ?? row;
    if (!target) return;
    toggleRunWatch({
      runId: target.id,
      slotId: target.slotId,
      title: target.ticketOrPr?.trim() || target.summary?.trim() || target.id,
      project: target.project,
    });
  }, [row, run, toggleRunWatch]);

  // No run.get yet: the list row paints the header card at once; the sections wait for the
  // detail. The loaded screen renders the same card, so nothing in it moves when run.get lands.
  if (!run && row) {
    return (
      <View style={baseStyles.container}>
        <Animated.ScrollView
          testID="companion-screen-run-detail"
          collapsable={false}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: styles.scrollContent.paddingBottom + insets.bottom },
          ]}
        >
          <RunDetailHeaderCard
            row={row}
            ticketsDisabled
            onSaveTickets={saveLinkedTickets}
            onOpenTerminal={openTerminal}
            watched={isRunWatched}
            onToggleWatch={handleToggleRunWatch}
          />
          <RunDetailSkeleton
            error={error ?? (heldConnected ? undefined : 'Connect to the gateway')}
            retry={() => void retryRun()}
          />
        </Animated.ScrollView>
      </View>
    );
  }

  if (!run)
    return (
      <View style={[baseStyles.container, { paddingBottom: insets.bottom }]}>
        <RunDetailSkeleton
          error={error ?? (heldConnected ? undefined : 'Connect to the gateway')}
          retry={() => void retryRun()}
        />
        <Pressable style={styles.backFallbackButton} onPress={goBackOrRuns}>
          <Text style={styles.backFallbackText}>Back to runs</Text>
        </Pressable>
      </View>
    );

  const replayAllowed =
    isTerminalRunStatus(run.status) &&
    !run.engineState?.operatorForceCompleted &&
    Boolean(client) &&
    connectionStatus === 'connected' &&
    runObservation.status === 'ready';
  const focusedArtifactIsDiff = Boolean(
    focusedArtifactPath && diffArtifactCandidate([{ path: focusedArtifactPath }]),
  );
  const recordRunVisualReview = async (
    id: string,
    verdict: Parameters<typeof recordVisualClaimReview>[4],
    reason?: string,
  ) => {
    assertNativeRunReady(run.id, run);
    assertRunEvidenceReady({
      cache: evidenceCache,
      currentCache: getResourceCache(),
      contextCurrent:
        currentReviewContext.current === reviewContext &&
        useConnectionStore.getState().client === client &&
        useConnectionStore.getState().activeProfileId === profileId &&
        useConnectionStore.getState().authorityEpoch === authorityEpoch,
      recipeQuery,
      progressQuery,
      evidence: recipeObservation.data,
    });
    await recordVisualClaimReview(client, run.id, evidenceModel, id, verdict, reason);
  };
  const openAcceptanceEvidence = (criterionId: string, path: string) => {
    if (evidencePin.status === 'unavailable') return;
    router.push(
      runAcceptanceEvidenceHref(
        run,
        criterionId,
        path,
        selectedRecipeRunId,
        requestedRecipeRunId,
        requestedDecisionId,
        requestedBundleDigest,
      ),
    );
  };
  const openRunEvidenceArtifact = (
    artifactPath?: string,
    recipeRunId?: string | null,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => {
    if (evidencePin.status === 'unavailable') return;
    const recipeRunParam =
      pinnedEvidenceParams.evidenceDecision && !recipeRunId
        ? DECISION_EVIDENCE_RECIPE_RUN_PARAM
        : (recipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM);
    if (artifactPath && diffArtifactCandidate([{ path: artifactPath }])) {
      router.push({
        pathname: '/workspace/run/[runId]/diff',
        params: {
          runId: run.id,
          ...diffRouteContext,
          path: artifactPath,
          recipeRun: recipeRunParam,
          ...pinnedEvidenceParams,
        },
      });
      return;
    }
    const targetFilter =
      filter ??
      (recipeRunParam !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
        ? artifactFilterParamForWorkspaceNav('recipe')
        : artifactPath
          ? (artifactFilterParamForArtifactPath(artifactPath) ??
            artifactFilterParamForWorkspaceNav('review'))
          : artifactFilterParamForWorkspaceNav('review'));
    router.push({
      pathname: '/workspace/run/[runId]/files',
      params: {
        runId: run.id,
        ...targetRouteContext(targetWorkspaceForArtifactRoute(recipeRunParam, targetFilter)),
        recipeRun: recipeRunParam,
        ...pinnedEvidenceParams,
        ...(targetFilter ? { filter: targetFilter } : {}),
        ...(artifactPath ? { artifact: artifactPath } : {}),
      },
    });
  };
  const openDecisionWorkspace = (decisionId: string) => {
    const targetDecision = run.decisions.find((decision) => decision.id === decisionId);
    const routeContext = decisionWorkspaceRouteParams(workspaceDecisionKind(targetDecision));
    if (['ready', 'review', 'no-change'].includes(workspaceDecisionKind(targetDecision))) {
      router.push({
        pathname: '/workspace/run/[runId]/gate',
        params: {
          runId: run.id,
          decisionId,
          ...routeContext,
          ...pinnedEvidenceParams,
          ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
          ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
        },
      });
      return;
    }
    router.push({
      pathname: '/decision/[id]',
      params: {
        id: decisionId,
        ...routeContext,
        runId: run.id,
        ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
        ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
      },
    });
  };
  const reviewPackageActiveTab = isTimelineTab ? 'timeline' : 'evidence';
  const openGate = pinnedGateDecisions.openGate;
  const standaloneDecisions = hasExplicitPin
    ? pinnedGateDecisions.retroDecision
      ? [pinnedGateDecisions.retroDecision]
      : []
    : (run.decisions ?? []).filter(
        (decision) => workspaceDecisionKind(decision) === 'retrospective',
      );

  const reviewStatus = humanGateBlockingReason(run);
  const terminal = runTerminalView(run);
  const canArchive = canArchiveCompanionRun(run, runActionable && Boolean(client));

  return (
    <View style={baseStyles.container}>
      <ResourceReadStatus
        observations={runDetailReadObservations({
          fromList,
          listObservation,
          runObservation,
          evidenceObservation: recipeObservation,
          progressObservation: progressQuery ? progressObservation : undefined,
        })}
        onRetry={() => void retryRun()}
      />
      <Animated.ScrollView
        testID="companion-screen-run-detail"
        collapsable={false}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: styles.scrollContent.paddingBottom + insets.bottom },
        ]}
      >
        <RunDetailHeaderCard
          row={run}
          ticketsDisabled={runObservation.status !== 'ready' || connectionStatus !== 'connected'}
          onSaveTickets={saveLinkedTickets}
          onOpenTerminal={openTerminal}
          watched={isRunWatched}
          onToggleWatch={handleToggleRunWatch}
          onCaptureScreen={
            liveCaptureAnnotator.canCapture && connectionStatus === 'connected'
              ? () => void liveCaptureAnnotator.captureNow()
              : undefined
          }
          capturingScreen={liveCaptureAnnotator.capturing}
          onAskCopilot={() =>
            router.push(
              copilotHandoffRoute(
                buildCompanionRunCopilotDraft(run),
                companionCopilotWorkspaceKey(useConnectionStore.getState()),
              ),
            )
          }
          onArchive={canArchive ? confirmArchiveRun : undefined}
          archiving={archiving}
        >
          {cancelledSlot ? (
            <CancelledRunSlotRelease
              hold={cancelledSlot.hold}
              replay={{
                label: cancelledSlot.replayLabel,
                disabled: !replayAllowed || Boolean(replayingStepName),
                onReplay: () => confirmReplayStep(cancelledSlot.replayStepName),
              }}
            />
          ) : null}
        </RunDetailHeaderCard>
        {liveCaptureAnnotator.unavailableReason ? (
          <View testID="companion-run-capture-error" style={styles.captureErrorRow}>
            <Text style={styles.captureErrorText}>{liveCaptureAnnotator.unavailableReason}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss screenshot error"
              onPress={liveCaptureAnnotator.dismissError}
            >
              <Text style={styles.captureErrorDismiss}>Dismiss</Text>
            </Pressable>
          </View>
        ) : null}
        {actionError ? (
          <Text testID="companion-run-action-error" style={styles.errorText}>
            {actionError}
          </Text>
        ) : null}
        {isTimelineTab ? (
          <RunMetadataSection run={run} posture={runPosture} />
        ) : pinnedUnavailableReason ? (
          <View style={styles.section} testID="companion-pinned-evidence-unavailable">
            <Text style={styles.errorText}>{pinnedUnavailableReason}</Text>
          </View>
        ) : pinnedAwaitingReport ? (
          <View style={styles.section} testID="companion-pinned-evidence-loading">
            <Text style={baseStyles.textSecondary}>Loading pinned evidence snapshot…</Text>
          </View>
        ) : (
          <RunVisualProofPanel
            evidence={visualEvidence}
            loading={visualsLoading}
            runId={run.id}
            gatewayUrl={gatewayUrl}
            authHeaders={artifactAuthHeaders}
            evidenceModel={evidenceModel}
            onOpenAll={() =>
              openRunEvidenceArtifact(
                undefined,
                null,
                artifactFilterParamForWorkspaceNav('compare'),
              )
            }
          />
        )}

        {reviewStatus ? (
          <Text accessibilityLiveRegion="polite" style={baseStyles.textSecondary}>
            {reviewStatus}
          </Text>
        ) : null}
        {openGate?.type === 'engine_review_posting' ? (
          <DecisionDetailScreen
            embedded
            showReviewHistory={false}
            decisionId={openGate.id}
            runId={run.id}
          />
        ) : openGate ? (
          <GateReviewEntryCard
            testID="companion-open-gate-review"
            onOpen={() => router.push(gateReviewHref(run.id, openGate.id))}
          />
        ) : null}

        <ReviewPublication run={run} context="saved" />
        <ReviewHistoryPanel
          run={run}
          chain={reviewChainForRun(run)}
          onOpenArtifact={(path) => openRunEvidenceArtifact(path)}
        />

        {reviewPackageActiveTab === 'evidence' && focusedArtifactPath ? (
          <RunFocusedArtifactCard
            artifactPath={focusedArtifactPath}
            recipeRunId={workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM}
            slotId={run.slotId}
            familyId={run.familyId}
            prNumber={run.prNumber}
            recipeAvailable={recipeAvailable}
            diffAvailable={activeDiffValue !== '-' || Boolean(run.slotId)}
            diffValue={activeDiffValue !== '-' ? activeDiffValue : run.slotId ? 'workspace' : '-'}
            comparePairCount={compareTarget?.pairCount ?? 0}
            detailLoaded={!runHasTrimmedDetail(run)}
            onOpenArtifact={() =>
              openRunEvidenceArtifact(
                focusedArtifactPath,
                workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
              )
            }
            onOpenFiles={() =>
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: run.id,
                  ...targetRouteContext(
                    targetWorkspaceForArtifactRoute(
                      workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                      artifactFilterParamForArtifactPath(focusedArtifactPath) ??
                        (workspaceRecipeRunId &&
                        workspaceRecipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
                          ? artifactFilterParamForWorkspaceNav('recipe')
                          : artifactFilterParamForWorkspaceNav('review')),
                    ),
                  ),
                  recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  ...pinnedEvidenceParams,
                  artifact: focusedArtifactPath,
                  filter:
                    artifactFilterParamForArtifactPath(focusedArtifactPath) ??
                    (workspaceRecipeRunId &&
                    workspaceRecipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
                      ? artifactFilterParamForWorkspaceNav('recipe')
                      : artifactFilterParamForWorkspaceNav('review')),
                },
              })
            }
            onOpenRecipe={() => {
              const recipeTarget = recipeWorkspaceParam(workspaceRecipeRunId);
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: run.id,
                  ...targetRouteContext('recipe'),
                  recipeRun: recipeTarget,
                  ...pinnedEvidenceParams,
                  filter: artifactFilterParamForWorkspaceNav('recipe'),
                  ...(shouldPreserveArtifactForRecipeContext(recipeTarget, focusedArtifactPath)
                    ? { artifact: focusedArtifactPath }
                    : {}),
                },
              });
            }}
            onOpenDiff={() =>
              !hasExplicitPin && activeDiffValue === '-' && run.slotId
                ? router.push({
                    pathname: '/workspace/slot/[slotId]/diff',
                    params: {
                      slotId: run.slotId,
                      ...diffRouteContext,
                      ...(focusedArtifactIsDiff ? { path: focusedArtifactPath } : {}),
                    },
                  })
                : router.push({
                    pathname: '/workspace/run/[runId]/diff',
                    params: {
                      runId: run.id,
                      ...diffRouteContext,
                      ...pinnedEvidenceParams,
                      ...(focusedArtifactIsDiff ? { path: focusedArtifactPath } : {}),
                      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                    },
                  })
            }
            onOpenCompare={() => {
              if (!compareTarget) return;
              openRunEvidenceArtifact(
                compareTarget.artifactPath,
                compareTarget.recipeRunId,
                artifactFilterParamForWorkspaceNav('compare'),
              );
            }}
            onOpenSlot={() => {
              if (!run.slotId) return;
              router.push({
                pathname: '/workspace/slot/[slotId]/slot',
                params: {
                  slotId: run.slotId,
                  ...targetRouteContext('slot'),
                  runId: run.id,
                  recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  artifact: focusedArtifactPath,
                },
              });
            }}
            terminalLabel={terminal.label}
            terminalDisabledReason={terminal.disabledReason}
            onOpenTerminal={openTerminal}
            onOpenFamily={() => {
              if (!run.familyId) return;
              router.push({
                pathname: '/family/[familyId]',
                params: {
                  familyId: run.familyId,
                  project: run.project,
                  ...familySectionRouteContextParams('focus', workspaceRouteContext.decisionKind),
                  runId: run.id,
                  recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                  artifact: focusedArtifactPath,
                  section: 'focus',
                },
              });
            }}
            onOpenPR={() => {
              if (!run.prNumber) return;
              const prRepo = prRepoFromWorkspaceSource(run, run.prNumber);
              router.push({
                pathname: '/(tabs)/prs',
                params: {
                  pr: String(run.prNumber),
                  ...targetRouteContext('pr'),
                  ...(prRepo ? { repo: prRepo } : {}),
                },
              });
            }}
          />
        ) : null}

        {reviewPackageActiveTab === 'evidence' &&
        !pinnedUnavailableReason &&
        !pinnedAwaitingReport &&
        runResults?.shouldRender ? (
          <RunResultsCard
            summary={runResults}
            hasReport={Boolean(run.output?.reportPath)}
            captureError={run.output?.captureError}
            loadingReport={outputReport.loading}
            onReadReport={() => void outputReport.open()}
          />
        ) : null}

        {reviewPackageActiveTab === 'evidence' &&
        !pinnedUnavailableReason &&
        !pinnedAwaitingReport ? (
          <RunReviewWorkspaceSummary
            run={run}
            reports={visualEvidence.reports}
            fileCount={shownManifest.length}
            gates={workspaceGates}
            recipeArtifactCount={visibleRecipeArtifactCount}
            recipeAvailable={recipeAvailable}
            selectedRecipeRunId={selectedRecipeRunId}
            compareTarget={compareTarget}
            onOpenDecision={openDecisionWorkspace}
            onOpenArtifacts={(artifactPath) =>
              openRunEvidenceArtifact(artifactPath, DECISION_EVIDENCE_RECIPE_RUN_PARAM)
            }
            onOpenRecipe={() => {
              const recipeTarget = recipeWorkspaceParam(workspaceRecipeRunId);
              router.push({
                pathname: '/workspace/run/[runId]/files',
                params: {
                  runId: run.id,
                  ...targetRouteContext('recipe'),
                  ...pinnedEvidenceParams,
                  recipeRun: recipeTarget,
                  filter: artifactFilterParamForWorkspaceNav('recipe'),
                  ...(shouldPreserveArtifactForRecipeContext(recipeTarget, focusedArtifactPath)
                    ? { artifact: focusedArtifactPath }
                    : {}),
                },
              });
            }}
            onOpenDiff={() =>
              !hasExplicitPin && activeDiffValue === '-' && run.slotId
                ? router.push({
                    pathname: '/workspace/slot/[slotId]/diff',
                    params: { slotId: run.slotId, ...diffRouteContext },
                  })
                : router.push({
                    pathname: '/workspace/run/[runId]/diff',
                    params: {
                      runId: run.id,
                      ...diffRouteContext,
                      ...pinnedEvidenceParams,
                      ...(focusedArtifactIsDiff && focusedArtifactPath
                        ? { path: focusedArtifactPath }
                        : {}),
                      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                    },
                  })
            }
            onOpenFamily={() =>
              run.familyId
                ? router.push({
                    pathname: '/family/[familyId]',
                    params: {
                      familyId: run.familyId,
                      project: run.project,
                      ...familySectionRouteContextParams(
                        'focus',
                        workspaceRouteContext.decisionKind,
                      ),
                      runId: run.id,
                      ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
                      ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
                      section: 'focus',
                    },
                  })
                : undefined
            }
            onOpenFamilyRetros={() =>
              run.familyId
                ? router.push({
                    pathname: '/family/[familyId]',
                    params: {
                      familyId: run.familyId,
                      project: run.project,
                      ...familySectionRouteContextParams(
                        'retros',
                        workspaceRouteContext.decisionKind,
                      ),
                      runId: run.id,
                      ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
                      ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
                      section: 'retros',
                    },
                  })
                : undefined
            }
            terminalLabel={terminal.label}
            onOpenTerminal={openTerminal}
            onOpenSlot={() =>
              run.slotId
                ? router.push({
                    pathname: '/workspace/slot/[slotId]/slot',
                    params: {
                      slotId: run.slotId,
                      ...targetRouteContext('slot'),
                      runId: run.id,
                      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                      ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
                    },
                  })
                : undefined
            }
            onOpenPR={() => {
              if (!run.prNumber) return;
              const prRepo = prRepoFromWorkspaceSource(run, run.prNumber);
              router.push({
                pathname: '/(tabs)/prs',
                params: {
                  pr: String(run.prNumber),
                  ...targetRouteContext('pr'),
                  ...(prRepo ? { repo: prRepo } : {}),
                },
              });
            }}
            onOpenCompareTarget={() => {
              if (!compareTarget) return;
              openRunEvidenceArtifact(
                compareTarget.artifactPath,
                compareTarget.recipeRunId,
                artifactFilterParamForWorkspaceNav('compare'),
              );
            }}
          />
        ) : null}

        {reviewPackageActiveTab === 'timeline' ? (
          <InteractiveOperatorPacketsPanel
            run={run}
            client={client}
            gatewayUrl={gatewayUrl}
            artifactAuthHeaders={artifactAuthHeaders}
          />
        ) : null}

        {/* Decisions */}
        {reviewPackageActiveTab === 'evidence' && standaloneDecisions.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Decisions</Text>
            {standaloneDecisions.map((d) => (
              <DecisionSummaryCard
                key={d.id}
                presentation={decisionPresentationForRun(run, d)}
                resolvedAction={d.resolvedAction}
                resolvedAt={d.resolvedAt}
                onPress={() => openDecisionWorkspace(d.id)}
                onOpenArtifacts={() =>
                  router.push({
                    pathname: '/workspace/run/[runId]/files',
                    params: {
                      runId: run.id,
                      ...targetRouteContext(
                        workspaceRecipeRunId &&
                          workspaceRecipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
                          ? 'recipe'
                          : 'artifacts',
                      ),
                      recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                      filter:
                        workspaceRecipeRunId &&
                        workspaceRecipeRunId !== DECISION_EVIDENCE_RECIPE_RUN_PARAM
                          ? artifactFilterParamForWorkspaceNav('recipe')
                          : artifactFilterParamForWorkspaceNav('review'),
                      ...(focusedArtifactPath ? { artifact: focusedArtifactPath } : {}),
                    },
                  })
                }
                onOpenDiff={() =>
                  activeDiffValue === '-' && run.slotId
                    ? router.push({
                        pathname: '/workspace/slot/[slotId]/diff',
                        params: {
                          slotId: run.slotId,
                          ...diffRouteContext,
                          ...(focusedArtifactIsDiff && focusedArtifactPath
                            ? { path: focusedArtifactPath }
                            : {}),
                        },
                      })
                    : router.push({
                        pathname: '/workspace/run/[runId]/diff',
                        params: {
                          runId: run.id,
                          ...diffRouteContext,
                          recipeRun: workspaceRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                          ...(focusedArtifactIsDiff && focusedArtifactPath
                            ? { path: focusedArtifactPath }
                            : {}),
                        },
                      })
                }
                onOpenCompare={(artifactPath) => {
                  if (artifactPath) {
                    openRunEvidenceArtifact(artifactPath, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
                    return;
                  }
                  if (compareTarget) {
                    openRunEvidenceArtifact(
                      compareTarget.artifactPath,
                      compareTarget.recipeRunId,
                      artifactFilterParamForWorkspaceNav('compare'),
                    );
                    return;
                  }
                  openRunEvidenceArtifact(undefined, DECISION_EVIDENCE_RECIPE_RUN_PARAM);
                }}
              />
            ))}
          </View>
        )}

        {reviewPackageActiveTab === 'timeline' ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Timeline</Text>
            {run.acceptanceRegistration ||
            acceptanceStatus ||
            acceptanceCriteria?.length ||
            acceptanceStatusError ||
            evidenceModel.claims.length ||
            evidenceModel.errors.length ? (
              <TaskAcceptancePanel
                acceptanceRegistration={run.acceptanceRegistration}
                evidenceModel={evidenceModel}
                judgmentRows={evidenceModel.judgmentRows(client?.authenticatedPrincipal ?? null)}
                onRecordVisualReview={
                  runObservation.status === 'ready' &&
                  recipeObservation.status === 'ready' &&
                  progressObservation.status === 'ready'
                    ? recordRunVisualReview
                    : undefined
                }
                acceptanceStatus={acceptanceStatus}
                acceptanceCriteria={acceptanceCriteria}
                error={acceptanceStatusError}
                onRetry={
                  progressQuery ? () => void getResourceCache()?.retry(progressQuery) : undefined
                }
                onOpenEvidence={openAcceptanceEvidence}
              />
            ) : null}
            {activeTaskProgress ? (
              <TaskProgressPanel
                run={run}
                progress={activeTaskProgress}
                markdown={progressObservation.data?.markdown}
                error={taskProgressError}
                compact
              />
            ) : isWorkerProgressActive(run) ? (
              <TaskProgressPanel
                summary={fallbackTaskProgressSummary(run)}
                error={taskProgressError}
                compact
              />
            ) : null}
            <SourceStatusSection
              context={{ target: { scope: 'run', targetId: run.id }, actions: ['pin', 'unpin'] }}
            />
            {(run.steps ?? []).length > 0 && (
              <RunPipelineFull
                run={run}
                taskProgress={activeTaskProgress}
                onStepPress={(_name, i) =>
                  setExpandedStep((current) => {
                    const key = run.steps[i].name;
                    return current === key ? '' : key;
                  })
                }
              />
            )}
            {(run.steps ?? []).map((step, i) => (
              <PipelineStepCard
                key={`${step.name}-${i}`}
                run={run}
                step={step}
                index={i}
                expanded={expandedStep === step.name}
                allowReplay={replayAllowed && !replayingStepName}
                replaying={replayingStepName === step.name}
                onReplayStep={(skipPrepare) => confirmReplayStep(step.name, skipPrepare)}
                onDiagnoseFailure={() => openFailedStepDiagnosis(step)}
                onOpenArtifact={(artifactPath) => {
                  if (diffArtifactCandidate([{ path: artifactPath }])) {
                    router.push({
                      pathname: '/workspace/run/[runId]/diff',
                      params: {
                        runId: run.id,
                        ...diffRouteContext,
                        path: artifactPath,
                        recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                      },
                    });
                    return;
                  }
                  router.push({
                    pathname: '/workspace/run/[runId]/files',
                    params: {
                      runId: run.id,
                      ...targetRouteContext(
                        targetWorkspaceForArtifactRoute(
                          DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                          artifactFilterParamForArtifactPath(artifactPath) ??
                            artifactFilterParamForWorkspaceNav('review'),
                        ),
                      ),
                      recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                      artifact: artifactPath,
                      filter:
                        artifactFilterParamForArtifactPath(artifactPath) ??
                        artifactFilterParamForWorkspaceNav('review'),
                    },
                  });
                }}
                onToggle={() =>
                  setExpandedStep((current) => (current === step.name ? '' : step.name))
                }
              />
            ))}
          </View>
        ) : null}

        {isTimelineTab ? null : <RunMetadataSection run={run} posture={runPosture} />}

        {error && error !== actionError && <Text style={styles.errorText}>{error}</Text>}

        {/* Metrics */}
        {reviewPackageActiveTab === 'timeline' ? (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Metrics</Text>
            <View style={styles.metricsGrid}>
              <MetricItem label="Nudges" value={String(run.metrics?.nudgeCount ?? 0)} />
              <MetricItem label="Model" value={run.metrics?.model ?? '-'} />
              <MetricItem label="Runner" value={run.metrics?.runner ?? '-'} />
              <MetricItem label="Outcome" value={run.metrics?.outcome ?? '-'} />
            </View>
          </View>
        ) : null}
        <View
          testID="companion-screen-run-detail-end"
          accessible
          collapsable={false}
          accessibilityLabel="End of Run Detail"
          style={styles.surfaceEndMarker}
        />
      </Animated.ScrollView>
      <RunDetailModals
        outputReport={outputReport}
        evidenceModel={evidenceModel}
        judgmentRows={evidenceModel.judgmentRows(client?.authenticatedPrincipal ?? null)}
        onRecordVisualReview={
          runObservation.status === 'ready' &&
          recipeObservation.status === 'ready' &&
          progressObservation.status === 'ready'
            ? recordRunVisualReview
            : undefined
        }
        onOpenEvidence={openAcceptanceEvidence}
        onOpenArtifact={(path) => openRunEvidenceArtifact(path, DECISION_EVIDENCE_RECIPE_RUN_PARAM)}
        annotatorModalProps={liveCaptureAnnotator.modalProps}
      />
    </View>
  );
}
