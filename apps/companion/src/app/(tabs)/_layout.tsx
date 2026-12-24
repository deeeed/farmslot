import { Ionicons } from '@expo/vector-icons';
import { Redirect, Tabs } from 'expo-router';
import React, { useCallback, useRef, useSyncExternalStore } from 'react';
import { type ColorValue, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { RunListRow, SlotStatus } from '@farmslot/protocol';

import { ConnectionBanner } from '../../components/ConnectionBanner';
import { OfflineShown } from '../../components/offline-shown';
import { useAppUpdateStatus } from '../../hooks/useAppUpdates';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { isStoreScreenshotMode } from '../../lib/store-screenshot-mode';
import { computeTabBadgeCounts, formatTabBadge } from '../../lib/tab-badges';
import { colors, tabularNums } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { opensOnlyOwnChat, workspaceHome } from '../../lib/workspace-access';
import { resolveSettingsTabBadge } from '../../store/app-updates-model';
import { useFeatureFlagsStore } from '../../store/feature-flags';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useRunStore } from '../../store/runs';

const EMPTY_RUNS: readonly RunListRow[] = [];
const EMPTY_SLOTS: readonly SlotStatus[] = [];
const EMPTY_STRINGS: readonly string[] = [];

interface TabBadgeSnapshot {
  reviewBadge: number | string | undefined;
  planBadge: number | string | undefined;
}

const EMPTY_TAB_BADGES: TabBadgeSnapshot = {
  reviewBadge: undefined,
  planBadge: undefined,
};

function useTabBadges(farmTabs: boolean): TabBadgeSnapshot {
  const cacheRef = useRef<{
    farmTabs: boolean;
    runs: readonly RunListRow[];
    slots: readonly SlotStatus[];
    projects: readonly string[];
    machines: readonly string[];
    snapshot: TabBadgeSnapshot;
  }>({
    farmTabs: false,
    runs: EMPTY_RUNS,
    slots: EMPTY_SLOTS,
    projects: EMPTY_STRINGS,
    machines: EMPTY_STRINGS,
    snapshot: EMPTY_TAB_BADGES,
  });

  const getSnapshot = useCallback((): TabBadgeSnapshot => {
    if (!farmTabs) return EMPTY_TAB_BADGES;
    const runs = useRunStore.getState().runs;
    const slots = useFleetStore.getState().fleet?.slots ?? EMPTY_SLOTS;
    const filters = useFilterStore.getState().filters;
    const cached = cacheRef.current;
    if (
      cached.farmTabs &&
      cached.runs === runs &&
      cached.slots === slots &&
      cached.projects === filters.projects &&
      cached.machines === filters.machines
    ) {
      return cached.snapshot;
    }
    const counts = computeTabBadgeCounts({
      runs,
      slots,
      selectedProjects: filters.projects,
      selectedMachines: filters.machines,
    });
    const reviewBadge = formatTabBadge(counts.reviewBadgeCount);
    const planBadge = formatTabBadge(counts.planBadgeCount);
    const nextSnapshot =
      cached.snapshot.reviewBadge === reviewBadge && cached.snapshot.planBadge === planBadge
        ? cached.snapshot
        : { reviewBadge, planBadge };
    cacheRef.current = {
      farmTabs: true,
      runs,
      slots,
      projects: filters.projects,
      machines: filters.machines,
      snapshot: nextSnapshot,
    };
    return nextSnapshot;
  }, [farmTabs]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!farmTabs) return () => {};
      let scheduled = false;
      let disposed = false;
      const check = () => {
        if (scheduled || disposed) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (disposed) return;
          const previous = cacheRef.current.snapshot;
          const next = getSnapshot();
          if (next !== previous) onStoreChange();
        });
      };
      const stopRuns = useRunStore.subscribe(check);
      const stopFleet = useFleetStore.subscribe(check);
      const stopFilters = useFilterStore.subscribe(check);
      return () => {
        disposed = true;
        stopRuns();
        stopFleet();
        stopFilters();
      };
    },
    [farmTabs, getSnapshot],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

// React Navigation passes tab icons a string; RN 0.88 widened ColorValue to null and numbers.
const tabIconColor = (color: ColorValue) => (typeof color === 'string' ? color : undefined);

type TabIconProps = { color: ColorValue; size: number; focused: boolean };
const tabIcon =
  (name: 'home' | 'play-circle' | 'terminal') =>
  ({ color, size, focused }: TabIconProps) => (
    <Ionicons
      name={focused ? name : (`${name}-outline` as const)}
      size={size}
      color={tabIconColor(color)}
    />
  );

const farmTab = (farmTabs: boolean) => ({ href: farmTabs ? undefined : null });

// Screens opened from links (Advanced, PR links, notifications) and never from the tab bar.
// Expo Router 58 turns `href: null` into a hidden tab and replaces a focused hidden tab with the
// first visible one, so with farm access these only drop their tab-bar button. Without it they
// stay hidden, and the redirect is what keeps them out of reach.
const linkOnlyTab = (farmTabs: boolean) =>
  farmTabs ? { tabBarItemStyle: { display: 'none' as const } } : { href: null };

export default function TabLayout() {
  const insets = useSafeAreaInsets();
  const access = useWorkspaceRenderAccess();
  const copilotEnabled = useFeatureFlagsStore((s) => s.flags.copilot);
  const updateStatus = useAppUpdateStatus();
  const settingsBadge = isStoreScreenshotMode ? null : resolveSettingsTabBadge(updateStatus);
  const farmTabs = isStoreScreenshotMode || access === 'farm';
  const { reviewBadge, planBadge } = useTabBadges(farmTabs);
  if (!isStoreScreenshotMode && opensOnlyOwnChat(access)) {
    return <Redirect href={workspaceHome(access)} />;
  }
  const connectedHeader = (
    <View style={{ paddingTop: insets.top, backgroundColor: colors.bgSurface }}>
      <ConnectionBanner />
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.bgBase }}>
      {/* Every tab renders a ConnectionBanner directly or inside CollapsibleHeaderBar. */}
      <OfflineShown.Provider value={true}>
        <Tabs
          screenListeners={{
            tabPress: () => {
              triggerSelectionHaptic();
            },
          }}
          screenOptions={{
            freezeOnBlur: true,
            tabBarActiveTintColor: colors.accent,
            tabBarInactiveTintColor: colors.textMuted,
            tabBarLabelStyle: {
              fontWeight: '600',
            },
            tabBarStyle: {
              backgroundColor: colors.bgSurface,
              borderTopColor: colors.borderSubtle,
              borderTopWidth: StyleSheet.hairlineWidth,
            },
            headerStyle: {
              backgroundColor: colors.bgSurface,
            },
            headerTintColor: colors.textPrimary,
            sceneStyle: { backgroundColor: colors.bgBase },
          }}
        >
          <Tabs.Screen
            name="home"
            options={{
              title: 'Home',
              ...farmTab(farmTabs),
              tabBarButtonTestID: 'companion-tab-home',
              tabBarIcon: tabIcon('home'),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="runs"
            options={{
              title: 'Runs',
              ...farmTab(farmTabs),
              tabBarButtonTestID: 'companion-tab-review',
              tabBarBadge: reviewBadge,
              tabBarBadgeStyle: {
                ...tabularNums,
                backgroundColor: colors.accent,
                color: colors.bgBase,
                fontSize: 10,
                fontWeight: '800',
              },
              tabBarIcon: tabIcon('play-circle'),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="fleet"
            options={{
              title: 'Fleet',
              ...linkOnlyTab(farmTabs),
              tabBarIcon: ({ color, size, focused }) => (
                <Ionicons
                  name={focused ? 'grid' : 'grid-outline'}
                  size={size}
                  color={tabIconColor(color)}
                />
              ),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="workers"
            options={{
              title: 'Sessions',
              href: farmTabs ? undefined : null,
              tabBarButtonTestID: 'companion-tab-terminals',
              tabBarIcon: tabIcon('terminal'),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="plan"
            options={{
              title: 'Plan',
              href: farmTabs ? undefined : null,
              tabBarButtonTestID: 'companion-tab-plan',
              tabBarBadge: planBadge,
              tabBarBadgeStyle: {
                ...tabularNums,
                backgroundColor: colors.statusWarn,
                color: colors.bgBase,
                fontSize: 10,
                fontWeight: '800',
              },
              tabBarIcon: ({ color, size, focused }) => (
                <Ionicons
                  name={focused ? 'layers' : 'layers-outline'}
                  size={size}
                  color={tabIconColor(color)}
                />
              ),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="prs"
            options={{
              title: 'PRs',
              ...linkOnlyTab(farmTabs),
              tabBarIcon: ({ color, size }) => (
                <Ionicons name="git-pull-request-outline" size={size} color={tabIconColor(color)} />
              ),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="copilot"
            options={{
              title: 'Co-Pilot',
              ...linkOnlyTab(farmTabs && copilotEnabled),
              tabBarIcon: ({ color, size }) => (
                <Ionicons
                  name="chatbubble-ellipses-outline"
                  size={size}
                  color={tabIconColor(color)}
                />
              ),
              header: () => connectedHeader,
            }}
          />
          <Tabs.Screen
            name="backlog"
            options={{
              title: 'Backlog',
              ...linkOnlyTab(farmTabs),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="roadmap"
            options={{
              title: 'Roadmap',
              ...linkOnlyTab(farmTabs),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="inbox"
            options={{
              title: 'Inbox',
              ...linkOnlyTab(farmTabs),
              tabBarIcon: ({ color, size }) => (
                <Ionicons name="mail-outline" size={size} color={tabIconColor(color)} />
              ),
              headerShown: false,
            }}
          />
          <Tabs.Screen
            name="advanced"
            options={{
              title: 'Advanced',
              href: farmTabs ? undefined : null,
              tabBarButtonTestID: 'companion-tab-advanced',
              tabBarIcon: ({ color, size, focused }) => (
                <Ionicons
                  name={
                    focused ? 'ellipsis-horizontal-circle' : 'ellipsis-horizontal-circle-outline'
                  }
                  size={size}
                  color={tabIconColor(color)}
                />
              ),
              header: () => connectedHeader,
            }}
          />
          <Tabs.Screen
            name="settings"
            options={{
              title: 'Settings',
              tabBarButtonTestID: 'companion-tab-settings',
              tabBarBadge: settingsBadge?.badge,
              tabBarBadgeStyle: {
                ...tabularNums,
                backgroundColor:
                  settingsBadge?.tone === 'error' ? colors.statusFail : colors.accent,
                color: colors.bgBase,
                fontSize: 10,
                fontWeight: '800',
              },
              tabBarIcon: ({ color, size, focused }) => (
                <Ionicons
                  name={focused ? 'settings' : 'settings-outline'}
                  size={size}
                  color={tabIconColor(color)}
                />
              ),
              headerShown: false,
            }}
          />
        </Tabs>
      </OfflineShown.Provider>
    </View>
  );
}
