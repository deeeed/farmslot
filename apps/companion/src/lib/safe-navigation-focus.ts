import { NavigationContext } from 'expo-router/build/react-navigation/core/NavigationContext';
import { IsFocusedContext } from 'expo-router/build/react-navigation/core/useIsFocused';
import { useContext, useEffect, useState } from 'react';

/**
 * Focus-aware hook that works both inside Expo Router screens and in root-level
 * overlays/modals rendered outside a screen navigator (where `useIsFocused()` throws).
 */
export function useSafeIsFocused(fallback = true): boolean {
  const focusedContext = useContext(IsFocusedContext);
  const navigation = useContext(NavigationContext);
  const [navFocused, setNavFocused] = useState<boolean>(() =>
    navigation ? navigation.isFocused() : fallback,
  );

  useEffect(() => {
    if (focusedContext !== undefined || !navigation) return;
    setNavFocused(navigation.isFocused());
    const unsubscribeFocus = navigation.addListener('focus', () => setNavFocused(true));
    const unsubscribeBlur = navigation.addListener('blur', () => setNavFocused(false));
    return () => {
      unsubscribeFocus();
      unsubscribeBlur();
    };
  }, [focusedContext, navigation]);

  if (focusedContext !== undefined) return focusedContext;
  if (navigation) return navFocused;
  return fallback;
}

/**
 * Focus-effect hook that safely degrades to a plain `useEffect` when rendered outside
 * a screen navigator (for example in root overlays/modals where `useFocusEffect()` throws).
 */
export function useSafeFocusEffect(effect: () => void | (() => void), enabled = true): void {
  const navigation = useContext(NavigationContext);

  useEffect(() => {
    if (!enabled) return;
    if (!navigation) {
      const cleanup = effect();
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    }

    let isFocused = false;
    let cleanup: void | (() => void);

    const runEffect = () => {
      const destroy = effect();
      return typeof destroy === 'function' ? destroy : undefined;
    };

    if (navigation.isFocused()) {
      cleanup = runEffect();
      isFocused = true;
    }

    const unsubscribeFocus = navigation.addListener('focus', () => {
      if (isFocused) return;
      if (typeof cleanup === 'function') cleanup();
      cleanup = runEffect();
      isFocused = true;
    });

    const unsubscribeBlur = navigation.addListener('blur', () => {
      if (typeof cleanup === 'function') cleanup();
      cleanup = undefined;
      isFocused = false;
    });

    return () => {
      if (typeof cleanup === 'function') cleanup();
      unsubscribeFocus();
      unsubscribeBlur();
    };
  }, [effect, enabled, navigation]);
}
