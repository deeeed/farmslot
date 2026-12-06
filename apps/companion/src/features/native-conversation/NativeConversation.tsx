import { Stack, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text } from 'react-native';

import {
  type CopilotStatusResult,
  extractRunArtifactManifest,
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  Methods,
  type QuickAskContext,
  resolveCompanionCardTarget,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { MediaViewer } from '../../components/MediaViewer';
import { OfflineShown } from '../../components/offline-shown';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { mergeIncomingConversationDraft } from '../../lib/native-conversation';
import { getResourceCache } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import {
  isCopilotNativeSession,
  nativeSessionTitle,
  resolveNativePickerSessionRoute,
} from '../../lib/sessions-screen';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useFleetStore } from '../../store/fleet';
import { useRunStore } from '../../store/runs';
import { useWatchlistStore } from '../../store/watchlist';
import { isNativeInWatchlist } from '../../store/watchlist-model';
import { useSharedViewSelection } from '../quick-actions/QuickActionsProvider';
import {
  type SlotLiveScreenshotBridge,
  useSlotLiveScreenshot,
} from '../slot-workspace/use-slot-live-screenshot';

import { buildCompanionMediaArtifactUrl } from './components/NativeInteractiveCard';
import {
  extractRecentRecipeFrames,
  type RecentRecipeFrame,
  resolveActiveLiveCaptureSlotId,
} from './live-capture-sources-model';
import { NativeConversationScreen } from './NativeConversationScreen';
import {
  type NativeConversationParams,
  useNativeConversationController,
} from './use-native-conversation-controller';

function openCompanionCardTarget(
  router: ReturnType<typeof useRouter>,
  target: InteractiveCardTarget,
): void {
  const resolved = resolveCompanionCardTarget(target);
  switch (target.view) {
    case 'run':
      if (target.tab === 'evidence') {
        router.push({
          pathname: '/workspace/run/[runId]/evidence',
          params: { ...resolved.params, runId: target.runId },
        });
      } else if (target.tab === 'timeline') {
        router.push({
          pathname: '/workspace/run/[runId]/timeline',
          params: { ...resolved.params, runId: target.runId },
        });
      } else if (target.tab === 'diff') {
        router.push({
          pathname: '/workspace/run/[runId]/diff',
          params: { ...resolved.params, runId: target.runId },
        });
      } else {
        router.push({ pathname: '/run/[id]', params: { ...resolved.params, id: target.runId } });
      }
      return;
    case 'slot':
      if (target.tab === 'terminal') {
        router.push({ pathname: '/terminal/[slotId]', params: { slotId: target.slotId } });
      } else if (target.tab === 'diff') {
        router.push({
          pathname: '/workspace/slot/[slotId]/diff',
          params: { slotId: target.slotId },
        });
      } else {
        router.push({ pathname: '/slot/[id]', params: { id: target.slotId } });
      }
      return;
    case 'devices':
      router.push('/(tabs)/fleet');
      return;
    case 'pr':
      router.push({ pathname: '/(tabs)/prs', params: resolved.params });
      return;
    case 'backlog':
      if (target.itemId) {
        router.push({ pathname: '/backlog/[id]', params: { id: target.itemId } });
      } else {
        router.push('/(tabs)/backlog');
      }
      return;
    case 'settings':
      router.push('/(tabs)/settings');
      return;
  }
}

const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});

export interface NativeQuickSendRequest {
  text: string;
  seq: number;
}

export function NativeConversation({
  params,
  embedded = false,
  transparentBackground = false,
  disableKeyboardAvoiding = false,
  bottomSafeArea,
  keyboardVerticalOffset,
  hideRunProgressStrip = false,
  hideWatchToggle = false,
  hideQuickAsks = false,
  quickAskContext,
  suppressSharedViewSelection = false,
  forceReadOnly = false,
  liveSlotCapture,
  recentRecipeFrames: providedRecipeFrames,
  onOpenSlotEvidence,
  onBeforeNavigateCard,
  formatOutgoingMessage,
  voiceTriggerSeq,
  quickSendRequest,
}: {
  params: NativeConversationParams;
  embedded?: boolean;
  transparentBackground?: boolean;
  disableKeyboardAvoiding?: boolean;
  bottomSafeArea?: boolean;
  keyboardVerticalOffset?: number;
  hideRunProgressStrip?: boolean;
  hideWatchToggle?: boolean;
  hideQuickAsks?: boolean;
  quickAskContext?: QuickAskContext;
  suppressSharedViewSelection?: boolean;
  forceReadOnly?: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  recentRecipeFrames?: readonly RecentRecipeFrame[];
  onOpenSlotEvidence?: () => void;
  onBeforeNavigateCard?: () => void;
  formatOutgoingMessage?: (text: string) => string;
  voiceTriggerSeq?: number;
  quickSendRequest?: NativeQuickSendRequest;
}) {
  const router = useRouter();
  const focused = useSafeIsFocused();
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const artifactAuthHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const watchlistItems = useWatchlistStore((state) => state.items);
  const toggleNativeWatch = useWatchlistStore((state) => state.toggleNativeWatch);
  const access = useWorkspaceRenderAccess();
  // Observe the shared copilot.status cache entry only while the standalone picker is focused
  // so pushing a conversation over it never triggers background Co-Pilot status reads.
  const observeCopilot = focused && !embedded && !params.sessionId && access === 'farm';
  const liveCopilotObservation = useResourceQuery(observeCopilot ? copilotStatusQuery : undefined);
  const lastFocusedCopilot = useRef<{
    epoch: number;
    observation: typeof liveCopilotObservation;
  }>({ epoch: authorityEpoch, observation: liveCopilotObservation });
  if (observeCopilot || lastFocusedCopilot.current.epoch !== authorityEpoch) {
    lastFocusedCopilot.current = { epoch: authorityEpoch, observation: liveCopilotObservation };
  }
  const copilotObservation = observeCopilot
    ? liveCopilotObservation
    : lastFocusedCopilot.current.observation;
  const copilotRuntime = copilotObservation.data?.session ?? null;
  const [openedMediaItem, setOpenedMediaItem] = useState<InteractiveMediaItem | null>(null);
  const screen = useNativeConversationController(params);
  // Wait for a confirmed current Co-Pilot identity while connected (both cold load and stale refresh
  // with no error) so stale offline cache cannot misroute taps; cached data remains visible for display.
  const copilotIdentityPending =
    observeCopilot &&
    screen.viewModel.connected &&
    !copilotObservation.error &&
    (copilotObservation.status === 'loading' || copilotObservation.status === 'stale');
  const selected = screen.viewModel.session;
  const resolvedRunId = params.runId?.trim() || screen.viewModel.runProgress?.runId || undefined;
  const observedRun = screen.viewModel.runObservation?.data?.run;
  const storeRunRow = useRunStore((state) =>
    resolvedRunId ? (state.runs.find((item) => item.id === resolvedRunId) ?? null) : null,
  );
  const sourceRun = observedRun ?? storeRunRow;
  const candidateSlotId = sourceRun?.slotId?.trim() ?? '';
  const slotCurrentRunId = useFleetStore((state) => {
    if (!candidateSlotId) return undefined;
    return (
      state.fleet?.slots.find((slot) => slot.slot === candidateSlotId)?.currentRunId ?? undefined
    );
  });
  const matchedFleetSlots = useMemo(
    () =>
      candidateSlotId && slotCurrentRunId !== undefined
        ? [{ slot: candidateSlotId, currentRunId: slotCurrentRunId }]
        : undefined,
    [candidateSlotId, slotCurrentRunId],
  );
  const resolvedSlotId = useMemo(
    () =>
      resolveActiveLiveCaptureSlotId({
        run: sourceRun,
        fleetSlots: matchedFleetSlots,
      }),
    [matchedFleetSlots, sourceRun],
  );
  const autoCaptureSessionScope = selected
    ? `${selected.executionNodeId}:${selected.id}:${selected.generation ?? ''}`
    : '';
  const autoLiveSlotCapture = useSlotLiveScreenshot({
    slotId: resolvedSlotId,
    runId: resolvedRunId ?? null,
    sessionScope: autoCaptureSessionScope,
    enabled: Boolean(!liveSlotCapture && resolvedSlotId && !forceReadOnly),
  });
  const effectiveLiveSlotCapture =
    liveSlotCapture ?? (resolvedSlotId && !forceReadOnly ? autoLiveSlotCapture : undefined);
  const recentRecipeFrames = useMemo(() => {
    if (providedRecipeFrames) return providedRecipeFrames;
    const sourceRun = observedRun ?? storeRunRow;
    if (!sourceRun || !resolvedRunId || !gatewayUrl) return [];
    return extractRecentRecipeFrames(
      extractRunArtifactManifest(sourceRun),
      gatewayUrl,
      resolvedRunId,
    );
  }, [gatewayUrl, observedRun, providedRecipeFrames, resolvedRunId, storeRunRow]);
  const effectiveOpenSlotEvidence = useMemo(() => {
    if (onOpenSlotEvidence) return onOpenSlotEvidence;
    if (!resolvedRunId) return undefined;
    return () =>
      router.push({
        pathname: '/workspace/run/[runId]/files',
        params: {
          runId: resolvedRunId,
          recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
        },
      });
  }, [onOpenSlotEvidence, resolvedRunId, router]);
  const handleNavigateCard = useCallback(
    (target: InteractiveCardTarget) => {
      onBeforeNavigateCard?.();
      openCompanionCardTarget(router, target);
    },
    [onBeforeNavigateCard, router],
  );
  const handleOpenMediaItem = useCallback(
    (item: InteractiveMediaItem) => {
      // Open pinned media directly in MediaViewer with its exact bundleDigest/decisionId/sha256
      // URL so historical review-gate and media snapshots never fall back to the latest capture.
      if (gatewayUrl) {
        setOpenedMediaItem(item);
        return;
      }
      router.push({
        pathname: '/evidence/[runId]',
        params: {
          runId: item.runId,
          artifact: item.artifactPath,
          evidence: item.artifactPath,
          ...(item.decisionId
            ? {
                recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                evidenceDecision: item.decisionId,
              }
            : {}),
        },
      });
    },
    [gatewayUrl, router],
  );
  const openedMediaUri = useMemo(
    () =>
      openedMediaItem && gatewayUrl
        ? buildCompanionMediaArtifactUrl(gatewayUrl, openedMediaItem)
        : null,
    [gatewayUrl, openedMediaItem],
  );
  // Native-only profiles are redirected away from /(tabs)/* by TabLayout, so only farm
  // profiles receive the secondary Settings tab shortcut (inline model download works for all).
  const handleOpenVoiceSettings = useMemo(
    () => (access === 'farm' ? () => router.push('/(tabs)/settings') : undefined),
    [access, router],
  );
  const handleOpenQuickAsksSettings = useMemo(
    () =>
      access === 'farm'
        ? () => router.push({ pathname: '/(tabs)/settings', params: { sheet: 'quick-asks' } })
        : undefined,
    [access, router],
  );
  const effectiveQuickAskContext: QuickAskContext =
    quickAskContext ?? (resolvedRunId ? 'run' : resolvedSlotId ? 'slot' : 'session');
  const handleNewSessionHere = useMemo(() => {
    if (params.runId || !selected || selected.workerManaged) return undefined;
    const prefillModel = selected.observedModel ?? selected.model;
    return () =>
      router.push({
        pathname: '/native',
        params: {
          executionNodeId: selected.executionNodeId,
          prefillCwd: selected.cwd,
          prefillRunner: selected.runner,
          ...(prefillModel ? { prefillModel } : {}),
        },
      });
  }, [params.runId, selected, router]);
  const handleOpenCopilot = useMemo(
    () =>
      access === 'farm'
        ? () =>
            router.push(
              params.draft
                ? { pathname: '/(tabs)/copilot', params: { draft: params.draft } }
                : '/(tabs)/copilot',
            )
        : undefined,
    [access, params.draft, router],
  );
  useSharedViewSelection(
    useMemo(
      () =>
        suppressSharedViewSelection
          ? null
          : {
              pathname: '/native',
              params: {
                sessionId: selected?.id,
                executionNodeId: selected?.executionNodeId,
                sessionObserved: selected ? '1' : '0',
                workerManaged: selected?.workerManaged ? '1' : '0',
              },
            },
      [
        selected?.id,
        selected?.executionNodeId,
        selected?.workerManaged,
        suppressSharedViewSelection,
      ],
    ),
  );
  const latestSendContextRef = useRef({
    send: screen.actions.send,
    formatOutgoingMessage,
  });
  latestSendContextRef.current = {
    send: screen.actions.send,
    formatOutgoingMessage,
  };
  const effectiveActions = useMemo(
    () =>
      formatOutgoingMessage
        ? {
            ...screen.actions,
            send: (
              delivery?: 'steer',
              overrideText?: string,
              formatText?: (text: string) => string,
            ) => {
              const { send, formatOutgoingMessage: format } = latestSendContextRef.current;
              return send(delivery, overrideText, formatText ?? format);
            },
          }
        : screen.actions,
    [formatOutgoingMessage, screen.actions],
  );
  const handledQuickSendSeqRef = useRef(0);
  useEffect(() => {
    if (!quickSendRequest || quickSendRequest.seq <= handledQuickSendSeqRef.current) return;
    if (!screen.viewModel.session || !screen.viewModel.connected) return;
    if (screen.viewModel.canSendInput && !screen.viewModel.busy && !screen.viewModel.pending) {
      handledQuickSendSeqRef.current = quickSendRequest.seq;
      void effectiveActions.send(undefined, quickSendRequest.text);
    } else if (screen.viewModel.writable) {
      handledQuickSendSeqRef.current = quickSendRequest.seq;
      screen.actions.setDraft(
        mergeIncomingConversationDraft(screen.viewModel.draft, quickSendRequest.text, true),
      );
    }
  }, [
    effectiveActions,
    quickSendRequest,
    screen.actions,
    screen.viewModel.busy,
    screen.viewModel.canSendInput,
    screen.viewModel.connected,
    screen.viewModel.draft,
    screen.viewModel.pending,
    screen.viewModel.session,
    screen.viewModel.writable,
  ]);
  const effectiveViewModel = useMemo(
    () =>
      forceReadOnly
        ? {
            ...screen.viewModel,
            writable: false,
            canSend: false,
            canSendInput: false,
            canSteer: false,
            canStop: false,
          }
        : screen.viewModel,
    [forceReadOnly, screen.viewModel],
  );
  const cachedCopilotRuntime =
    copilotRuntime ??
    (access === 'farm'
      ? (getResourceCache()?.read(copilotStatusQuery).data?.session ?? null)
      : null);
  const isSelectedCopilot = Boolean(
    selected &&
    (isCopilotNativeSession(selected, cachedCopilotRuntime) ||
      selected.name?.trim().toLowerCase() === 'co-pilot'),
  );
  const canToggleWatch = Boolean(
    params.sessionId && selected && !hideWatchToggle && !isSelectedCopilot,
  );
  const sessionWatched =
    selected && canToggleWatch
      ? isNativeInWatchlist(watchlistItems, selected.executionNodeId, selected.id)
      : false;
  const handleToggleWatch = useMemo(
    () =>
      canToggleWatch && selected
        ? () =>
            toggleNativeWatch({
              sessionId: selected.id,
              executionNodeId: selected.executionNodeId,
              title: selected.name?.trim() || nativeSessionTitle(selected),
              runId: resolvedRunId,
              slotId: resolvedSlotId,
            })
        : undefined,
    [canToggleWatch, resolvedRunId, resolvedSlotId, selected, toggleNativeWatch],
  );
  return (
    <>
      {!embedded ? (
        <Stack.Screen
          options={{
            title: 'Conversation',
            headerBackTitle: params.runId ? 'Run' : 'Back',
            headerRight: () => (
              <Pressable
                testID="companion-native-connection"
                accessibilityRole="button"
                onPress={() => router.push('/connection')}
              >
                <Text style={{ color: '#fff' }}>Connection</Text>
              </Pressable>
            ),
          }}
        />
      ) : null}
      {/* Its heading says "Offline", so its read-status slots need not. */}
      <OfflineShown.Provider value={true}>
        <NativeConversationScreen
          {...screen}
          actions={effectiveActions}
          viewModel={effectiveViewModel}
          embedded={embedded}
          transparentBackground={transparentBackground}
          disableKeyboardAvoiding={disableKeyboardAvoiding}
          bottomSafeArea={bottomSafeArea}
          keyboardVerticalOffset={keyboardVerticalOffset}
          voiceTriggerSeq={voiceTriggerSeq}
          hideRunProgressStrip={hideRunProgressStrip}
          selected={!!params.sessionId}
          copilotNativeSession={copilotRuntime?.nativeSession}
          copilotIdentityPending={copilotIdentityPending}
          onOpenCopilot={handleOpenCopilot}
          onSelect={(session) =>
            router.push(
              resolveNativePickerSessionRoute(session, {
                copilot: copilotRuntime,
                draft: params.draft,
              }),
            )
          }
          onNavigateCard={handleNavigateCard}
          onOpenMediaItem={handleOpenMediaItem}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
          onOpenVoiceSettings={handleOpenVoiceSettings}
          quickAskContext={effectiveQuickAskContext}
          hideQuickAsks={hideQuickAsks}
          onOpenQuickAsksSettings={handleOpenQuickAsksSettings}
          onNewSessionHere={handleNewSessionHere}
          liveSlotCapture={effectiveLiveSlotCapture}
          recentRecipeFrames={recentRecipeFrames}
          onOpenSlotEvidence={effectiveOpenSlotEvidence}
          watched={sessionWatched}
          onToggleWatch={handleToggleWatch}
        />
        <MediaViewer
          visible={Boolean(openedMediaItem && openedMediaUri)}
          uri={openedMediaUri}
          items={
            openedMediaItem && openedMediaUri
              ? [
                  {
                    uri: openedMediaUri,
                    title: openedMediaItem.label,
                    detail: openedMediaItem.caption,
                    mediaType: openedMediaItem.kind,
                    authHeaders: artifactAuthHeaders,
                    path: openedMediaItem.artifactPath,
                    sha256: openedMediaItem.sha256,
                  },
                ]
              : undefined
          }
          authHeaders={artifactAuthHeaders}
          onClose={() => setOpenedMediaItem(null)}
        />
      </OfflineShown.Provider>
    </>
  );
}
