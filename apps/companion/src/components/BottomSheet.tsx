import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AccessibilityInfo,
  BackHandler,
  KeyboardAvoidingView,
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
  /** Maximum height for single-detent sheets (defaults to 88% of viewport height). */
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
}

const BottomSheetScrollContext = createContext<BottomSheetScrollContextValue | null>(null);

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

function useBottomSheetLifecycle(visible: boolean, onClose: () => void) {
  const sheetIdRef = useRef<symbol | null>(null);
  if (!sheetIdRef.current) sheetIdRef.current = Symbol('bottom-sheet');

  useEffect(() => {
    if (!visible || !sheetIdRef.current) return;
    return activeSheetRegistry.open(sheetIdRef.current);
  }, [visible]);

  useEffect(() => {
    if (!visible || typeof BackHandler?.addEventListener !== 'function') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [onClose, visible]);
}

function SheetAlignedCard({
  keyboardAvoiding,
  sheetAnimatedStyle,
  testID,
  accessibilityLabel,
  onLayout,
  surfaceStyle,
  headerPanGesture,
  bodyPanGesture,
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
  onLayout: (event: import('react-native').LayoutChangeEvent) => void;
  surfaceStyle: StyleProp<ViewStyle>;
  headerPanGesture: GestureType;
  bodyPanGesture: GestureType;
  scrollContextValue: BottomSheetScrollContextValue;
  showGrabber: boolean;
  grabberRowStyle?: StyleProp<ViewStyle>;
  grabberStyle?: StyleProp<ViewStyle>;
  header?: React.ReactNode;
  bodyStyle: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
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
          <GestureDetector gesture={bodyPanGesture}>
            <View collapsable={false} style={bodyStyle}>
              {children}
            </View>
          </GestureDetector>
        </BottomSheetScrollContext.Provider>
      </View>
    </Animated.View>
  );

  if (keyboardAvoiding) {
    return (
      <KeyboardAvoidingView
        style={styles.sheetAligner}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        pointerEvents="box-none"
      >
        {card}
      </KeyboardAvoidingView>
    );
  }
  return (
    <View style={styles.sheetAligner} pointerEvents="box-none">
      {card}
    </View>
  );
}

function SheetFrame({
  presentation,
  visible,
  onClose,
  containerTestID,
  modalOverlayExtra,
  children,
}: {
  presentation: BottomSheetPresentation;
  visible: boolean;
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
      onRequestClose={onClose}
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
  const {
    visible,
    onClose,
    presentation = 'modal',
    detents,
    initialDetentIndex = 1,
    showGrabber = true,
    keyboardAvoiding = false,
    backdropAccessibilityLabel = 'Close sheet',
    useSafeAreaBottom = true,
  } = props;
  const insets = useSafeAreaInsets();
  const { height: viewportHeight } = useWindowDimensions();
  const reducedMotion = useReduceMotionPreference();
  useBottomSheetLifecycle(visible, onClose);

  const detentHeights = useMemo(
    () => computeDetentHeights(viewportHeight, detents),
    [detents, viewportHeight],
  );
  const clampedInitialIndex =
    detentHeights.length >= 2 ? Math.min(initialDetentIndex, detentHeights.length - 1) : 0;
  const gestures = useBottomSheetGestures({
    visible,
    onClose,
    viewportHeight,
    detentHeights,
    initialDetentIndex: clampedInitialIndex,
    reducedMotion,
  });
  const scrollContextValue = useMemo<BottomSheetScrollContextValue>(
    () => ({ scrollOffsetY: gestures.scrollOffsetY, bodyPanGesture: gestures.bodyPanGesture }),
    [gestures.bodyPanGesture, gestures.scrollOffsetY],
  );

  if (!visible) return null;

  const hasDetents = detentHeights.length >= 2;
  const resolvedMaxHeight = hasDetents
    ? undefined
    : (props.maxHeight ?? Math.round(viewportHeight * 0.88));
  const safeBottomPadding = useSafeAreaBottom ? Math.max(insets.bottom, spacing.md) : undefined;

  return (
    <SheetFrame
      presentation={presentation}
      visible={visible}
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
          accessibilityLabel={backdropAccessibilityLabel}
          style={[StyleSheet.absoluteFill, styles.backdrop, props.backdropStyle]}
          onPress={onClose}
        />
      </Animated.View>
      <SheetAlignedCard
        keyboardAvoiding={keyboardAvoiding}
        sheetAnimatedStyle={gestures.sheetAnimatedStyle}
        testID={props.testID}
        accessibilityLabel={props.accessibilityLabel}
        onLayout={gestures.handleLayout}
        surfaceStyle={[
          styles.sheetSurface,
          hasDetents && styles.sheetDetented,
          resolvedMaxHeight !== undefined && { maxHeight: resolvedMaxHeight },
          safeBottomPadding !== undefined && { paddingBottom: safeBottomPadding },
          props.sheetStyle,
        ]}
        headerPanGesture={gestures.headerPanGesture}
        bodyPanGesture={gestures.bodyPanGesture}
        scrollContextValue={scrollContextValue}
        showGrabber={showGrabber}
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
