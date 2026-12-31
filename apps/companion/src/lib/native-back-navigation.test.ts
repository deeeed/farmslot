/**
 * Back from a conversation returns to where it was opened. The real root, tab, chat and workspace
 * layouts run in the real Expo Router; only screens and data are stubbed.
 */
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import test, { mock, type TestContext } from 'node:test';

import type { ReactNode } from 'react';
import { create } from 'zustand';

import { mountRouter } from './expo-router.fixtures';
import type { WorkspaceAccess } from './workspace-access';

const Empty = () => null;
const Pass = ({ children }: { children?: ReactNode }) => children;
const store = <T extends object>(state: T) => create<T>(() => state);

const useConnectionStore = store({
  init() {},
  workspaceAccess: 'farm' as WorkspaceAccess,
  initializing: false,
  status: 'connected',
  client: {},
  authorityEpoch: 0,
  profiles: [{ id: 'profile' }],
  activeProfileId: 'profile',
  principalId: 'operator',
  gatewayUrl: 'ws://127.0.0.1:7917',
  signedOut: false,
  startupWorkspace: {
    profileId: 'profile',
    principalId: 'operator',
    gatewayUrl: 'ws://127.0.0.1:7917',
  },
});
let pressWorkspaceBack = () => {};

for (const name of [
  'AppEnvironmentIndicator',
  'AppUpdateBanner',
  'NativeUpdateBanner',
  'AppUpdatesMonitor',
  'ConnectionBanner',
  'CopilotNotificationMonitor',
  'GatewayConnectionIndicator',
  'GlobalFilterCoordinator',
  'OwnerNotifications',
  'ResourceStoreNotice',
  'ShareIntakeCoordinator',
  'WhatsNewMonitor',
])
  mock.module(`../components/${name}`, { namedExports: { [name]: Empty } });
mock.module('../components/FeedbackOutlet', { namedExports: { FeedbackRootView: Pass } });
mock.module('../components/FallbackHeaderBack', {
  namedExports: {
    FallbackHeaderBack: Empty,
    HeaderBackButton: ({ onPress }: { onPress: () => void }) => {
      pressWorkspaceBack = onPress;
      return null;
    },
  },
});
mock.module('../components/view-state', {
  namedExports: {
    viewStateHref: (href: unknown) => href,
    withViewState: <T>(screen: T) => screen,
  },
});
mock.module('expo-dev-client', { namedExports: {} });
mock.module('../farmslot', { namedExports: { RecipeBridgeProvider: Pass } });
for (const [file, name] of [
  ['local-store-proof', 'observeLocalStoreProof'],
  ['native-render-proof', 'observeNativeRenderProof'],
  ['offline-client-cache-proof', 'observeOfflineClientCacheProof'],
  ['offline-client-store-baseline', 'observeOfflineClientStoreBaseline'],
  ['run-collections-proof', 'observeRunCollectionsProof'],
  ['sources-cache-proof', 'observeSourcesCacheProof'],
])
  mock.module(`../farmslot/${file}`, { namedExports: { [name]: Empty } });
mock.module('../features/clipboard/ClipBanner', { namedExports: { ClipBanner: Empty } });
mock.module('../features/quick-actions/QuickActionsProvider', {
  namedExports: { QuickActionsProvider: Pass },
});
mock.module('../features/quick-actions/QuickActionsRoot', {
  namedExports: { QuickActionsRoot: Empty },
});
mock.module('../features/voice-fields/VoiceDictationProvider', {
  namedExports: { VoiceDictationProvider: Pass },
});
mock.module('../features/fleet-health/FleetHealthScreen', {
  namedExports: { FleetHealthScreen: Empty },
});
mock.module('../features/native-conversation/NativeConversation', {
  namedExports: { NativeConversation: Empty },
});
mock.module('../features/run-detail/run-evidence', {
  namedExports: { resolveRunEvidencePin: Empty },
});
mock.module('../features/run-detail/use-run-detail-run', {
  namedExports: { useRunDetailRun: () => ({ run: null, row: null }) },
});
mock.module('./workspace-decisions', { namedExports: { selectReviewWorkspaceDecision: Empty } });
mock.module('../hooks/useAppUpdates', { namedExports: { useAppUpdateStatus: () => 'idle' } });
mock.module('./haptics', { namedExports: { triggerSelectionHaptic() {} } });
mock.module('./notifications', { namedExports: { initNotifications() {} } });
mock.module('./operator-lists', { namedExports: { startOperatorLists: () => () => {} } });
mock.module('./resource-cache', {
  namedExports: {
    getResourceNativeOwnerId: () => 'operator',
    // The real key names the access too, so an access change remounts the navigators.
    getResourceWorkspaceKey: () => useConnectionStore.getState().workspaceAccess,
    initializeNativeResourceCache: () => () => {},
    subscribeResourceCache: () => () => {},
  },
});
mock.module('./run-collections', {
  namedExports: { initializeNativeRunCollections: () => () => {} },
});
mock.module('./store-screenshot-mode', {
  namedExports: { isStoreScreenshotMode: false, seedStoreScreenshotMode() {} },
});
mock.module('expo-network', { namedExports: { useNetworkState: () => ({ isConnected: true }) } });
mock.module('./use-workspace-render-access', {
  namedExports: {
    useWorkspaceRenderAccess: () => useConnectionStore((state) => state.workspaceAccess),
  },
});
mock.module('../store/connection', { namedExports: { useConnectionStore } });
mock.module('../store/attention-prefs', {
  namedExports: { useAttentionPrefsStore: store({ init() {} }) },
});
mock.module('../store/terminal-prefs', {
  namedExports: { useTerminalPrefsStore: store({ init() {} }) },
});
mock.module('../store/feature-flags', {
  namedExports: {
    useFeatureFlagsStore: store({
      hydrate() {},
      hydrated: true,
      flags: { copilot: true, drops: true },
    }),
  },
});
mock.module('../store/filters', {
  namedExports: {
    normalizeFilters: Empty,
    useFilterStore: store({ filters: { projects: [], machines: [] } }),
  },
});
mock.module('../store/fleet', { namedExports: { useFleetStore: store({ fleet: null }) } });
mock.module('../store/runs', { namedExports: { useRunStore: store({ runs: [] }) } });

// Every route file of the app; the layouts and routes under test replace their stubs in `open`.
const ROUTE_FILES = readdirSync(new URL('../app', import.meta.url), { recursive: true })
  .map(String)
  .filter((file) => file.endsWith('.tsx') && !file.startsWith('+'));
const TABS = ['home', 'runs', 'fleet', 'workers', 'plan', 'copilot', 'inbox', 'settings'];
const FARM_TABS = readdirSync(new URL('../app/(tabs)', import.meta.url))
  .map((file) => file.replace('.tsx', ''))
  .filter((name) => name !== '_layout' && name !== 'settings');
const chat = (sessionId: string) => `/native?sessionId=${sessionId}&executionNodeId=local` as const;

async function open(t: TestContext, url: string, access: WorkspaceAccess = 'farm') {
  useConnectionStore.setState({
    workspaceAccess: access,
    status: access === 'none' ? 'connecting' : 'connected',
    authorityEpoch: 0,
  });
  const app = await mountRouter(
    {
      ...Object.fromEntries(ROUTE_FILES.map((file) => [`./${file}`, { default: Empty }])),
      './_layout.tsx': await import('../app/_layout'),
      './index.tsx': await import('../app/index'),
      './fleet-health.tsx': await import('../app/fleet-health'),
      './native.tsx': await import('../app/native'),
      './(tabs)/_layout.tsx': await import('../app/(tabs)/_layout'),
      './workspace/slot/[slotId]/_layout.tsx':
        await import('../app/workspace/slot/[slotId]/_layout'),
      './workspace/run/[runId]/_layout.tsx': await import('../app/workspace/run/[runId]/_layout'),
    },
    url,
  );
  t.after(app.unmount);
  return app;
}

test('Back from a conversation returns to the tab or screen that opened it', async (t) => {
  const app = await open(t, '/home');
  for (const tab of TABS) {
    await app.go(() => app.router.navigate(`/(tabs)/${tab}`));
    await app.go(() => app.router.push(chat('a')));
    assert.deepEqual(app.stack(), [`tab:${tab}`, 'native:a']);
    await app.go(() => app.router.back());
    assert.deepEqual(app.stack(), [`tab:${tab}`]);
  }
  await app.go(() => app.router.navigate('/(tabs)/workers'));
  for (const [url, name] of [
    ['/drops', 'drops'],
    ['/workspace/slot/s1/slot', 'slot'],
    ['/workspace/run/r1/timeline', 'run'],
  ]) {
    await app.go(() => app.router.push(url));
    await app.go(() => app.router.push(chat('a')));
    assert.deepEqual(app.stack(), ['tab:workers', name, 'native:a']);
    await app.go(() => app.router.back());
    assert.deepEqual(app.stack(), ['tab:workers', name]);
    await app.go(() => app.router.back());
  }
});

test('the workspace Back button returns to the opener, not to Fleet or Runs', async (t) => {
  const app = await open(t, '/home');
  for (const url of ['/workspace/slot/s1/slot?mode=chat', '/workspace/run/r1/timeline']) {
    await app.go(() => app.router.push(url));
    await app.go(() => pressWorkspaceBack());
    assert.deepEqual(app.stack(), ['tab:home']);
    await app.go(() => app.router.push(chat('a')));
    await app.go(() => app.router.push(url));
    await app.go(() => pressWorkspaceBack());
    assert.deepEqual(app.stack(), ['tab:home', 'native:a']);
    await app.go(() => app.router.back());
  }
});

for (const [url, name, tab] of [
  [chat('a'), 'native:a', 'home'],
  ['/workspace/slot/s1/slot', 'slot', 'fleet'],
  ['/workspace/run/r1/timeline', 'run', 'runs'],
])
  test(`with known access, a cold open of ${url} has the ${tab} tab under it`, async (t) => {
    const app = await open(t, url);
    assert.deepEqual(app.stack(), [`tab:${tab}`, name]);
    await app.go(() => app.router.back());
    assert.deepEqual(app.stack(), [`tab:${tab}`]);
  });

test('a chat link that starts the app opens after sign-in with Home under it', async (t) => {
  const app = await open(t, chat('a'), 'none');
  assert.deepEqual(app.stack(), ['index']);
  await app.go(() => useConnectionStore.setState({ status: 'connected', workspaceAccess: 'farm' }));
  assert.deepEqual(app.stack(), ['tab:home', 'native:a']);
  await app.go(() => app.router.back());
  assert.deepEqual(app.stack(), ['tab:home']);
});

test('a link into the tabs and back keeps the origin under the conversation', async (t) => {
  const app = await open(t, '/home');
  await app.go(() => app.router.navigate('/(tabs)/workers?sessionQuery=deploy'));
  await app.go(() => app.router.push(chat('a')));
  await app.go(() => app.router.push('/(tabs)/settings'));
  assert.deepEqual(app.stack(), ['native:a', 'tab:settings']);
  // The iOS swipe pops the whole tab navigator.
  await app.go(() => app.router.dismiss());
  assert.deepEqual(app.stack(), ['tab:workers?sessionQuery=deploy', 'native:a']);
  await app.go(() => app.router.back());
  assert.deepEqual(app.stack(), ['tab:workers?sessionQuery=deploy']);
});

test('tabs opened between two conversations return between them', async (t) => {
  const app = await open(t, '/home');
  await app.go(() => app.router.push(chat('a')));
  await app.go(() => app.router.push('/(tabs)/copilot'));
  await app.go(() => app.router.push(chat('b')));
  await app.go(() => app.router.push('/(tabs)/settings'));
  await app.go(() => app.router.dismiss());
  assert.deepEqual(app.stack(), ['native:a', 'tab:copilot', 'native:b']);
  await app.go(() => app.router.dismiss());
  await app.go(() => app.router.dismiss());
  assert.deepEqual(app.stack(), ['tab:home', 'native:a']);
});

test('a reconnect and a changed access keep Back working', async (t) => {
  const app = await open(t, '/home');
  await app.go(() => app.router.navigate('/(tabs)/plan'));
  await app.go(() => app.router.push(chat('a')));
  await app.go(() => useConnectionStore.setState({ status: 'disconnected' }));
  await app.go(() => useConnectionStore.setState({ status: 'connected', authorityEpoch: 1 }));
  assert.deepEqual(app.stack(), ['tab:plan', 'native:a']);
  // Chat-only access has no tabs. Farm access brings them back, on Home after the remount.
  await app.go(() => useConnectionStore.setState({ workspaceAccess: 'native' }));
  assert.deepEqual(app.stack(), ['native:a']);
  await app.go(() => useConnectionStore.setState({ workspaceAccess: 'farm' }));
  assert.deepEqual(app.stack(), ['tab:home', 'native:a']);
  await app.go(() => app.router.back());
  assert.deepEqual(app.stack(), ['tab:home']);
});

for (const access of ['native', 'member'] as const)
  test(`${access} access finishes a cold start on a chat link`, async (t) => {
    const app = await open(t, '/native', 'none');
    assert.deepEqual(app.stack(), ['index']);
    await app.go(() =>
      useConnectionStore.setState({ status: 'connected', workspaceAccess: access }),
    );
    assert.deepEqual(app.stack(), ['native']);
  });

for (const access of ['native', 'member'] as const) {
  test(`signing in from Settings with ${access} access opens the chat list`, async (t) => {
    const app = await open(t, '/settings', 'none');
    assert.deepEqual(app.stack(), ['tab:settings']);
    await app.go(() =>
      useConnectionStore.setState({ status: 'connected', workspaceAccess: access }),
    );
    assert.deepEqual(app.stack(), ['native']);
  });

  test(`Home moves to the chat list when farm access becomes ${access}`, async (t) => {
    const app = await open(t, '/home');
    await app.go(() => useConnectionStore.setState({ workspaceAccess: access }));
    assert.deepEqual(app.stack(), ['native']);
  });
}

for (const [access, home] of [
  ['native', 'native'],
  ['member', 'native'],
  ['none', 'tab:settings'],
] as const)
  test(`a farm screen closes when access becomes ${access}`, async (t) => {
    for (const url of ['/run/r1', '/drops', '/fleet-health', '/workspace/slot/s1/slot']) {
      const app = await open(t, url);
      await app.go(() => useConnectionStore.setState({ workspaceAccess: access }));
      assert.deepEqual(app.stack(), [home], url);
      await app.unmount();
    }
  });

test('a startup link is spent once, so a later sign-in still reaches the chat list', async (t) => {
  for (const url of ['/run/r1', '/evidence/r1', chat('a')])
    for (const access of ['native', 'member'] as const) {
      const app = await open(t, url);
      await app.go(() => useConnectionStore.setState({ workspaceAccess: 'none' }));
      assert.deepEqual(app.stack(), ['tab:settings'], url);
      await app.go(() => useConnectionStore.setState({ workspaceAccess: access }));
      assert.deepEqual(app.stack(), ['native'], url);
      await app.unmount();
    }
});

test('without farm access every farm tab gives way to Settings', async (t) => {
  for (const tab of FARM_TABS) {
    const app = await open(t, `/(tabs)/${tab}`, 'none');
    assert.deepEqual(app.stack(), ['tab:settings'], `cold open of ${tab}`);
    await app.go(() => app.router.navigate(`/(tabs)/${tab}`));
    assert.deepEqual(app.stack(), ['tab:settings'], `link to ${tab}`);
    await app.unmount();
  }
});

test('losing farm access leaves every farm tab for Settings', async (t) => {
  for (const tab of FARM_TABS) {
    const app = await open(t, `/(tabs)/${tab}`);
    assert.deepEqual(app.stack(), [`tab:${tab}`]);
    await app.go(() => useConnectionStore.setState({ workspaceAccess: 'none' }));
    assert.deepEqual(app.stack(), ['tab:settings'], tab);
    await app.unmount();
  }
});

test('chat-only access gets no tabs under its conversation', async (t) => {
  const app = await open(t, chat('a'), 'native');
  assert.deepEqual(app.stack(), ['native:a']);
});

test('Back steps through linked conversations and skips a rolled-over one', async (t) => {
  const app = await open(t, '/home');
  await app.go(() => app.router.push(chat('parent')));
  await app.go(() => app.router.push(chat('child')));
  await app.go(() => app.router.replace(chat('successor')));
  assert.deepEqual(app.stack(), ['tab:home', 'native:parent', 'native:successor']);
  await app.go(() => app.router.back());
  assert.deepEqual(app.stack(), ['tab:home', 'native:parent']);
  await app.go(() => app.router.back());
  assert.deepEqual(app.stack(), ['tab:home']);
});
