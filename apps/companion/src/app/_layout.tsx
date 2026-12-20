import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useSyncExternalStore } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { enableFreeze } from 'react-native-screens';

import 'expo-dev-client';

import { AppEnvironmentIndicator } from '../components/AppEnvironmentIndicator';
import { AppUpdateBanner } from '../components/AppUpdateBanner';
import { AppUpdatesMonitor } from '../components/AppUpdatesMonitor';
import { CopilotNotificationMonitor } from '../components/CopilotNotificationMonitor';
import { FallbackHeaderBack } from '../components/FallbackHeaderBack';
import { GatewayConnectionIndicator } from '../components/GatewayConnectionIndicator';
import { GlobalFilterCoordinator } from '../components/GlobalFilterCoordinator';
import { OfflineShown } from '../components/offline-shown';
import { PRPushRegistration } from '../components/PRPushRegistration';
import { ResourceStoreNotice } from '../components/ResourceStoreNotice';
import { ShareIntakeCoordinator } from '../components/ShareIntakeCoordinator';
import { WhatsNewMonitor } from '../components/WhatsNewMonitor';
import { RecipeBridgeProvider } from '../farmslot';
import { observeLocalStoreProof } from '../farmslot/local-store-proof';
import { observeNativeRenderProof } from '../farmslot/native-render-proof';
import { observeOfflineClientCacheProof } from '../farmslot/offline-client-cache-proof';
import { observeOfflineClientStoreBaseline } from '../farmslot/offline-client-store-baseline';
import { observeRunCollectionsProof } from '../farmslot/run-collections-proof';
import { observeSourcesCacheProof } from '../farmslot/sources-cache-proof';
import { ClipBanner } from '../features/clipboard/ClipBanner';
import { QuickActionsProvider } from '../features/quick-actions/QuickActionsProvider';
import { QuickActionsRoot } from '../features/quick-actions/QuickActionsRoot';
import { initNotifications } from '../lib/notifications';
import { startOperatorLists } from '../lib/operator-lists';
import {
  getResourceWorkspaceKey,
  initializeNativeResourceCache,
  subscribeResourceCache,
} from '../lib/resource-cache';
import { initializeNativeRunCollections } from '../lib/run-collections';
import { isStoreScreenshotMode, seedStoreScreenshotMode } from '../lib/store-screenshot-mode';
import { colors } from '../lib/theme';
import { StartupRunDestinationProvider } from '../lib/use-startup-run-destination';
import { useWorkspaceRenderAccess } from '../lib/use-workspace-render-access';
import { useAttentionPrefsStore } from '../store/attention-prefs';
import { useConnectionStore } from '../store/connection';
import { useFeatureFlagsStore } from '../store/feature-flags';
import { useTerminalPrefsStore } from '../store/terminal-prefs';

if (typeof enableFreeze === 'function') {
  enableFreeze(true);
}

export default function RootLayout() {
  return (
    <StartupRunDestinationProvider>
      <CompanionRootLayout />
    </StartupRunDestinationProvider>
  );
}

function CompanionRootLayout() {
  const init = useConnectionStore((s) => s.init);
  const access = useConnectionStore((s) => s.workspaceAccess);
  const initializing = useConnectionStore((s) => s.initializing);
  const renderAccess = useWorkspaceRenderAccess();
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const workspaceKey = useSyncExternalStore(
    subscribeResourceCache,
    getResourceWorkspaceKey,
    getResourceWorkspaceKey,
  );
  const farm = isStoreScreenshotMode || renderAccess === 'farm';
  const initTerminalPrefs = useTerminalPrefsStore((s) => s.init);
  const initAttentionPrefs = useAttentionPrefsStore((s) => s.init);
  const hydrateFeatureFlags = useFeatureFlagsStore((s) => s.hydrate);
  const featureFlagsHydrated = useFeatureFlagsStore((s) => s.hydrated);
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);
  const dropsEnabled = useFeatureFlagsStore((s) => s.flags.drops);

  useEffect(() => {
    const stopResourceCache = isStoreScreenshotMode ? () => {} : initializeNativeResourceCache();
    const stopRunCollections = isStoreScreenshotMode ? () => {} : initializeNativeRunCollections();
    if (isStoreScreenshotMode) {
      seedStoreScreenshotMode();
    } else {
      init();
    }
    void initTerminalPrefs();
    void initAttentionPrefs();
    void hydrateFeatureFlags();
    const stopOperatorLists = isStoreScreenshotMode ? () => {} : startOperatorLists();
    return () => {
      stopOperatorLists();
      stopRunCollections();
      stopResourceCache();
    };
  }, [hydrateFeatureFlags, init, initAttentionPrefs, initTerminalPrefs]);

  useEffect(() => {
    if (
      access === 'farm' &&
      !isStoreScreenshotMode &&
      (!__DEV__ || process.env.EXPO_PUBLIC_FARMSLOT_RECIPE_BRIDGE !== '1')
    )
      initNotifications();
  }, [access]);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <WorkspaceProviders key={workspaceKey ?? authorityEpoch}>
        <QuickActionsProvider>
          <StatusBar style="light" />
          <GatewayConnectionIndicator />
          {farm ? <GlobalFilterCoordinator /> : null}
          {!isStoreScreenshotMode ? (
            <AppUpdatesMonitor
              coldLaunchReady={!initializing || access === 'farm' || access === 'native'}
              allowColdLaunchAutoReload={access === 'farm' || access === 'native'}
            />
          ) : null}
          {access === 'farm' && !isStoreScreenshotMode ? (
            <>
              <PRPushRegistration />
              {copilotEnabled ? <CopilotNotificationMonitor /> : null}
              <WhatsNewMonitor />
              {featureFlagsHydrated && dropsEnabled ? <ClipBanner /> : null}
              <ShareIntakeCoordinator />
            </>
          ) : null}
          <Stack
            screenOptions={{
              freezeOnBlur: true,
              headerStyle: { backgroundColor: colors.bgSurface },
              headerTintColor: colors.textPrimary,
              contentStyle: { backgroundColor: colors.bgBase },
            }}
          >
            <Stack.Screen name="index" options={{ headerShown: false }} />
            <Stack.Screen name="connection" options={{ title: 'Gateway connection' }} />
            <Stack.Screen name="pair" options={{ title: 'Pair Companion' }} />
            <Stack.Protected guard={farm || renderAccess === 'none'}>
              {/* One tab navigator: a link pushed into the tabs (a deep link to /fleet) reuses it. */}
              <Stack.Screen
                name="(tabs)"
                dangerouslySingular={() => 'tabs'}
                options={{ headerShown: false }}
              />
            </Stack.Protected>
            <Stack.Protected guard={farm || renderAccess === 'native'}>
              <Stack.Screen name="native" options={{ title: 'Conversations' }} />
              <Stack.Screen name="native-file" options={{ title: 'File' }} />
            </Stack.Protected>
            <Stack.Protected guard={farm && dropsEnabled}>
              <Stack.Screen
                name="drops"
                options={{
                  title: 'Drops',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/advanced" />,
                }}
              />
              <Stack.Screen
                name="clipboard"
                options={{
                  title: 'Drops',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/advanced" />,
                }}
              />
            </Stack.Protected>
            <Stack.Protected guard={farm}>
              <Stack.Screen
                name="pr-automation"
                options={{
                  title: 'PR monitoring',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/prs" />,
                }}
              />
              <Stack.Screen
                name="analytics"
                options={{
                  title: 'Usage & cost',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/advanced" />,
                }}
              />
              <Stack.Screen
                name="filters"
                options={{
                  headerShown: false,
                  presentation: 'formSheet',
                  sheetAllowedDetents: [0.55, 0.9],
                  sheetGrabberVisible: true,
                  sheetInitialDetentIndex: 1,
                }}
              />
              <Stack.Screen
                name="run-filters"
                options={{
                  headerShown: false,
                  presentation: 'formSheet',
                  sheetAllowedDetents: [0.55, 0.9],
                  sheetGrabberVisible: true,
                  sheetInitialDetentIndex: 1,
                }}
              />
              <Stack.Screen
                name="backlog/create"
                options={{
                  headerShown: false,
                  presentation: 'formSheet',
                  sheetAllowedDetents: [0.65, 0.95],
                  sheetGrabberVisible: true,
                  sheetInitialDetentIndex: 1,
                }}
              />
              <Stack.Screen
                name="backlog/edit/[id]"
                options={{
                  headerShown: false,
                  presentation: 'formSheet',
                  sheetAllowedDetents: [0.65, 0.95],
                  sheetGrabberVisible: true,
                  sheetInitialDetentIndex: 1,
                }}
              />
              <Stack.Screen
                name="backlog/[id]"
                options={{
                  title: 'Backlog item',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/backlog" />,
                }}
              />
              <Stack.Screen
                name="roadmap/[id]"
                options={{
                  title: 'Roadmap item',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/roadmap" />,
                }}
              />
              <Stack.Screen
                name="slot/[id]"
                options={{
                  title: 'Slot Detail',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/fleet" />,
                }}
              />
              <Stack.Screen name="workspace/slot/[slotId]" options={{ headerShown: false }} />
              <Stack.Screen name="workspace/run/[runId]" options={{ headerShown: false }} />
              <Stack.Screen
                name="run/[id]"
                options={{
                  title: 'Run Detail',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/runs" />,
                }}
              />
              <Stack.Screen
                name="family/[familyId]"
                options={{
                  title: 'Family Workspace',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/runs" />,
                }}
              />
              <Stack.Screen
                name="decision/[id]"
                options={{
                  title: 'Review Gate',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/inbox" />,
                }}
              />
              <Stack.Screen name="terminal/[slotId]" options={{ headerShown: false }} />
              <Stack.Screen name="terminal/worker" options={{ headerShown: false }} />
              <Stack.Screen
                name="prs"
                options={{
                  title: 'Pull Requests',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/settings" />,
                }}
              />
              <Stack.Screen
                name="evidence/[runId]"
                options={{
                  title: 'Evidence',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/runs" />,
                }}
              />
              <Stack.Screen
                name="gate-review/[decisionId]"
                options={{
                  title: 'Gate review',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/inbox" />,
                }}
              />
              <Stack.Screen
                name="visual-review/[runId]"
                options={{
                  title: 'Visual review',
                  headerLeft: () => <FallbackHeaderBack fallbackHref="/(tabs)/runs" />,
                }}
              />
              <Stack.Screen name="artifacts/[runId]" options={{ headerShown: false }} />
              <Stack.Screen name="diff/[runId]" options={{ headerShown: false }} />
              <Stack.Screen name="diff/slot/[slotId]" options={{ headerShown: false }} />
            </Stack.Protected>
          </Stack>
          {!isStoreScreenshotMode ? <AppUpdateBanner /> : null}
          {!isStoreScreenshotMode ? <ResourceStoreNotice /> : null}
          {!isStoreScreenshotMode ? <AppEnvironmentIndicator /> : null}
          {!isStoreScreenshotMode ? <QuickActionsRoot /> : null}
        </QuickActionsProvider>
      </WorkspaceProviders>
    </GestureHandlerRootView>
  );
}

function WorkspaceProviders({ children }: { children: React.ReactNode }) {
  return (
    <RecipeBridgeProvider
      bridgeName="@farmslot/companion"
      observeUi={
        __DEV__
          ? async (refs) =>
              (await observeNativeRenderProof(refs)) ??
              (await observeSourcesCacheProof(refs)) ??
              (await observeRunCollectionsProof(refs)) ??
              (await observeLocalStoreProof(refs)) ??
              (await observeOfflineClientCacheProof(refs)) ??
              observeOfflineClientStoreBaseline(refs)
          : undefined
      }
    >
      <OfflineShown.Provider value={true}>{children}</OfflineShown.Provider>
    </RecipeBridgeProvider>
  );
}
