export const BOTTOM_SHEET_DISMISS_VELOCITY_Y = 600;
export const BOTTOM_SHEET_DISMISS_FRACTION = 0.25;
export const BOTTOM_SHEET_DISMISS_MAX_DISTANCE = 140;
export const BOTTOM_SHEET_DEFAULT_DETENTS = [0.6, 0.88] as const;
/** Corner radius of every sheet; floating cards reuse it for their bottom corners. */
export const BOTTOM_SHEET_CORNER_RADIUS = 18;
export const BOTTOM_SHEET_UPWARD_RESISTANCE = 0.16;
export const BOTTOM_SHEET_TIMING_DURATION_MS = 220;
export const BOTTOM_SHEET_REDUCED_MOTION_DURATION_MS = 0;

export const BOTTOM_SHEET_SPRING_CONFIG = {
  damping: 24,
  stiffness: 260,
  mass: 0.9,
  overshootClamping: false,
} as const;

export interface BottomSheetMotionTransition {
  mode: 'instant' | 'spring';
  durationMs: number;
  useSpring: boolean;
}

export interface BottomSheetDragFrame {
  translateY: number;
  sheetHeight: number | null;
  backdropOpacity: number;
}

export type BottomSheetReleaseDecision =
  | { action: 'dismiss' }
  | { action: 'snap'; detentIndex: number; targetHeight: number | null };

export function clampBottomSheetValue(value: number, min: number, max: number): number {
  'worklet';
  if (!Number.isFinite(value)) return min;
  if (max <= min) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Dismiss threshold: `min(25% of sheet height, 140px)`. */
export function computeDismissThreshold(sheetHeight: number): number {
  'worklet';
  if (!Number.isFinite(sheetHeight) || sheetHeight <= 0) {
    return BOTTOM_SHEET_DISMISS_MAX_DISTANCE;
  }
  return Math.min(sheetHeight * BOTTOM_SHEET_DISMISS_FRACTION, BOTTOM_SHEET_DISMISS_MAX_DISTANCE);
}

/** Rubber-band resistance when dragging upward past the sheet's maximum height. */
export function applyUpwardResistance(negativeDeltaY: number): number {
  'worklet';
  if (!Number.isFinite(negativeDeltaY) || negativeDeltaY >= 0) return 0;
  return negativeDeltaY * BOTTOM_SHEET_UPWARD_RESISTANCE;
}

/** Converts fractional detents (e.g. `[0.6, 0.88]`) into sorted pixel heights. */
export function computeDetentHeights(
  viewportHeight: number,
  detents?: readonly number[],
): number[] {
  'worklet';
  if (!detents || detents.length === 0 || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return [];
  }
  const heights: number[] = [];
  for (let i = 0; i < detents.length; i += 1) {
    const fraction = clampBottomSheetValue(detents[i] ?? 0, 0.1, 0.98);
    heights.push(Math.round(viewportHeight * fraction));
  }
  heights.sort((a, b) => a - b);
  return heights;
}

/** Backdrop opacity `[0, maxOpacity]` bound directly to downward drag progress. */
export function computeBackdropOpacity(params: {
  dragY: number;
  sheetHeight: number;
  maxOpacity?: number;
}): number {
  'worklet';
  const maxOpacity =
    params.maxOpacity !== undefined && Number.isFinite(params.maxOpacity)
      ? clampBottomSheetValue(params.maxOpacity, 0, 1)
      : 1;
  if (!Number.isFinite(params.dragY) || params.dragY <= 0) return maxOpacity;
  if (!Number.isFinite(params.sheetHeight) || params.sheetHeight <= 0) return 0;
  const progress = clampBottomSheetValue(1 - params.dragY / params.sheetHeight, 0, 1);
  return progress * maxOpacity;
}

/** True when downward pull-to-dismiss may engage over a nested scrollable view. */
export function canStartScrollDismiss(scrollOffsetY: number, translationY: number): boolean {
  'worklet';
  if (!Number.isFinite(translationY) || translationY <= 0) return false;
  if (!Number.isFinite(scrollOffsetY)) return true;
  return scrollOffsetY <= 0;
}

/** Single-detent dismiss predicate: `velocityY > 600` or `translationY > min(25% height, 140px)`. */
export function shouldDismissSheet(params: {
  translationY: number;
  velocityY: number;
  sheetHeight: number;
}): boolean {
  'worklet';
  const velocityY = Number.isFinite(params.velocityY) ? params.velocityY : 0;
  const translationY = Number.isFinite(params.translationY) ? params.translationY : 0;
  if (velocityY > BOTTOM_SHEET_DISMISS_VELOCITY_Y) return true;
  return translationY > computeDismissThreshold(params.sheetHeight);
}

/** Computes 1:1 UI-thread frame state during an active vertical drag gesture. */
export function computeDragFrame(params: {
  translationY: number;
  sheetHeight: number;
  startHeight: number;
  detentHeights: readonly number[];
  maxBackdropOpacity?: number;
}): BottomSheetDragFrame {
  'worklet';
  const dy = Number.isFinite(params.translationY) ? params.translationY : 0;
  const maxOpacity = params.maxBackdropOpacity ?? 1;

  if (params.detentHeights.length >= 2) {
    const lowHeight = params.detentHeights[0] ?? params.sheetHeight;
    const highHeight = params.detentHeights[params.detentHeights.length - 1] ?? params.sheetHeight;
    const baseHeight =
      Number.isFinite(params.startHeight) && params.startHeight > 0
        ? params.startHeight
        : highHeight;
    const desiredHeight = baseHeight - dy;

    if (desiredHeight >= lowHeight) {
      const clampedHeight = clampBottomSheetValue(desiredHeight, lowHeight, highHeight);
      const overshoot =
        desiredHeight > highHeight ? applyUpwardResistance(highHeight - desiredHeight) : 0;
      return {
        translateY: overshoot,
        sheetHeight: clampedHeight,
        backdropOpacity: maxOpacity,
      };
    }

    const dismissDragY = lowHeight - desiredHeight;
    return {
      translateY: dismissDragY,
      sheetHeight: lowHeight,
      backdropOpacity: computeBackdropOpacity({
        dragY: dismissDragY,
        sheetHeight: lowHeight,
        maxOpacity,
      }),
    };
  }

  const translateY = dy >= 0 ? dy : applyUpwardResistance(dy);
  return {
    translateY,
    sheetHeight: null,
    backdropOpacity: computeBackdropOpacity({
      dragY: Math.max(0, translateY),
      sheetHeight: params.sheetHeight,
      maxOpacity,
    }),
  };
}

/** Resolves whether a released drag dismisses the sheet or snaps to a detent. */
export function resolveSheetRelease(params: {
  translationY: number;
  velocityY: number;
  sheetHeight: number;
  startHeight: number;
  startDetentIndex: number;
  detentHeights: readonly number[];
}): BottomSheetReleaseDecision {
  'worklet';
  const dy = Number.isFinite(params.translationY) ? params.translationY : 0;
  const vy = Number.isFinite(params.velocityY) ? params.velocityY : 0;

  if (params.detentHeights.length >= 2) {
    const lowHeight = params.detentHeights[0] ?? params.sheetHeight;
    const highHeight = params.detentHeights[params.detentHeights.length - 1] ?? params.sheetHeight;
    const baseHeight =
      Number.isFinite(params.startHeight) && params.startHeight > 0
        ? params.startHeight
        : (params.detentHeights[params.startDetentIndex] ?? highHeight);
    const projectedHeight = baseHeight - dy;
    const dismissDragY = Math.max(0, lowHeight - projectedHeight);
    const midpoint = (lowHeight + highHeight) / 2;

    if (dismissDragY > computeDismissThreshold(lowHeight)) {
      return { action: 'dismiss' };
    }
    if (vy > BOTTOM_SHEET_DISMISS_VELOCITY_Y) {
      if (params.startDetentIndex <= 0 || dismissDragY > 0) {
        return { action: 'dismiss' };
      }
      return { action: 'snap', detentIndex: 0, targetHeight: lowHeight };
    }
    if (vy < -BOTTOM_SHEET_DISMISS_VELOCITY_Y) {
      return {
        action: 'snap',
        detentIndex: params.detentHeights.length - 1,
        targetHeight: highHeight,
      };
    }
    if (projectedHeight >= midpoint) {
      return {
        action: 'snap',
        detentIndex: params.detentHeights.length - 1,
        targetHeight: highHeight,
      };
    }
    return { action: 'snap', detentIndex: 0, targetHeight: lowHeight };
  }

  if (shouldDismissSheet({ translationY: dy, velocityY: vy, sheetHeight: params.sheetHeight })) {
    return { action: 'dismiss' };
  }
  return { action: 'snap', detentIndex: 0, targetHeight: null };
}

/** Honors OS Reduce Motion preference for sheet open/snap/dismiss transitions. */
export function resolveMotionTransition(reducedMotion: boolean): BottomSheetMotionTransition {
  'worklet';
  if (reducedMotion) {
    return {
      mode: 'instant',
      durationMs: BOTTOM_SHEET_REDUCED_MOTION_DURATION_MS,
      useSpring: false,
    };
  }
  return {
    mode: 'spring',
    durationMs: BOTTOM_SHEET_TIMING_DURATION_MS,
    useSpring: true,
  };
}

export interface ActiveSheetRegistry {
  open(id: symbol): () => void;
  close(id: symbol): void;
  getCount(): number;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

/**
 * Leak-proof registry of currently open `<BottomSheet>` instances.
 * Backed by a `Set<symbol>` so repeated releases, unmount cleanup, and concurrent
 * nested sheets never drift negative or get stuck above zero.
 */
export function createActiveSheetRegistry(): ActiveSheetRegistry {
  const activeIds = new Set<symbol>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const close = (id: symbol) => {
    if (!activeIds.delete(id)) return;
    notify();
  };

  return {
    open(id: symbol) {
      if (!activeIds.has(id)) {
        activeIds.add(id);
        notify();
      }
      return () => close(id);
    },
    close,
    getCount: () => activeIds.size,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset() {
      if (activeIds.size === 0) return;
      activeIds.clear();
      notify();
    },
  };
}

export const activeSheetRegistry = createActiveSheetRegistry();

/**
 * FloatingQuickActions hides its floating FAB whenever its own overlay is open OR
 * any `<BottomSheet>` across the app is currently mounted and open.
 */
export function shouldHideFloatingQuickActions(params: {
  selfOpen: boolean;
  activeSheetCount: number;
}): boolean {
  const count = Number.isFinite(params.activeSheetCount) ? Math.max(0, params.activeSheetCount) : 0;
  return params.selfOpen || count > 0;
}
