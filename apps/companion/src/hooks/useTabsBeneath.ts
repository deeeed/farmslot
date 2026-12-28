import { useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useRef } from 'react';

import { type RootStack, useStoredStack } from './useStoredStack';

/**
 * Keeps the tabs under a root-stack screen, so header Back, the swipe and Android Back all have
 * somewhere to go. They are missing after a cold open, and after a link into the tabs moved the
 * one tab navigator above this screen and Back removed it. They return where this screen last saw
 * them, on the same tab and view parameters, or at the bottom on `fallbackTab`.
 */
export function useTabsBeneath(enabled: boolean, fallbackTab: string) {
  const navigation = useNavigation<RootStack>();
  const tabsStored = useStoredStack((state) => state.routeNames.includes('(tabs)'));
  const origin = useRef<{ tab: { name: string; params?: object }; screensAbove: number }>({
    tab: { name: fallbackTab },
    screensAbove: Infinity,
  });
  useFocusEffect(
    useCallback(() => {
      if (!enabled || !tabsStored) return;
      const state = navigation.getState();
      const at = state.routes.slice(0, state.index).findIndex((route) => route.name === '(tabs)');
      if (at !== -1) {
        const tabs = state.routes[at].state;
        const tab = tabs?.routes[tabs.index ?? 0] ?? origin.current.tab;
        origin.current = {
          tab: { name: tab.name, params: tab.params },
          screensAbove: state.index - at,
        };
        return;
      }
      const index = state.index + 1;
      navigation.reset({
        ...state,
        index,
        // The router mints a key for a route without one.
        routes: state.routes.toSpliced(Math.max(0, index - origin.current.screensAbove), 0, {
          key: '',
          name: '(tabs)',
          state: { routes: [origin.current.tab] },
        }),
      });
    }, [enabled, navigation, tabsStored]),
  );
}
