import { useCallback, useEffect, useState } from 'react';

import {
  type AsyncStorageLike,
  loadNativeDisplayMode,
  type NativeDisplayMode,
  nextNativeDisplayMode,
  saveNativeDisplayMode,
} from '../../lib/native-display-mode';

async function resolveDefaultStorage(): Promise<AsyncStorageLike | null> {
  try {
    const mod = await import('@react-native-async-storage/async-storage');
    const storage = mod.default;
    if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
      return storage;
    }
    return null;
  } catch {
    return null;
  }
}

export interface NativeDisplayModeController {
  mode: NativeDisplayMode;
  setMode: (next: NativeDisplayMode) => void;
  cycleMode: () => void;
}

/**
 * Persisted conversation display mode (`quiet` | `standard` | `verbose`), defaulting to `standard`.
 * Uses lazy AsyncStorage resolution so unit tests running in Node never fail on native module imports.
 */
export function useNativeDisplayMode(storage?: AsyncStorageLike): NativeDisplayModeController {
  const [mode, setModeState] = useState<NativeDisplayMode>('standard');

  useEffect(() => {
    let active = true;
    void (async () => {
      const target = storage ?? (await resolveDefaultStorage());
      if (!target || !active) return;
      const loaded = await loadNativeDisplayMode(target);
      if (active) setModeState(loaded);
    })();
    return () => {
      active = false;
    };
  }, [storage]);

  const setMode = useCallback(
    (next: NativeDisplayMode) => {
      setModeState(next);
      void (async () => {
        const target = storage ?? (await resolveDefaultStorage());
        if (target) await saveNativeDisplayMode(target, next);
      })();
    },
    [storage],
  );

  const cycleMode = useCallback(() => {
    setModeState((current) => {
      const next = nextNativeDisplayMode(current);
      void (async () => {
        const target = storage ?? (await resolveDefaultStorage());
        if (target) await saveNativeDisplayMode(target, next);
      })();
      return next;
    });
  }, [storage]);

  return { mode, setMode, cycleMode };
}
