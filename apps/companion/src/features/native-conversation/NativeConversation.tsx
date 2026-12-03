import { Stack, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Pressable, Text } from 'react-native';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  resolveCompanionCardTarget,
} from '@farmslot/protocol';

import { MediaViewer } from '../../components/MediaViewer';
import { OfflineShown } from '../../components/offline-shown';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useSharedViewSelection } from '../quick-actions/QuickActionsProvider';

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

export function NativeConversation({
  params,
  embedded = false,
}: {
  params: NativeConversationParams;
  embedded?: boolean;
}) {
  const router = useRouter();
  const gatewayUrl = useConnectionStore((state) => state.gatewayUrl);
  const artifactAuthHeaders = useConnectionStore((state) => state.activeProfileHttpAuthHeaders);
  const access = useWorkspaceRenderAccess();
  const [openedMediaItem, setOpenedMediaItem] = useState<InteractiveMediaItem | null>(null);
  const screen = useNativeConversationController(params);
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
  useSharedViewSelection(
    useMemo(
      () => ({
        pathname: '/native',
        params: {
          sessionId: selected?.id,
          executionNodeId: selected?.executionNodeId,
          sessionObserved: selected ? '1' : '0',
          workerManaged: selected?.workerManaged ? '1' : '0',
        },
      }),
      [selected?.id, selected?.executionNodeId, selected?.workerManaged],
    ),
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
          embedded={embedded}
          selected={!!params.sessionId}
          onSelect={(session) =>
            router.push({
              pathname: '/native',
              params: {
                sessionId: session.id,
                executionNodeId: session.executionNodeId,
                ...(params.draft ? { draft: params.draft } : {}),
              },
            })
          }
          onNavigateCard={handleNavigateCard}
          onOpenMediaItem={handleOpenMediaItem}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
          onOpenVoiceSettings={handleOpenVoiceSettings}
          onNewSessionHere={handleNewSessionHere}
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
