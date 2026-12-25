import { type NativeStackNavigationProp, useFocusEffect, useNavigation } from 'expo-router';
import { useCallback, useRef } from 'react';

type RootStack = NativeStackNavigationProp<Record<string, object | undefined>>;

/**
 * Keeps the tabs under a root-stack screen, so header Back, the swipe and Android Back all have
 * somewhere to go. They are missing after a cold open, and after a link into the tabs moved the
 * one tab navigator above this screen and Back removed it. They return on the tab this screen was
 * opened over, with its view parameters, or on `fallbackTab`.
 */
export function useTabsBeneath(enabled: boolean, fallbackTab: string) {
  const navigation = useNavigation<RootStack>();
  const originTab = useRef<{ name: string; params?: object }>({ name: fallbackTab });
  useFocusEffect(
    useCallback(() => {
      if (!enabled) return;
      const state = navigation.getState();
      const tabs = state.routes.slice(0, state.index).find((route) => route.name === '(tabs)');
      if (tabs) {
        const tab = tabs.state?.routes[tabs.state.index ?? 0];
        if (tab) originTab.current = { name: tab.name, params: tab.params };
        return;
      }
      navigation.reset({
        ...state,
        index: state.index + 1,
        routes: [
          // The router mints a key for a route without one.
          { key: '', name: '(tabs)', state: { routes: [originTab.current] } },
          ...state.routes,
        ],
      });
    }, [enabled, navigation]),
  );
}
