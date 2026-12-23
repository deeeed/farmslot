import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, useWindowDimensions } from 'react-native';
import { Gesture } from 'react-native-gesture-handler';
import { runOnJS, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const SIZE = 48;
const MARGIN = 12;
const POSITION_KEY = '@farmslot:copilotFabPosition';

export interface FloatingActionPoint {
  x: number;
  y: number;
}

export interface FloatingActionBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export function computeFloatingBounds(input: {
  width: number;
  height: number;
  insets: { top: number; right: number; bottom: number; left: number };
  keyboardTop: number;
  tabRoute: boolean;
  composerHeight: number;
}): FloatingActionBounds {
  const minX = MARGIN + input.insets.left;
  const minY = MARGIN + input.insets.top;
  return {
    minX,
    maxX: Math.max(minX, input.width - input.insets.right - MARGIN - SIZE),
    minY,
    maxY: Math.max(
      minY,
      Math.min(input.height, input.keyboardTop) -
        input.insets.bottom -
        MARGIN -
        (input.tabRoute ? 76 : 96) -
        input.composerHeight -
        SIZE,
    ),
  };
}

export function clampFloatingPoint(
  point: FloatingActionPoint,
  bounds: FloatingActionBounds,
): FloatingActionPoint {
  'worklet';
  return {
    x: Math.min(bounds.maxX, Math.max(bounds.minX, point.x)),
    y: Math.min(bounds.maxY, Math.max(bounds.minY, point.y)),
  };
}

function storedPosition(raw: string): FloatingActionPoint | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null; // A malformed convenience preference falls back to the visible default.
  }
  return value &&
    typeof value === 'object' &&
    'x' in value &&
    'y' in value &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y)
    ? { x: value.x, y: value.y }
    : null;
}

export function useFloatingActionPosition(pathname: string, composerHeight = 0) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [keyboardTop, setKeyboardTop] = useState(Number.POSITIVE_INFINITY);
  const [position, setPosition] = useState<FloatingActionPoint | null>(null);
  const persistenceError = useRef<string | null>(null);
  const loadedPosition = useRef(false);
  const tabRoute =
    /^\/(home|runs|fleet|prs|inbox|settings|advanced|backlog|roadmap|copilot|workers)(\/|$)/.test(
      pathname,
    );

  const bounds = useMemo(
    () =>
      computeFloatingBounds({
        width,
        height,
        insets,
        keyboardTop,
        tabRoute,
        composerHeight,
      }),
    [composerHeight, height, insets, keyboardTop, tabRoute, width],
  );
  const clamp = useCallback(
    (point: FloatingActionPoint): FloatingActionPoint => clampFloatingPoint(point, bounds),
    [bounds],
  );
  const defaultPosition = useMemo(() => clamp({ x: width, y: height }), [clamp, height, width]);
  const current = position ?? defaultPosition;

  const translateX = useSharedValue(current.x);
  const translateY = useSharedValue(current.y);
  const startX = useSharedValue(current.x);
  const startY = useSharedValue(current.y);
  const dragging = useSharedValue(false);
  const committed = useSharedValue(false);
  const minX = useSharedValue(bounds.minX);
  const maxX = useSharedValue(bounds.maxX);
  const minY = useSharedValue(bounds.minY);
  const maxY = useSharedValue(bounds.maxY);

  useEffect(() => {
    minX.value = bounds.minX;
    maxX.value = bounds.maxX;
    minY.value = bounds.minY;
    maxY.value = bounds.maxY;
  }, [bounds.maxX, bounds.maxY, bounds.minX, bounds.minY, maxX, maxY, minX, minY]);

  useEffect(() => {
    setPosition((point) => (point ? clamp(point) : point));
  }, [clamp]);

  useEffect(() => {
    if (!dragging.value) {
      translateX.value = current.x;
      translateY.value = current.y;
    }
  }, [current.x, current.y, dragging, translateX, translateY]);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) =>
      setKeyboardTop(event.endCoordinates.screenY),
    );
    const hide = Keyboard.addListener('keyboardDidHide', () =>
      setKeyboardTop(Number.POSITIVE_INFINITY),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  useEffect(() => {
    if (loadedPosition.current) return;
    loadedPosition.current = true;
    let disposed = false;
    AsyncStorage.getItem(POSITION_KEY).then(
      (raw) => {
        if (disposed || !raw) return;
        const point = storedPosition(raw);
        if (point) setPosition(clamp(point));
      },
      (error: unknown) => {
        // Position persistence is optional; keep the usable default on storage failure.
        persistenceError.current = String(error);
      },
    );
    return () => {
      disposed = true;
    };
  }, [clamp]);

  const persist = useCallback((point: FloatingActionPoint) => {
    AsyncStorage.setItem(POSITION_KEY, JSON.stringify(point)).then(
      () => {
        persistenceError.current = null;
      },
      (error: unknown) => {
        // Drag already moved the button; storage failure retains that in-memory point.
        persistenceError.current = String(error);
      },
    );
  }, []);

  const commitPosition = useCallback(
    (x: number, y: number) => {
      const point = clamp({ x, y });
      setPosition(point);
      persist(point);
    },
    [clamp, persist],
  );

  // Drag stays 100% on the UI thread via shared values; JS state & AsyncStorage update only on release.
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(6)
        .onStart(() => {
          'worklet';
          dragging.value = true;
          committed.value = false;
          startX.value = translateX.value;
          startY.value = translateY.value;
        })
        .onUpdate((event) => {
          'worklet';
          translateX.value = Math.min(
            maxX.value,
            Math.max(minX.value, startX.value + event.translationX),
          );
          translateY.value = Math.min(
            maxY.value,
            Math.max(minY.value, startY.value + event.translationY),
          );
        })
        .onEnd(() => {
          'worklet';
          const finalX = Math.min(maxX.value, Math.max(minX.value, translateX.value));
          const finalY = Math.min(maxY.value, Math.max(minY.value, translateY.value));
          translateX.value = finalX;
          translateY.value = finalY;
          committed.value = true;
          runOnJS(commitPosition)(finalX, finalY);
        })
        .onFinalize(() => {
          'worklet';
          if (dragging.value && !committed.value) {
            const finalX = Math.min(maxX.value, Math.max(minX.value, translateX.value));
            const finalY = Math.min(maxY.value, Math.max(minY.value, translateY.value));
            translateX.value = finalX;
            translateY.value = finalY;
            runOnJS(commitPosition)(finalX, finalY);
          }
          dragging.value = false;
        }),
    [
      commitPosition,
      committed,
      dragging,
      maxX,
      maxY,
      minX,
      minY,
      startX,
      startY,
      translateX,
      translateY,
    ],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }, { translateY: translateY.value }],
  }));

  return { panGesture, animatedStyle };
}
