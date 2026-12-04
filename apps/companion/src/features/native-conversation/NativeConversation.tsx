import { Stack, useIsFocused, useRouter } from 'expo-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Pressable, Text } from 'react-native';

import {
  type CopilotArtifactsGetResult,
  type CopilotArtifactsListResult,
  type CopilotStatusResult,
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  Methods,
  resolveCompanionCardTarget,
} from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { MediaViewer } from '../../components/MediaViewer';
import { OfflineShown } from '../../components/offline-shown';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { getResourceCache } from '../../lib/resource-cache';
import { resolveNativePickerSessionRoute } from '../../lib/sessions-screen';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useSharedViewSelection } from '../quick-actions/QuickActionsProvider';
import type { SlotLiveScreenshotBridge } from '../slot-workspace/use-slot-live-screenshot';

import { buildCompanionMediaArtifactUrl } from './components/NativeInteractiveCard';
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
const copilotArtifactsQuery = resourceQuery<CopilotArtifactsListResult>(
  Methods.COPILOT_ARTIFACTS_LIST,
  {},
);

export function NativeConversation({
  params,
  embedded = false,
  bottomSafeArea,
  hideRunProgressStrip = false,
  suppressSharedViewSelection = false,
  forceReadOnly = false,
  liveSlotCapture,
  onOpenSlotEvidence,
}: {
  params: NativeConversationParams;
  embedded?: boolean;
  bottomSafeArea?: boolean;
  hideRunProgressStrip?: boolean;
  suppressSharedViewSelection?: boolean;
  forceReadOnly?: boolean;
  liveSlotCapture?: SlotLiveScreenshotBridge;
  onOpenSlotEvidence?: () => void;
}) {
  const router = useRouter();
  const focused = useIsFocused();
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const authorityEpoch = useConnectionStore((state) => state.authorityEpoch);
  const artifactAuthHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const access = useWorkspaceRenderAccess();
  // Observe the shared copilot.status cache entry only while the standalone picker is focused
  // so pushing a conversation over it never triggers background Co-Pilot status reads.
  const observeCopilot = focused && !embedded && !params.sessionId && access === 'farm';
  const liveCopilotObservation = useResourceQuery(observeCopilot ? copilotStatusQuery : undefined);
  const observeCopilotArtifacts = focused && !params.runId && access === 'farm';
  const copilotArtifactsObservation = useResourceQuery(
    observeCopilotArtifacts ? copilotArtifactsQuery : undefined,
  );
  const handleLoadPersistedArtifact = useCallback(
    async (id: string): Promise<CopilotArtifactsGetResult> => {
      const cache = getResourceCache();
      if (!cache) {
        throw new Error('Connect to the gateway to load persisted artifacts');
      }
      const query = resourceQuery<CopilotArtifactsGetResult>(Methods.COPILOT_ARTIFACTS_GET, {
        id,
      });
      const initial = cache.read(query);
      const hasInitialCached =
        (initial.status === 'ready' || initial.status === 'stale') && Boolean(initial.data);
      if (initial.status === 'stale' && initial.data) {
        // Return cached stale payload immediately while revalidating in the background when online.
        void cache.retry(query);
      }
      const state = hasInitialCached ? initial : await cache.retry(query);
      if (cache !== getResourceCache()) {
        throw new Error('Gateway connection changed while loading artifact');
      }
      if ((state.status !== 'ready' && state.status !== 'stale') || !state.data) {
        throw new Error(state.error?.message ?? 'Could not load persisted artifact');
      }
      return state.data;
    },
    [],
  );
  const handleRefreshPersistedArtifacts = useCallback(() => {
    void getResourceCache()?.retry(copilotArtifactsQuery);
  }, []);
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
  const handleNavigateCard = useCallback(
    (target: InteractiveCardTarget) => openCompanionCardTarget(router, target),
    [router],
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
          viewModel={effectiveViewModel}
          embedded={embedded}
          bottomSafeArea={bottomSafeArea}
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
          onNewSessionHere={handleNewSessionHere}
          liveSlotCapture={liveSlotCapture}
          onOpenSlotEvidence={onOpenSlotEvidence}
          persistedArtifacts={copilotArtifactsObservation.data?.artifacts}
          loadingPersistedArtifacts={copilotArtifactsObservation.status === 'loading'}
          onRefreshPersistedArtifacts={handleRefreshPersistedArtifacts}
          onLoadPersistedArtifact={handleLoadPersistedArtifact}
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
