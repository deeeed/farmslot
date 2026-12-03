import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { EvidenceReviewModel } from '@farmslot/adapter-sdk/evidence';
import {
  type FamilyObservabilitySnapshot,
  type GitDiffResult,
  Methods,
  type RecipeRunArtifactGroup,
  type Run,
  type SlotRunHistoryEntry,
  type SlotStatus,
  type TaskProgressStructured,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { DocumentViewer } from '../../../components/DocumentViewer';
import { EvidenceReviewWorkspace } from '../../../components/EvidenceReviewWorkspace';
import { MediaViewer, type MediaViewerItem } from '../../../components/MediaViewer';
import { MobileDiffViewer } from '../../../components/MobileDiffViewer';
import { ResourceReadStatus } from '../../../components/ResourceReadStatus';
import { RunPipelineFull } from '../../../components/RunPipeline';
import { TaskProgressPanel } from '../../../components/TaskProgressPanel';
import { useActiveRunDiffQuery } from '../../../hooks/useHeldContent';
import { useResourceQuery } from '../../../hooks/useResourceQuery';
import { closeArtifactDocument, readStoredArtifact } from '../../../lib/artifact-response';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  artifactUrlForEntry,
  classifyArtifact,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  formatBytes,
  groupVisualArtifactPairs,
} from '../../../lib/artifact-url';
import { gateReviewHref, HUMAN_GATE_DECISION_TYPE } from '../../../lib/gate-review';
import { runWorkspacePathnameForStatus } from '../../../lib/legacy-run-route';
import { toUniversalTargetFromLiveCapture } from '../../../lib/slot-live-screenshot';
import { summarizeSlotWorkspaceGates } from '../../../lib/slot-workspace';
import { type fallbackTaskProgressSummary } from '../../../lib/task-progress';
import { baseStyles, colors, fonts, radii, spacing } from '../../../lib/theme';
import { workspaceDecisionKind } from '../../../lib/workspace-decisions';
import {
  decisionWorkspaceRouteParams,
  type workspaceRouteContextParams,
} from '../../../lib/workspace-navigation';
import { useConnectionStore } from '../../../store/connection';
import { RunCostCard } from '../../run-detail/components/RunCostCard';
import {
  ImageAnnotatorModal,
  useEvidenceAnnotator,
} from '../../visual-review/use-evidence-annotator';
import { WorkspaceSectionTabs } from '../../workspace-shared/WorkspaceTabsLayout';
import type {
  HistoryRecipeEvidenceSummary,
  HistoryRunVisualEvidenceSummary,
} from '../slot-workspace-model';
import {
  mergeSlotInspectorArtifacts,
  type SlotInspectorTab,
  type UnifiedSlotHudModel,
} from '../unified-slot-hud-model';
import type { SlotLiveScreenshotBridge } from '../use-slot-live-screenshot';

import { healthColor, SlotWorkspaceSection } from './slot-workspace-panels';

const TAB_LABELS: Record<SlotInspectorTab, string> = {
  evidence: 'Evidence',
  gate: 'Gate',
  diff: 'Diff',
  files: 'Files',
  timeline: 'Timeline',
  'slot-controls': 'Slot',
};

export interface SlotInspectorSheetProps {
  visible: boolean;
  activeTab: SlotInspectorTab;
  onSelectTab: (tab: SlotInspectorTab) => void;
  onClose: () => void;
  model: UnifiedSlotHudModel;
  slotId: string;
  slot?: SlotStatus | null;
  boundRunId?: string | null;
  currentRun: Run | null;
  currentRecipeRuns: RecipeRunArtifactGroup[];
  currentRecipeRunsLoaded: boolean;
  selectedRecipeRunId: string | null;
  workspaceRecipeRunId?: string | null;
  currentEvidenceModel?: EvidenceReviewModel | null;
  familySnapshot: FamilyObservabilitySnapshot | null;
  slotHistory: SlotRunHistoryEntry[];
  requestedArtifactPath: string;
  historyRecipeEvidence: Record<string, HistoryRecipeEvidenceSummary>;
  historyRunVisualEvidence: Record<string, HistoryRunVisualEvidenceSummary>;
  shouldShowTaskProgress: boolean;
  activeTaskProgress?: TaskProgressStructured;
  fallbackTaskProgress?: ReturnType<typeof fallbackTaskProgressSummary> | null;
  taskProgressError?: string | null;
  workspaceRouteContext: ReturnType<typeof workspaceRouteContextParams>;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  onSelectRecipeRun: (recipeRunId: string | null) => void;
  onOpenTerminal: () => void;
  onCaptureScreen?: () => void;
  capturingScreen?: boolean;
  /** Passed only when SlotWorkspaceScreen is not in Native Chat mode so this sheet's annotator owns live captures. */
  terminalLiveSlotCapture?: SlotLiveScreenshotBridge;
}

/**
 * Slide-up in-screen inspector sheet for the Unified Slot View.
 * Mounted as a full-bleed overlay over the conversation so the live agent
 * session stays mounted underneath and nested RN `<Modal>` surfaces
 * (`ImageAnnotatorModal`, `MediaViewer`, `DocumentViewer`) never collide on iOS.
 */
export function SlotInspectorSheet({
  visible,
  activeTab,
  onSelectTab,
  onClose,
  model,
  slotId,
  slot,
  boundRunId,
  currentRun,
  currentRecipeRuns,
  currentRecipeRunsLoaded,
  selectedRecipeRunId,
  workspaceRecipeRunId = null,
  currentEvidenceModel,
  familySnapshot,
  slotHistory,
  requestedArtifactPath,
  historyRecipeEvidence,
  historyRunVisualEvidence,
  shouldShowTaskProgress,
  activeTaskProgress,
  fallbackTaskProgress,
  taskProgressError,
  workspaceRouteContext,
  gatewayUrl,
  artifactAuthHeaders,
  onSelectRecipeRun,
  onOpenTerminal,
  onCaptureScreen,
  capturingScreen = false,
  terminalLiveSlotCapture,
}: SlotInspectorSheetProps) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { height: viewportHeight } = useWindowDimensions();
  const connectionStatus = useConnectionStore((s) => s.status);

  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [onClose, visible]);

  const effectiveRecipeRunParam =
    workspaceRecipeRunId ?? selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM;
  const preferDecisionEvidence =
    effectiveRecipeRunParam === DECISION_EVIDENCE_RECIPE_RUN_PARAM && !selectedRecipeRunId;

  const combinedArtifacts = useMemo<ArtifactManifestEntry[]>(
    () =>
      mergeSlotInspectorArtifacts(currentRun, currentRecipeRuns, selectedRecipeRunId, {
        preferDecisionEvidence,
      }),
    [currentRecipeRuns, currentRun, preferDecisionEvidence, selectedRecipeRunId],
  );

  const visualPairs = useMemo(() => {
    if (!currentRun) return [];
    return groupVisualArtifactPairs(
      combinedArtifacts,
      (artifact) => artifactUrlForEntry(gatewayUrl, currentRun.id, artifact),
      currentEvidenceModel,
    ).pairs;
  }, [combinedArtifacts, currentEvidenceModel, currentRun, gatewayUrl]);

  const [viewerItem, setViewerItem] = useState<MediaViewerItem | null>(null);
  const [documentState, setDocumentState] = useState<{
    visible: boolean;
    title: string;
    body: string;
  }>({ visible: false, title: '', body: '' });
  const pendingDocumentRef = useRef<AbortController | null>(null);

  const closeViewer = useCallback(() => setViewerItem(null), []);
  const annotator = useEvidenceAnnotator({
    runId: currentRun?.id ?? null,
    run: currentRun,
    commandsReady: connectionStatus === 'connected',
    closeMediaViewer: closeViewer,
  });

  // In terminal mode, open this sheet's single ImageAnnotatorModal for live slot captures,
  // and close that annotator immediately if its capture is invalidated (e.g., slot turns historical).
  const openedLiveCaptureKeyRef = useRef<string | null>(null);
  const openedLiveCaptureUriRef = useRef<string | null>(null);
  const liveCapture = terminalLiveSlotCapture?.capture ?? null;
  useEffect(() => {
    if (!liveCapture) {
      const previousUri = openedLiveCaptureUriRef.current;
      openedLiveCaptureKeyRef.current = null;
      openedLiveCaptureUriRef.current = null;
      if (previousUri && annotator.target?.uri === previousUri) {
        annotator.closeAnnotator();
      }
      return;
    }
    const key = `${liveCapture.capturedAt}|${liveCapture.uri}`;
    if (openedLiveCaptureKeyRef.current === key) return;
    openedLiveCaptureKeyRef.current = key;
    openedLiveCaptureUriRef.current = liveCapture.uri;
    annotator.openAnnotator(toUniversalTargetFromLiveCapture(liveCapture));
  }, [annotator, liveCapture]);

  const effectiveAnnotatorModalProps = useMemo(() => {
    if (!liveCapture || !terminalLiveSlotCapture) return annotator.modalProps;
    const base = annotator.modalProps;
    const clearAfter = () => terminalLiveSlotCapture.cancelCapture();
    return {
      ...base,
      primaryActionLabel: 'Send notes to worker',
      onClose: () => {
        base.onClose();
        clearAfter();
      },
      onSubmit: base.onSubmit
        ? async (result: Parameters<NonNullable<typeof base.onSubmit>>[0]) => {
            await base.onSubmit!(result);
            clearAfter();
          }
        : undefined,
      onSecondaryAction: base.onSecondaryAction
        ? async (result: Parameters<NonNullable<typeof base.onSecondaryAction>>[0]) => {
            await base.onSecondaryAction!(result);
            clearAfter();
          }
        : undefined,
    };
  }, [annotator.modalProps, liveCapture, terminalLiveSlotCapture]);

  const openVisualUri = useCallback(
    (uri: string) => {
      const matched = currentRun
        ? combinedArtifacts.find(
            (entry) => artifactUrlForEntry(gatewayUrl, currentRun.id, entry) === uri,
          )
        : undefined;
      setViewerItem({
        uri,
        title: matched?.label?.trim() || matched?.path.split('/').pop() || 'Evidence',
        mediaType: matched ? classifyArtifact(matched) : 'image',
        authHeaders: artifactAuthHeaders,
        path: matched?.path,
        sha256: matched?.sha256,
        bundleDigest: matched?.bundleDigest,
      });
    },
    [artifactAuthHeaders, combinedArtifacts, currentRun, gatewayUrl],
  );

  const openDocumentArtifact = useCallback(
    (artifact: ArtifactManifestEntry) => {
      if (!currentRun) return;
      const url = artifactUrlForEntry(gatewayUrl, currentRun.id, artifact);
      const title = artifact.label?.trim() || artifact.path.split('/').pop() || artifact.path;
      pendingDocumentRef.current?.abort();
      const controller = new AbortController();
      pendingDocumentRef.current = controller;
      setDocumentState({ visible: true, title, body: 'Loading…' });
      void readStoredArtifact(url, artifactAuthHeaders, { signal: controller.signal })
        .then(async (response) => {
          const text = await response.text();
          if (!controller.signal.aborted) {
            setDocumentState({ visible: true, title, body: text || '(empty document)' });
          }
        })
        .catch((err: unknown) => {
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            setDocumentState({
              visible: true,
              title,
              body: `Could not load document: ${msg}`,
            });
          }
        });
    },
    [artifactAuthHeaders, currentRun, gatewayUrl],
  );

  const closeDocument = useCallback(() => {
    closeArtifactDocument(pendingDocumentRef, () =>
      setDocumentState((current) => ({ ...current, visible: false })),
    );
  }, []);

  // Choose diff source strictly by current slot ownership:
  // - Active bound run -> active run diff
  // - Idle live slot (even if historical run is displayed in Slot tab) -> live slot git.diff
  // - Pinned historical run -> link to the historical run's saved diff instead of querying live slot
  const diffTabActive = visible && activeTab === 'diff';
  const useOwnedActiveRunDiff = diffTabActive && model.mode === 'active' && Boolean(currentRun);
  const useLiveIdleSlotDiff =
    diffTabActive && model.mode === 'idle' && !model.pinnedHistoricalRun && Boolean(slotId);
  const activeRunDiffQuery = useActiveRunDiffQuery(useOwnedActiveRunDiff ? currentRun : null);
  const idleDiffQuery = useMemo(
    () =>
      useLiveIdleSlotDiff ? resourceQuery<GitDiffResult>(Methods.GIT_DIFF, { slotId }) : undefined,
    [slotId, useLiveIdleSlotDiff],
  );
  const diffObservation = useResourceQuery(
    useOwnedActiveRunDiff ? activeRunDiffQuery : idleDiffQuery,
  );
  const diffText = diffObservation.data?.diff ?? '';

  const workspaceGates = useMemo(
    () => (currentRun ? summarizeSlotWorkspaceGates(currentRun) : []),
    [currentRun],
  );

  const tabs = useMemo(
    () =>
      model.availableSheetTabs.map((id) => ({
        id,
        label:
          id === 'evidence' && model.evidenceCount > 0
            ? `${TAB_LABELS[id]} (${model.evidenceCount})`
            : TAB_LABELS[id],
        testID: `companion-slot-inspector-tab-${id}`,
      })),
    [model.availableSheetTabs, model.evidenceCount],
  );

  const openFullRunWorkspace = useCallback(() => {
    if (!currentRun) return;
    onClose();
    router.push({
      pathname: runWorkspacePathnameForStatus(currentRun.status),
      params: {
        runId: currentRun.id,
        recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      },
    });
  }, [currentRun, onClose, router, selectedRecipeRunId]);

  const openDecisionScreen = useCallback(
    (decisionId: string, decisionType?: string | null, decisionKind?: string | null) => {
      onClose();
      if (currentRun && decisionType === HUMAN_GATE_DECISION_TYPE) {
        router.push(gateReviewHref(currentRun.id, decisionId));
        return;
      }
      router.push({
        pathname: '/decision/[id]',
        params: {
          id: decisionId,
          ...decisionWorkspaceRouteParams(decisionKind),
          ...(currentRun ? { runId: currentRun.id } : {}),
        },
      });
    },
    [currentRun, onClose, router],
  );

  if (!visible) {
    return (
      <>
        <ImageAnnotatorModal {...effectiveAnnotatorModalProps} />
        <MediaViewer
          visible={Boolean(viewerItem)}
          uri={viewerItem?.uri ?? null}
          items={viewerItem ? [viewerItem] : undefined}
          authHeaders={artifactAuthHeaders}
          onClose={closeViewer}
          {...annotator.mediaViewerActions(closeViewer)}
        />
        <DocumentViewer
          visible={documentState.visible}
          title={documentState.title}
          body={documentState.body}
          onClose={closeDocument}
        />
      </>
    );
  }

  const sheetMaxHeight = Math.round(viewportHeight * 0.86);

  return (
    <View testID="companion-slot-inspector-sheet" style={styles.overlayRoot}>
      <Pressable
        testID="companion-slot-inspector-backdrop"
        accessibilityRole="button"
        accessibilityLabel="Close inspector"
        style={styles.backdrop}
        onPress={onClose}
      />
      <View
        style={[
          styles.sheet,
          { maxHeight: sheetMaxHeight, paddingBottom: Math.max(insets.bottom, spacing.md) },
        ]}
      >
        <View style={styles.grabberRow}>
          <View style={styles.grabber} />
        </View>
        <View style={styles.header}>
          <View style={styles.headerTitleBlock}>
            <Text numberOfLines={1} style={styles.headerTitle}>
              {model.runTitle ?? slot?.slot ?? slotId}
            </Text>
            <Text numberOfLines={1} style={styles.headerSubtitle}>
              {model.mode === 'active'
                ? [model.phaseLabel, model.stepProgress?.label, model.formattedSpend]
                    .filter(Boolean)
                    .join(' · ')
                : `${slotId}${model.branch ? ` · ${model.branch}` : ''}`}
            </Text>
          </View>
          <View style={styles.headerActions}>
            {currentRun ? (
              <Pressable
                testID="companion-slot-inspector-open-full"
                accessibilityRole="button"
                style={styles.headerActionButton}
                onPress={openFullRunWorkspace}
              >
                <Text style={styles.headerActionText}>Full Run ↗</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="companion-slot-inspector-close"
              accessibilityRole="button"
              accessibilityLabel="Close inspector"
              hitSlop={8}
              style={styles.closeButton}
              onPress={onClose}
            >
              <Ionicons name="close" size={18} color={colors.textPrimary} />
            </Pressable>
          </View>
        </View>

        <WorkspaceSectionTabs
          activeTab={activeTab}
          tabs={tabs}
          onSelect={(next) => onSelectTab(next as SlotInspectorTab)}
        />

        <View style={styles.body}>
          {activeTab === 'evidence' ? (
            currentRun ? (
              <EvidenceReviewWorkspace
                runId={currentRun.id}
                gatewayUrl={gatewayUrl}
                artifacts={combinedArtifacts}
                pairs={visualPairs}
                evidenceModel={currentEvidenceModel}
                authHeaders={artifactAuthHeaders}
                loading={!currentRecipeRunsLoaded && combinedArtifacts.length === 0}
                onOpenVisual={openVisualUri}
                onAnnotateVisual={annotator.openAnnotator}
                onOpenDocument={openDocumentArtifact}
                onOpenDiff={(diffPath) => {
                  onClose();
                  router.push({
                    pathname: '/workspace/run/[runId]/diff',
                    params: {
                      runId: currentRun.id,
                      path: diffPath,
                      recipeRun: effectiveRecipeRunParam,
                    },
                  });
                }}
              />
            ) : (
              <View style={styles.emptyPanel}>
                <Text style={styles.emptyTitle}>No evidence captured</Text>
                <Text style={baseStyles.textMuted}>
                  Screenshots, recordings, and validation reports for this slot appear here once a
                  run captures them.
                </Text>
              </View>
            )
          ) : null}

          {activeTab === 'gate' ? (
            <ScrollView contentContainerStyle={styles.panelScroll}>
              {model.blockedAlert ? (
                <View style={styles.alertCard}>
                  <Text style={styles.alertEyebrow}>Action Needed</Text>
                  <Text style={styles.alertReason}>{model.blockedAlert.reason}</Text>
                  {model.blockedAlert.decisionId ? (
                    <Pressable
                      testID="companion-slot-inspector-gate-primary"
                      accessibilityRole="button"
                      style={styles.primaryButton}
                      onPress={() => {
                        const matched = currentRun?.decisions.find(
                          (decision) => decision.id === model.blockedAlert?.decisionId,
                        );
                        openDecisionScreen(
                          model.blockedAlert!.decisionId!,
                          matched?.type ?? null,
                          model.blockedAlert!.decisionKind,
                        );
                      }}
                    >
                      <Text style={styles.primaryButtonText}>{model.blockedAlert.actionLabel}</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {workspaceGates.length > 0 ? (
                workspaceGates.map((gate) => (
                  <View key={gate.decision.id} style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                      <Text style={styles.cardEyebrow}>{gate.label}</Text>
                      <Text
                        style={[
                          styles.statusTag,
                          { color: gate.resolved ? colors.statusOk : colors.statusWarn },
                        ]}
                      >
                        {gate.resolved ? 'Resolved' : 'Pending'}
                      </Text>
                    </View>
                    <Text style={styles.cardTitle}>{gate.title}</Text>
                    {gate.summary ? (
                      <Text numberOfLines={4} style={baseStyles.textSecondary}>
                        {gate.summary}
                      </Text>
                    ) : null}
                    {gate.metrics.length > 0 ? (
                      <View style={styles.metricRow}>
                        {gate.metrics.map((metric) => (
                          <View key={metric.label} style={styles.metricChip}>
                            <Text style={styles.metricChipLabel}>{metric.label}</Text>
                            <Text style={styles.metricChipValue}>{metric.value}</Text>
                          </View>
                        ))}
                      </View>
                    ) : null}
                    <Pressable
                      testID={`companion-slot-inspector-open-gate-${gate.decision.id}`}
                      accessibilityRole="button"
                      style={styles.secondaryButton}
                      onPress={() =>
                        openDecisionScreen(
                          gate.decision.id,
                          gate.decision.type,
                          workspaceDecisionKind(gate.decision),
                        )
                      }
                    >
                      <Text style={styles.secondaryButtonText}>
                        {gate.resolved ? 'Inspect Gate →' : 'Open Gate Review →'}
                      </Text>
                    </Pressable>
                  </View>
                ))
              ) : (
                <View style={styles.emptyPanel}>
                  <Text style={styles.emptyTitle}>No gates on this run</Text>
                  <Text style={baseStyles.textMuted}>
                    Human review gates and decisions will show up here when triggered.
                  </Text>
                </View>
              )}
            </ScrollView>
          ) : null}

          {activeTab === 'diff' ? (
            <View style={styles.diffContainer}>
              <View style={styles.subHeaderRow}>
                <Text style={styles.subHeaderLabel}>
                  {model.mode === 'active' && currentRun
                    ? `Run diff · ${currentRun.id}`
                    : model.pinnedHistoricalRun && currentRun
                      ? `Historical run diff · ${currentRun.id}`
                      : `Live git diff · ${slotId}`}
                </Text>
                <Pressable
                  testID="companion-slot-inspector-open-full-diff"
                  accessibilityRole="button"
                  style={styles.inlineLinkButton}
                  onPress={() => {
                    onClose();
                    if ((model.mode === 'active' || model.pinnedHistoricalRun) && currentRun) {
                      router.push({
                        pathname: '/workspace/run/[runId]/diff',
                        params: {
                          runId: currentRun.id,
                          recipeRun: effectiveRecipeRunParam,
                        },
                      });
                    } else {
                      router.push({
                        pathname: '/workspace/slot/[slotId]/diff',
                        params: { slotId },
                      });
                    }
                  }}
                >
                  <Text style={styles.inlineLinkText}>Full Diff →</Text>
                </Pressable>
              </View>
              {model.pinnedHistoricalRun ? (
                <View style={styles.emptyPanel}>
                  <Text style={styles.emptyTitle}>Saved run diff</Text>
                  <Text style={baseStyles.textMuted}>
                    Open Full Diff to inspect the recorded diff snapshot for this historical run.
                  </Text>
                </View>
              ) : (
                <>
                  <ResourceReadStatus observation={diffObservation} label="diff" collapseWhenIdle />
                  {diffText.trim() ? (
                    <MobileDiffViewer
                      diffText={diffText}
                      fullHeight
                      fetchHeaders={artifactAuthHeaders}
                      onOpenEvidence={() => onSelectTab('evidence')}
                    />
                  ) : (
                    <View style={styles.emptyPanel}>
                      <Text style={styles.emptyTitle}>
                        {diffObservation.status === 'loading'
                          ? 'Loading diff…'
                          : 'No diff changes yet'}
                      </Text>
                      <Text style={baseStyles.textMuted}>
                        Modified files for this slot will appear here once changes exist.
                      </Text>
                    </View>
                  )}
                </>
              )}
            </View>
          ) : null}

          {activeTab === 'files' ? (
            <ScrollView contentContainerStyle={styles.panelScroll}>
              {currentRun ? (
                <View style={styles.subHeaderRow}>
                  <Text style={styles.subHeaderLabel}>
                    {combinedArtifacts.length} file{combinedArtifacts.length === 1 ? '' : 's'}
                  </Text>
                  <Pressable
                    testID="companion-slot-inspector-open-all-files"
                    accessibilityRole="button"
                    style={styles.inlineLinkButton}
                    onPress={() => {
                      onClose();
                      router.push({
                        pathname: '/workspace/run/[runId]/files',
                        params: {
                          runId: currentRun.id,
                          recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                        },
                      });
                    }}
                  >
                    <Text style={styles.inlineLinkText}>All Files →</Text>
                  </Pressable>
                </View>
              ) : null}
              {combinedArtifacts.length > 0 && currentRun ? (
                combinedArtifacts.map((artifact) => {
                  const kind = classifyArtifact(artifact);
                  const url = artifactUrlForEntry(gatewayUrl, currentRun.id, artifact);
                  return (
                    <View key={artifact.path} style={styles.fileRow}>
                      <Pressable
                        testID={`companion-slot-inspector-file-${artifact.path}`}
                        accessibilityRole="button"
                        style={styles.fileMain}
                        onPress={() => {
                          if (kind === 'image' || kind === 'video') {
                            openVisualUri(url);
                          } else {
                            openDocumentArtifact(artifact);
                          }
                        }}
                      >
                        <Text style={styles.fileKind}>{kind.toUpperCase()}</Text>
                        <View style={styles.fileTextBlock}>
                          <Text numberOfLines={1} style={styles.filePath}>
                            {artifact.label?.trim() || artifact.path}
                          </Text>
                          <Text numberOfLines={1} style={styles.fileMeta}>
                            {artifact.path}
                            {artifact.sizeBytes != null
                              ? ` · ${formatBytes(artifact.sizeBytes)}`
                              : ''}
                          </Text>
                        </View>
                      </Pressable>
                      {kind === 'image' ? (
                        <Pressable
                          testID={`companion-slot-inspector-file-annotate-${artifact.path}`}
                          accessibilityRole="button"
                          style={styles.annotatePill}
                          onPress={() =>
                            annotator.openAnnotator({
                              uri: url,
                              label:
                                artifact.label?.trim() ||
                                artifact.path.split('/').pop() ||
                                artifact.path,
                              artifactPath: artifact.path,
                              runId: currentRun.id,
                              recipeRunId: artifact.recipeRunId,
                              bundleDigest: artifact.bundleDigest,
                              headers: artifactAuthHeaders,
                              sha256: artifact.sha256,
                            })
                          }
                        >
                          <Text style={styles.annotatePillText}>Annotate</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })
              ) : (
                <View style={styles.emptyPanel}>
                  <Text style={styles.emptyTitle}>No artifacts yet</Text>
                  <Text style={baseStyles.textMuted}>
                    Captured screenshots, logs, and reports will appear here.
                  </Text>
                </View>
              )}
            </ScrollView>
          ) : null}

          {activeTab === 'timeline' ? (
            <ScrollView contentContainerStyle={styles.panelScroll}>
              {currentRun ? (
                <>
                  <View style={styles.subHeaderRow}>
                    <Text style={styles.subHeaderLabel}>Pipeline &amp; Spend</Text>
                    <Pressable
                      testID="companion-slot-inspector-open-full-timeline"
                      accessibilityRole="button"
                      style={styles.inlineLinkButton}
                      onPress={() => {
                        onClose();
                        router.push({
                          pathname: '/workspace/run/[runId]/timeline',
                          params: {
                            runId: currentRun.id,
                            recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                          },
                        });
                      }}
                    >
                      <Text style={styles.inlineLinkText}>Full Timeline →</Text>
                    </Pressable>
                  </View>
                  <View style={styles.card}>
                    <RunPipelineFull run={currentRun} />
                  </View>
                  {shouldShowTaskProgress && activeTaskProgress ? (
                    <View style={styles.card}>
                      <TaskProgressPanel progress={activeTaskProgress} />
                    </View>
                  ) : null}
                  <RunCostCard run={currentRun} />
                </>
              ) : (
                <View style={styles.emptyPanel}>
                  <Text style={styles.emptyTitle}>No run timeline</Text>
                  <Text style={baseStyles.textMuted}>
                    Start a run on this slot to inspect pipeline steps and spend.
                  </Text>
                </View>
              )}
            </ScrollView>
          ) : null}

          {activeTab === 'slot-controls' ? (
            <ScrollView contentContainerStyle={styles.panelScroll}>
              {!model.pinnedHistoricalRun && onCaptureScreen ? (
                <Pressable
                  testID="companion-slot-inspector-capture-screen"
                  accessibilityRole="button"
                  accessibilityLabel={
                    capturingScreen
                      ? `Capturing live screen for ${slotId}`
                      : `Capture live screen for ${slotId}`
                  }
                  disabled={capturingScreen}
                  style={[styles.captureActionRow, capturingScreen && { opacity: 0.6 }]}
                  onPress={() => {
                    onClose();
                    onCaptureScreen();
                  }}
                >
                  <Ionicons name="camera-outline" size={16} color={colors.accent} />
                  <Text style={styles.captureActionText}>
                    {capturingScreen ? 'Capturing live screen…' : 'Capture live screen to annotate'}
                  </Text>
                </Pressable>
              ) : null}
              <SlotWorkspaceSection
                slotId={slot?.slot ?? slotId}
                slotCurrentRunId={boundRunId}
                run={currentRun}
                recipeRuns={currentRecipeRuns}
                evidenceModel={currentEvidenceModel}
                recipeRunsLoaded={currentRecipeRunsLoaded}
                selectedRecipeRunId={selectedRecipeRunId}
                familySnapshot={familySnapshot}
                history={slotHistory}
                focusedArtifactPath={requestedArtifactPath || null}
                historyRecipeEvidence={historyRecipeEvidence}
                historyRunVisualEvidence={historyRunVisualEvidence}
                gatewayUrl={gatewayUrl}
                artifactAuthHeaders={artifactAuthHeaders}
                activeTaskProgress={shouldShowTaskProgress ? activeTaskProgress : undefined}
                fallbackTaskProgress={!shouldShowTaskProgress ? fallbackTaskProgress : null}
                taskProgressError={taskProgressError}
                workspaceRouteContext={workspaceRouteContext}
                routeWorkspace={workspaceRouteContext.workspace}
                onOpenTerminal={() => {
                  onClose();
                  onOpenTerminal();
                }}
                onSelectRecipeRun={onSelectRecipeRun}
              />

              {slot ? (
                <View style={styles.card}>
                  <Text style={styles.cardEyebrow}>Slot Health</Text>
                  <View style={styles.healthGrid}>
                    {Object.entries(slot.health).map(([key, val]) => (
                      <View key={key} style={styles.healthItem}>
                        <Text style={styles.healthLabel}>{key}</Text>
                        <Text style={[styles.healthValue, { color: healthColor(val) }]}>{val}</Text>
                      </View>
                    ))}
                  </View>
                </View>
              ) : null}

              {slot?.runner || slot?.model ? (
                <View style={styles.card}>
                  <Text style={styles.cardEyebrow}>Worker</Text>
                  {slot?.runner ? (
                    <Text style={baseStyles.textPrimary}>Runner: {slot.runner}</Text>
                  ) : null}
                  {slot?.model ? (
                    <Text style={baseStyles.textPrimary}>Model: {slot.model}</Text>
                  ) : null}
                </View>
              ) : null}
            </ScrollView>
          ) : null}
        </View>
      </View>

      <ImageAnnotatorModal {...effectiveAnnotatorModalProps} />
      <MediaViewer
        visible={Boolean(viewerItem)}
        uri={viewerItem?.uri ?? null}
        items={viewerItem ? [viewerItem] : undefined}
        authHeaders={artifactAuthHeaders}
        onClose={closeViewer}
        {...annotator.mediaViewerActions(closeViewer)}
      />
      <DocumentViewer
        visible={documentState.visible}
        title={documentState.title}
        body={documentState.body}
        onClose={closeDocument}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    bottom: 0,
    justifyContent: 'flex-end',
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 50,
  },
  backdrop: {
    backgroundColor: 'rgba(6, 7, 14, 0.64)',
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
  },
  sheet: {
    backgroundColor: colors.bgBase,
    borderTopColor: colors.bgCardHover,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: 1,
    flex: 1,
    overflow: 'hidden',
  },
  grabberRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    paddingTop: spacing.sm,
  },
  grabber: {
    backgroundColor: colors.bgCardHover,
    borderRadius: 999,
    height: 4,
    width: 36,
  },
  header: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  headerTitleBlock: {
    flex: 1,
    minWidth: 0,
  },
  headerTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  headerSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: 2,
  },
  headerActions: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  headerActionButton: {
    backgroundColor: colors.accent + '1E',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  headerActionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  closeButton: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderRadius: 999,
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  body: {
    flex: 1,
  },
  panelScroll: {
    gap: spacing.md,
    padding: spacing.lg,
    paddingBottom: spacing.xxl,
  },
  diffContainer: {
    flex: 1,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  subHeaderRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  subHeaderLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  inlineLinkButton: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  inlineLinkText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  emptyPanel: {
    alignItems: 'center',
    gap: spacing.sm,
    justifyContent: 'center',
    padding: spacing.xxl,
  },
  emptyTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  alertCard: {
    backgroundColor: colors.statusWarn + '18',
    borderColor: colors.statusWarn + '66',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  alertEyebrow: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  alertReason: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  card: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  cardHeaderRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  cardEyebrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  statusTag: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  metricRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  metricChip: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  metricChipLabel: {
    color: colors.textMuted,
    fontSize: 9,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  metricChipValue: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    marginTop: 1,
  },
  primaryButton: {
    alignItems: 'center',
    backgroundColor: colors.statusWarn,
    borderRadius: radii.md,
    paddingVertical: spacing.sm + 2,
  },
  primaryButtonText: {
    color: '#0b0b12',
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  secondaryButton: {
    alignItems: 'center',
    backgroundColor: colors.accent + '1E',
    borderColor: colors.accent + '66',
    borderRadius: radii.md,
    borderWidth: 1,
    paddingVertical: spacing.sm,
  },
  secondaryButtonText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  fileRow: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.md,
  },
  fileMain: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.md,
    minWidth: 0,
  },
  fileKind: {
    backgroundColor: colors.bgInput,
    borderRadius: radii.sm,
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: 9,
    fontWeight: '900',
    overflow: 'hidden',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  fileTextBlock: {
    flex: 1,
    minWidth: 0,
  },
  filePath: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  fileMeta: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    marginTop: 2,
  },
  annotatePill: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  annotatePillText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  captureActionRow: {
    alignItems: 'center',
    backgroundColor: colors.accent + '16',
    borderColor: colors.accent + '55',
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
  },
  captureActionText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  healthGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  healthItem: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    borderRadius: radii.md,
    minWidth: 84,
    padding: spacing.md,
  },
  healthLabel: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginBottom: 2,
    textTransform: 'uppercase',
  },
  healthValue: {
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
});
