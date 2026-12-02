import { Stack, useRouter } from 'expo-router';
import { useCallback, useMemo } from 'react';
import { Pressable, Text } from 'react-native';

import {
  type InteractiveCardTarget,
  type InteractiveMediaItem,
  resolveCompanionCardTarget,
} from '@farmslot/protocol';

import { OfflineShown } from '../../components/offline-shown';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useConnectionStore } from '../../store/connection';
import { useSharedViewSelection } from '../quick-actions/QuickActionsProvider';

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
          params: { runId: target.runId },
        });
      } else if (target.tab === 'timeline') {
        router.push({
          pathname: '/workspace/run/[runId]/timeline',
          params: { runId: target.runId },
        });
      } else if (target.tab === 'diff') {
        router.push({
          pathname: '/workspace/run/[runId]/diff',
          params: { runId: target.runId },
        });
      } else {
        router.push({ pathname: '/run/[id]', params: { id: target.runId } });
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
  const screen = useNativeConversationController(params);
  const selected = screen.viewModel.session;
  const handleNavigateCard = useCallback(
    (target: InteractiveCardTarget) => openCompanionCardTarget(router, target),
    [router],
  );
  const handleOpenMediaItem = useCallback(
    (item: InteractiveMediaItem) => {
      router.push({
        pathname: '/evidence/[runId]',
        params: {
          runId: item.runId,
          artifact: item.artifactPath,
          evidence: item.artifactPath,
          ...(item.decisionId ? { evidenceDecision: item.decisionId } : {}),
        },
      });
    },
    [router],
  );
  // Native-only profiles are redirected away from /(tabs)/* by TabLayout, so only farm
  // profiles receive the secondary Settings tab shortcut (inline model download works for all).
  const handleOpenVoiceSettings = useMemo(
    () => (access === 'farm' ? () => router.push('/(tabs)/settings') : undefined),
    [access, router],
  );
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
        />
      </OfflineShown.Provider>
    </>
  );
}
