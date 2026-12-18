import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, BackHandler } from 'react-native';

import { activeSheetRegistry } from './bottom-sheet-model';

export function useReduceMotionPreference(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof AccessibilityInfo?.isReduceMotionEnabled !== 'function') return;
    let active = true;
    const sub =
      typeof AccessibilityInfo.addEventListener === 'function'
        ? AccessibilityInfo.addEventListener('reduceMotionChanged', (next) => {
            if (active) setReduced(Boolean(next));
          })
        : null;
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (active) setReduced(Boolean(value));
    });
    return () => {
      active = false;
      sub?.remove();
    };
  }, []);
  return reduced;
}

export function useBottomSheetLifecycle(
  visible: boolean,
  dismissible: boolean,
  onClose: () => void,
) {
  const sheetIdRef = useRef<symbol | null>(null);
  if (!sheetIdRef.current) sheetIdRef.current = Symbol('bottom-sheet');

  useEffect(() => {
    if (!visible || !sheetIdRef.current) return;
    return activeSheetRegistry.open(sheetIdRef.current);
  }, [visible]);

  useEffect(() => {
    if (!visible || typeof BackHandler?.addEventListener !== 'function') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (dismissible) onClose();
      return true;
    });
    return () => subscription.remove();
  }, [dismissible, onClose, visible]);
}
