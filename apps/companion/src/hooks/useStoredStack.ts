import { type NativeStackNavigationProp, useNavigation } from 'expo-router';
import { useCallback, useSyncExternalStore } from 'react';

export type RootStack = NativeStackNavigationProp<Record<string, object | undefined>>;

/**
 * Reads the root stack as the router has stored it. When access changes, the stack shows its new
 * routes one step before it stores them, and the router drops a reset or redirect sent in between.
 * Wait on this before sending one from a screen that can mount in that step.
 */
export function useStoredStack(
  select: (state: ReturnType<RootStack['getState']>) => boolean,
): boolean {
  const navigation = useNavigation<RootStack>();
  const subscribe = useCallback(
    (changed: () => void) => navigation.addListener('state', changed),
    [navigation],
  );
  const read = () => select(navigation.getState());
  return useSyncExternalStore(subscribe, read, read);
}
