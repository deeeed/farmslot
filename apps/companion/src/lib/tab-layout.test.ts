/**
 * The tab layout keeps link-only screens reachable.
 *
 * Expo Router 58 turns a tab's `href: null` into a hidden tab, and its tabs navigator replaces a
 * focused hidden tab with the first visible one (`useVisibleTabsWithRedirect`). So a screen that
 * is opened only from links (Advanced > Fleet, PR links, the inbox notification) must stay
 * declared without `href: null`, or every link to it lands on Home. This renders the layout with
 * its hooks and children mocked and reads the options it gives each `Tabs.Screen`.
 */
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { AppUpdateStatus } from '../store/app-updates-model';

import type { TabBadgeCounts, TabBadgeInput } from './tab-badges';
import type { WorkspaceAccess } from './workspace-access';

type TabBarIconArgs = { color: string; size: number; focused: boolean };
type ScreenOptions = {
  title?: string;
  href?: string | null;
  tabBarButtonTestID?: string;
  tabBarBadge?: number | string;
  tabBarItemStyle?: { display?: string };
  tabBarIcon?: (args: TabBarIconArgs) => ReactElement<{ name: string }>;
};

let capturedScreens = new Map<string, ScreenOptions>();
let capturedNavigatorScreenOptions: Record<string, unknown> | undefined;
let lastBadgeInput: TabBadgeInput | null = null;
let mockBadgeCounts: TabBadgeCounts = { reviewBadgeCount: 0, planBadgeCount: 0 };
let access: WorkspaceAccess = 'farm';
let mockFilters = { projects: [] as string[], machines: [] as string[] };
let mockUpdateStatus: AppUpdateStatus = 'idle';
let mockCopilotEnabled = true;

function Tabs({
  children,
  screenOptions,
}: {
  children?: ReactNode;
  screenOptions?: Record<string, unknown>;
}) {
  capturedNavigatorScreenOptions = screenOptions;
  return React.createElement(React.Fragment, null, children);
}
function TabsScreen({ name, options }: { name: string; options: ScreenOptions }) {
  capturedScreens.set(name, options);
  return null;
}
Tabs.Screen = TabsScreen;
function ViewStub({ children }: { children?: ReactNode }) {
  return React.createElement(React.Fragment, null, children);
}
function Stub() {
  return null;
}
function IoniconsStub() {
  return null;
}

mock.module('expo-router', { namedExports: { Tabs, Redirect: Stub } });
mock.module('@expo/vector-icons', { namedExports: { Ionicons: IoniconsStub } });
mock.module('react-native', {
  namedExports: { View: ViewStub, StyleSheet: { hairlineWidth: 0.5 } },
});
mock.module('react-native-safe-area-context', {
  namedExports: { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
});
mock.module('../components/ConnectionBanner', { namedExports: { ConnectionBanner: Stub } });
mock.module('../hooks/useAppUpdates', {
  namedExports: {
    useAppUpdates: () => ({ status: mockUpdateStatus }),
    useAppUpdateStatus: () => mockUpdateStatus,
  },
});
mock.module('./haptics', {
  namedExports: { triggerSelectionHaptic: () => undefined, triggerImpactLight: () => undefined },
});
mock.module('./store-screenshot-mode', { namedExports: { isStoreScreenshotMode: false } });
mock.module('./theme', {
  namedExports: {
    colors: new Proxy({}, { get: () => '#000000' }),
    tabularNums: { fontVariant: ['tabular-nums'] },
  },
});
// The real module loads the whole protocol index for one string; the layout only redirects with it.
mock.module('./workspace-access', {
  namedExports: {
    opensOnlyOwnChat: (value: unknown) => value === 'native' || value === 'member',
    workspaceHome: () => '/native',
  },
});
mock.module('./use-workspace-render-access', {
  namedExports: { useWorkspaceRenderAccess: () => access },
});
mock.module('./tab-badges', {
  namedExports: {
    computeTabBadgeCounts: (input: TabBadgeInput) => {
      lastBadgeInput = input;
      return mockBadgeCounts;
    },
    formatTabBadge: (count: number) => (count > 99 ? '99+' : count > 0 ? count : undefined),
  },
});
const noopSubscribe = () => () => undefined;
mock.module('../store/runs', {
  namedExports: {
    useRunStore: Object.assign(
      <T>(selector: (state: { runs: readonly unknown[] }) => T) => selector({ runs: [] }),
      { getState: () => ({ runs: [] }), subscribe: noopSubscribe },
    ),
  },
});
mock.module('../store/fleet', {
  namedExports: {
    useFleetStore: Object.assign(
      <T>(selector: (state: { fleet: { slots: readonly unknown[] } | null }) => T) =>
        selector({ fleet: { slots: [] } }),
      { getState: () => ({ fleet: { slots: [] } }), subscribe: noopSubscribe },
    ),
  },
});
mock.module('../store/filters', {
  namedExports: {
    useFilterStore: Object.assign(
      <T>(selector: (state: { filters: { projects: string[]; machines: string[] } }) => T) =>
        selector({ filters: mockFilters }),
      { getState: () => ({ filters: mockFilters }), subscribe: noopSubscribe },
    ),
  },
});
mock.module('../store/feature-flags', {
  namedExports: {
    useFeatureFlagsStore: <T>(
      selector: (state: {
        flags: {
          copilot: boolean;
          copilotOverlay: boolean;
          devices: boolean;
          drops: boolean;
          alphaFeatures: boolean;
        };
      }) => T,
    ) =>
      selector({
        flags: {
          copilot: mockCopilotEnabled,
          copilotOverlay: mockCopilotEnabled,
          devices: true,
          drops: true,
          alphaFeatures: false,
        },
      }),
  },
});

async function layoutScreens(
  nextAccess: WorkspaceAccess,
  options?: {
    counts?: TabBadgeCounts;
    filters?: { projects: string[]; machines: string[] };
    updateStatus?: AppUpdateStatus;
    copilotEnabled?: boolean;
  },
) {
  access = nextAccess;
  mockBadgeCounts = options?.counts ?? { reviewBadgeCount: 0, planBadgeCount: 0 };
  mockFilters = options?.filters ?? { projects: [], machines: [] };
  mockUpdateStatus = options?.updateStatus ?? 'idle';
  mockCopilotEnabled = options?.copilotEnabled ?? true;
  capturedScreens = new Map();
  lastBadgeInput = null;
  const { default: TabLayout } = await import('../app/(tabs)/_layout');
  renderToStaticMarkup(React.createElement(TabLayout));
  return capturedScreens;
}

const linkOnly = ['fleet', 'prs', 'inbox', 'copilot', 'backlog', 'roadmap'];

test('with farm access, link-only screens stay reachable and out of the tab bar', async () => {
  const declared = await layoutScreens('farm');
  for (const name of linkOnly) {
    const options = declared.get(name);
    assert.ok(options, `${name} is declared`);
    // `href: null` is what Expo Router hides and redirects away from.
    assert.notEqual(options.href, null, `${name} must not be a hidden tab`);
    assert.equal(options.tabBarItemStyle?.display, 'none', `${name} has no tab-bar button`);
  }
  const tabBar = [...declared]
    .filter(([, options]) => options.href !== null && options.tabBarItemStyle?.display !== 'none')
    .map(([name]) => name);
  assert.deepEqual(tabBar, ['home', 'runs', 'workers', 'plan', 'advanced', 'settings']);
  assert.equal(declared.get('workers')?.title, 'Sessions');
  assert.equal(declared.get('workers')?.tabBarButtonTestID, 'companion-tab-terminals');
  assert.equal(declared.get('plan')?.title, 'Plan');
  assert.equal(declared.get('plan')?.tabBarButtonTestID, 'companion-tab-plan');
  assert.equal(declared.get('copilot')?.title, 'Co-Pilot');
  assert.equal(capturedNavigatorScreenOptions?.freezeOnBlur, true);
});

test('visible tabs use filled active icons and outline inactive icons', async () => {
  const declared = await layoutScreens('farm');
  const expected: Array<[string, string, string]> = [
    ['home', 'home', 'home-outline'],
    ['runs', 'play-circle', 'play-circle-outline'],
    ['workers', 'terminal', 'terminal-outline'],
    ['plan', 'layers', 'layers-outline'],
    ['advanced', 'ellipsis-horizontal-circle', 'ellipsis-horizontal-circle-outline'],
    ['settings', 'settings', 'settings-outline'],
  ];
  for (const [name, focusedIcon, unfocusedIcon] of expected) {
    const iconFn = declared.get(name)?.tabBarIcon;
    assert.ok(iconFn, `${name} defines tabBarIcon`);
    assert.equal(iconFn({ color: '#fff', size: 22, focused: true }).props.name, focusedIcon);
    assert.equal(iconFn({ color: '#888', size: 22, focused: false }).props.name, unfocusedIcon);
  }
});

test('Review and Plan tabs display filter-scoped live badges when farm tabs are active', async () => {
  const empty = await layoutScreens('farm');
  assert.equal(empty.get('runs')?.tabBarBadge, undefined);
  assert.equal(empty.get('plan')?.tabBarBadge, undefined);

  const populated = await layoutScreens('farm', {
    counts: { reviewBadgeCount: 4, planBadgeCount: 1 },
    filters: { projects: ['acme-app'], machines: ['laptop-1'] },
  });
  assert.equal(populated.get('runs')?.tabBarBadge, 4);
  assert.equal(populated.get('plan')?.tabBarBadge, 1);
  assert.deepEqual(lastBadgeInput?.selectedProjects, ['acme-app']);
  assert.deepEqual(lastBadgeInput?.selectedMachines, ['laptop-1']);

  const hidden = await layoutScreens('none', {
    counts: { reviewBadgeCount: 4, planBadgeCount: 1 },
  });
  assert.equal(hidden.get('runs')?.tabBarBadge, undefined);
  assert.equal(hidden.get('plan')?.tabBarBadge, undefined);
  assert.equal(lastBadgeInput, null);
});

test('without farm access, every farm screen stays hidden so the redirect applies', async () => {
  const declared = await layoutScreens('none');
  for (const name of [...linkOnly, 'home', 'runs', 'workers', 'plan', 'advanced'])
    assert.equal(declared.get(name)?.href, null, `${name} is hidden`);
  assert.notEqual(declared.get('settings')?.href, null);
});

test('Settings tab displays OTA update badge when an update is ready or errored', async () => {
  const idle = await layoutScreens('farm', { updateStatus: 'idle' });
  assert.equal(idle.get('settings')?.tabBarBadge, undefined);

  const ready = await layoutScreens('farm', { updateStatus: 'downloaded' });
  assert.equal(ready.get('settings')?.tabBarBadge, '1');

  const errored = await layoutScreens('farm', { updateStatus: 'error' });
  assert.equal(errored.get('settings')?.tabBarBadge, '!');
});

test('when Co-Pilot feature flag is disabled, the copilot tab is hidden with href: null', async () => {
  const disabled = await layoutScreens('farm', { copilotEnabled: false });
  assert.equal(disabled.get('copilot')?.href, null);
  assert.notEqual(disabled.get('fleet')?.href, null);
});
