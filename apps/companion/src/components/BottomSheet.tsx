import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  KeyboardAvoidingView,
  type LayoutChangeEvent,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  type ScrollViewInstance,
  type ScrollViewProps,
  type StyleProp,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
  type GestureType,
} from 'react-native-gesture-handler';
import Animated, { type AnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, spacing } from '../lib/theme';

import { activeSheetRegistry, computeDetentHeights } from './bottom-sheet-model';
import { useBottomSheetGestures } from './use-bottom-sheet-gestures';
import { useBottomSheetLifecycle, useReduceMotionPreference } from './use-bottom-sheet-lifecycle';
export { useReduceMotionPreference };

export type BottomSheetPresentation = 'overlay' | 'modal';

export interface BottomSheetProps {
  visible: boolean;
  onClose: () => void;
  presentation?: BottomSheetPresentation;
  /** Optional 2-detent snap fractions of viewport height, e.g. `[0.6, 0.88]`. */
  detents?: readonly [number, number];
  /** Initial detent index when `detents` is provided (`0` = lower, `1` = higher; default `1`). */
  initialDetentIndex?: 0 | 1;
  /** Render the top interactive grabber handle (default `true`). */
  showGrabber?: boolean;
  /** Allow backdrop tap, swipe-down, and Android Back dismissal (default `true`). */
  dismissible?: boolean;
  /** Enable downward drag-to-dismiss on non-scrollable sheet bodies (default `false`; `<BottomSheetScrollView>` enables automatically). */
  enableBodyDrag?: boolean;
  /** Wrap sheet alignment in a `KeyboardAvoidingView` (default `false`). */
  keyboardAvoiding?: boolean;
  /** Optional fixed header rendered inside the grabber+header drag region. */
  header?: React.ReactNode;
  /** testID for the outer overlay container (used in `overlay` mode). */
  containerTestID?: string;
  /** testID for the sheet card surface `<View>`. */
  testID?: string;
  /** testID for the sibling backdrop `<Pressable>`. */
  backdropTestID?: string;
  /** Accessibility label for the backdrop `<Pressable>`. */
  backdropAccessibilityLabel?: string;
  /** Accessibility label for the sheet surface `<View>`. */
  accessibilityLabel?: string;
  backdropStyle?: StyleProp<ViewStyle>;
  sheetStyle?: StyleProp<ViewStyle>;
  bodyStyle?: StyleProp<ViewStyle>;
  grabberRowStyle?: StyleProp<ViewStyle>;
  grabberStyle?: StyleProp<ViewStyle>;
  /** Maximum height for single-detent sheets (defaults to 88% of available height). */
  maxHeight?: number | `${number}%`;
  /** Apply bottom safe-area inset padding to the sheet surface (default `true`). */
  useSafeAreaBottom?: boolean;
  /** Extra sibling elements rendered inside the modal root (e.g. Android connection banner). */
  modalOverlayExtra?: React.ReactNode;
  children: React.ReactNode;
}

interface BottomSheetScrollContextValue {
  scrollOffsetY: SharedValue<number>;
  bodyPanGesture: GestureType;
  registerScrollable: () => () => void;
}

const BottomSheetScrollContext = createContext<BottomSheetScrollContextValue | null>(null);
const NOOP = () => {};

/** Subscribes to the live count of open `<BottomSheet>` instances across the app. */
export function useActiveSheetCount(): number {
  return useSyncExternalStore(
    activeSheetRegistry.subscribe,
    activeSheetRegistry.getCount,
    activeSheetRegistry.getCount,
  );
}

/** Hooks a nested `<ScrollView>` into the enclosing `<BottomSheet>`'s pull-to-dismiss gesture. */
export function useBottomSheetScrollProps(
  externalOnScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void,
) {
  const ctx = useContext(BottomSheetScrollContext);
  const registerScrollable = ctx?.registerScrollable;
  useEffect(() => registerScrollable?.(), [registerScrollable]);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (ctx) {
        ctx.scrollOffsetY.value = event.nativeEvent.contentOffset.y;
      }
      externalOnScroll?.(event);
    },
    [ctx, externalOnScroll],
  );
  return {
    onScroll,
    scrollEventThrottle: 16 as const,
    scrollGesture: ctx?.bodyPanGesture ?? null,
  };
}

/** ScrollView wired into the parent `<BottomSheet>` for downward pull-to-dismiss when `scrollOffset <= 0`. */
export const BottomSheetScrollView = React.forwardRef<ScrollViewInstance, ScrollViewProps>(
  function BottomSheetScrollView({ onScroll, bounces, ...rest }, ref) {
    const {
      onScroll: handleScroll,
      scrollEventThrottle,
      scrollGesture,
    } = useBottomSheetScrollProps(onScroll);
    const nativeGesture = useMemo(
      () =>
        scrollGesture ? Gesture.Native().simultaneousWithExternalGesture(scrollGesture) : null,
      [scrollGesture],
    );
    const scrollElement = (
      <ScrollView
        ref={ref}
        bounces={bounces ?? false}
        scrollEventThrottle={scrollEventThrottle}
        onScroll={handleScroll}
        {...rest}
      />
    );
    if (!nativeGesture) return scrollElement;
    return <GestureDetector gesture={nativeGesture}>{scrollElement}</GestureDetector>;
  },
);

function SheetAlignedCard({
  keyboardAvoiding,
  sheetAnimatedStyle,
  testID,
  accessibilityLabel,
  onLayout,
  onBoundsLayout,
  surfaceStyle,
  headerPanGesture,
  bodyPanGesture,
  bodyDragEnabled,
  scrollContextValue,
  showGrabber,
  grabberRowStyle,
  grabberStyle,
  header,
  bodyStyle,
  children,
}: {
  keyboardAvoiding: boolean;
  sheetAnimatedStyle: AnimatedStyle<ViewStyle>;
  testID?: string;
  accessibilityLabel?: string;
  onLayout: (event: LayoutChangeEvent) => void;
  onBoundsLayout: (event: LayoutChangeEvent) => void;
  surfaceStyle: StyleProp<ViewStyle>;
  headerPanGesture: GestureType;
  bodyPanGesture: GestureType;
  bodyDragEnabled: boolean;
  scrollContextValue: BottomSheetScrollContextValue;
  showGrabber: boolean;
  grabberRowStyle?: StyleProp<ViewStyle>;
  grabberStyle?: StyleProp<ViewStyle>;
  header?: React.ReactNode;
  bodyStyle: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  const bodyContent = (
    <View collapsable={false} style={bodyStyle}>
      {children}
    </View>
  );

  const card = (
    <Animated.View style={[styles.sheetMotion, sheetAnimatedStyle]}>
      <View
        testID={testID}
        accessibilityLabel={accessibilityLabel}
        onLayout={onLayout}
        style={surfaceStyle}
      >
        <GestureDetector gesture={headerPanGesture}>
          <View collapsable={false}>
            {showGrabber ? (
              <View style={[styles.grabberRow, grabberRowStyle]}>
                <View style={[styles.grabber, grabberStyle]} />
              </View>
            ) : null}
            {header}
          </View>
        </GestureDetector>
        <BottomSheetScrollContext.Provider value={scrollContextValue}>
          {bodyDragEnabled ? (
            <GestureDetector gesture={bodyPanGesture}>{bodyContent}</GestureDetector>
          ) : (
            bodyContent
          )}
        </BottomSheetScrollContext.Provider>
      </View>
    </Animated.View>
  );

  const bounds = (
    <View style={styles.sheetAligner} pointerEvents="box-none" onLayout={onBoundsLayout}>
      {card}
    </View>
  );

  if (keyboardAvoiding) {
    return (
      <KeyboardAvoidingView
        style={styles.sheetAligner}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        pointerEvents="box-none"
      >
        {bounds}
      </KeyboardAvoidingView>
    );
  }
  return bounds;
}

function SheetFrame({
  presentation,
  visible,
  dismissible,
  onClose,
  containerTestID,
  modalOverlayExtra,
  children,
}: {
  presentation: BottomSheetPresentation;
  visible: boolean;
  dismissible: boolean;
  onClose: () => void;
  containerTestID?: string;
  modalOverlayExtra?: React.ReactNode;
  children: React.ReactNode;
}) {
  if (presentation === 'overlay') {
    return (
      <View testID={containerTestID} style={styles.overlayRoot} pointerEvents="box-none">
        {children}
      </View>
    );
  }
  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={dismissible ? onClose : NOOP}
    >
      <GestureHandlerRootView style={styles.modalRoot}>
        {children}
        {modalOverlayExtra}
      </GestureHandlerRootView>
    </Modal>
  );
}

/**
 * Shared UI-thread bottom sheet primitive supporting both in-tree `overlay` mode
 * (preserving live sessions and avoiding nested iOS `<Modal>` collisions) and
 * `modal` mode (wrapping inside `<GestureHandlerRootView>`).
 */
export function BottomSheet(props: BottomSheetProps) {
  const { visible, onClose, presentation = 'modal', dismissible = true } = props;
  const insets = useSafeAreaInsets();
  const { height: viewportHeight } = useWindowDimensions();
  const [availableHeight, setAvailableHeight] = useState(0);
  const [registeredScrollables, setRegisteredScrollables] = useState(0);
  const reducedMotion = useReduceMotionPreference();
  useBottomSheetLifecycle(visible, dismissible, onClose);

  const effectiveHeight =
    availableHeight > 0 ? Math.min(viewportHeight, availableHeight) : viewportHeight;
  const detentHeights = useMemo(
    () => computeDetentHeights(effectiveHeight, props.detents),
    [props.detents, effectiveHeight],
  );
  const clampedInitialIndex =
    detentHeights.length >= 2
      ? Math.min(props.initialDetentIndex ?? 1, detentHeights.length - 1)
      : 0;
  const mountBodyGesture = Boolean(props.enableBodyDrag) || registeredScrollables > 0;
  const bodyDragEnabled = dismissible && mountBodyGesture;
  const gestures = useBottomSheetGestures({
    visible,
    dismissible,
    bodyDragEnabled,
    onClose,
    viewportHeight: effectiveHeight,
    detentHeights,
    initialDetentIndex: clampedInitialIndex,
    reducedMotion,
  });

  const handleBoundsLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    if (nextHeight > 0) setAvailableHeight((cur) => (cur === nextHeight ? cur : nextHeight));
  }, []);

  const registerScrollable = useCallback(() => {
    gestures.scrollOffsetY.value = 0;
    setRegisteredScrollables((count) => count + 1);
    return () => {
      gestures.scrollOffsetY.value = 0;
      setRegisteredScrollables((count) => Math.max(0, count - 1));
    };
  }, [gestures.scrollOffsetY]);

  const scrollContextValue = useMemo<BottomSheetScrollContextValue>(
    () => ({
      scrollOffsetY: gestures.scrollOffsetY,
      bodyPanGesture: gestures.bodyPanGesture,
      registerScrollable,
    }),
    [gestures.bodyPanGesture, gestures.scrollOffsetY, registerScrollable],
  );

  if (!visible) return null;

  const hasDetents = detentHeights.length >= 2;
  const resolvedMaxHeight = hasDetents
    ? undefined
    : (props.maxHeight ?? Math.round(effectiveHeight * 0.88));
  const safeBottomPadding =
    (props.useSafeAreaBottom ?? true) ? Math.max(insets.bottom, spacing.md) : undefined;

  return (
    <SheetFrame
      presentation={presentation}
      visible={visible}
      dismissible={dismissible}
      onClose={onClose}
      containerTestID={props.containerTestID}
      modalOverlayExtra={props.modalOverlayExtra}
    >
      <Animated.View
        pointerEvents="box-none"
        style={[StyleSheet.absoluteFill, gestures.backdropAnimatedStyle]}
      >
        <Pressable
          testID={props.backdropTestID}
          accessibilityRole="button"
          accessibilityLabel={props.backdropAccessibilityLabel ?? 'Close sheet'}
          accessibilityElementsHidden={!dismissible}
          importantForAccessibility={dismissible ? 'auto' : 'no-hide-descendants'}
          accessibilityState={{ disabled: !dismissible }}
          disabled={!dismissible}
          style={[StyleSheet.absoluteFill, styles.backdrop, props.backdropStyle]}
          onPress={dismissible ? onClose : undefined}
        />
      </Animated.View>
      <SheetAlignedCard
        keyboardAvoiding={Boolean(props.keyboardAvoiding)}
        sheetAnimatedStyle={gestures.sheetAnimatedStyle}
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        onLayout={gestures.handleLayout}
        onBoundsLayout={handleBoundsLayout}
        surfaceStyle={[
          styles.sheetSurface,
          hasDetents && styles.sheetDetented,
          resolvedMaxHeight !== undefined && { maxHeight: resolvedMaxHeight },
          safeBottomPadding !== undefined && { paddingBottom: safeBottomPadding },
          props.sheetStyle,
        ]}
        headerPanGesture={gestures.headerPanGesture}
        bodyPanGesture={gestures.bodyPanGesture}
        bodyDragEnabled={mountBodyGesture}
        scrollContextValue={scrollContextValue}
        showGrabber={props.showGrabber ?? true}
        grabberRowStyle={props.grabberRowStyle}
        grabberStyle={props.grabberStyle}
        header={props.header}
        bodyStyle={[hasDetents ? styles.bodyDetented : styles.bodyAuto, props.bodyStyle]}
      >
        {props.children}
      </SheetAlignedCard>
    </SheetFrame>
  );
}

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  overlayRoot: {
    bottom: 0,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 50,
    elevation: 20,
  },
  backdrop: {
    backgroundColor: 'rgba(4, 6, 12, 0.56)',
  },
  sheetAligner: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetMotion: {
    width: '100%',
    maxHeight: '100%',
  },
  sheetSurface: {
    backgroundColor: colors.bgSurface,
    borderTopColor: colors.bgCardHover,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: 1,
    overflow: 'hidden',
  },
  sheetDetented: {
    flex: 1,
  },
  grabberRow: {
    alignItems: 'center',
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  grabber: {
    backgroundColor: 'rgba(255, 255, 255, 0.24)',
    borderRadius: 999,
    height: 4,
    width: 36,
  },
  bodyDetented: {
    flex: 1,
    minHeight: 0,
  },
  bodyAuto: {
    flexShrink: 1,
  },
});
