import React, { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  KeyboardAvoidingView,
  type LayoutChangeEvent,
  Modal,
  Platform,
  Pressable,
  type StyleProp,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewStyle,
} from 'react-native';
import {
  GestureDetector,
  GestureHandlerRootView,
  type GestureType,
} from 'react-native-gesture-handler';
import Animated, { type AnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { withConfirmBack } from '../lib/feedback';
import { colors, spacing } from '../lib/theme';

import { BottomSheetDismissContext } from './bottom-sheet-dismiss-context';
import {
  activeSheetRegistry,
  BOTTOM_SHEET_CORNER_RADIUS,
  computeDetentHeights,
} from './bottom-sheet-model';
import { awaitsNativeDismiss, isSheetOnScreen } from './bottom-sheet-presence';
import {
  BottomSheetScrollContext,
  type BottomSheetScrollContextValue,
} from './BottomSheetScrollView';
import { ModalFeedbackSlot } from './modal-feedback-slot';
import { screenDim } from './screen-dim';
import { useBottomSheetGestures } from './use-bottom-sheet-gestures';
import {
  useBottomSheetLifecycle,
  useReduceMotionPreference,
  useSheetPresence,
} from './use-bottom-sheet-lifecycle';
export { BottomSheetHeader, type BottomSheetHeaderProps } from './BottomSheetHeader';
export { BottomSheetScrollView, useBottomSheetScrollProps } from './BottomSheetScrollView';
export { useReduceMotionPreference };

export type BottomSheetPresentation = 'overlay' | 'modal';

export interface BottomSheetProps {
  visible: boolean;
  /**
   * Runs after a drag, backdrop, Back or header close has slid the sheet out. It must close the
   * sheet; set `dismissible={false}` to refuse a close.
   */
  onClose: () => void;
  /**
   * Runs the moment a drag, backdrop, Back or header close begins, before the sheet slides out.
   * Cancel work here that must not complete once the user has closed the sheet.
   */
  onCloseStart?: () => void;
  /**
   * Runs once the sheet is fully gone, on every platform. Present a follow-up modal from here:
   * iOS refuses a second modal while the first is still up. Needs the sheet to stay mounted.
   */
  onDismiss?: () => void;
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
  /** Maximum height for single-detent sheets (defaults to 88% of available height). */
  maxHeight?: number | `${number}%`;
  /** Apply bottom safe-area inset padding to the sheet surface (default `true`). */
  useSafeAreaBottom?: boolean;
  /** Extra sibling elements rendered inside the modal root (e.g. Android connection banner). */
  modalOverlayExtra?: React.ReactNode;
  children: React.ReactNode;
}

const NOOP = () => {};

/** Subscribes to the live count of open `<BottomSheet>` instances across the app. */
export function useActiveSheetCount(): number {
  return useSyncExternalStore(
    activeSheetRegistry.subscribe,
    activeSheetRegistry.getCount,
    activeSheetRegistry.getCount,
  );
}

function SheetAlignedCard({
  interactive,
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
  header,
  bodyStyle,
  children,
}: {
  interactive: boolean;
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
  header?: React.ReactNode;
  bodyStyle: StyleProp<ViewStyle>;
  children: React.ReactNode;
}) {
  // React Native Web re-enables the children of a nested `box-none`, so this layer turns off too.
  const pointerEvents = interactive ? 'box-none' : 'none';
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
              <View style={styles.grabberRow}>
                <View style={styles.grabber} />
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
    <View style={styles.sheetAligner} pointerEvents={pointerEvents} onLayout={onBoundsLayout}>
      {card}
    </View>
  );

  if (keyboardAvoiding) {
    return (
      <KeyboardAvoidingView
        style={styles.sheetAligner}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        pointerEvents={pointerEvents}
      >
        {bounds}
      </KeyboardAvoidingView>
    );
  }
  return bounds;
}

function SheetBackdrop({
  sheet,
  dismissible,
  animatedStyle,
  onPress,
}: {
  sheet: BottomSheetProps;
  dismissible: boolean;
  animatedStyle: AnimatedStyle<ViewStyle>;
  onPress: () => void;
}) {
  return (
    <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, animatedStyle]}>
      <Pressable
        testID={sheet.backdropTestID}
        accessibilityRole="button"
        accessibilityLabel={sheet.backdropAccessibilityLabel ?? 'Close sheet'}
        accessibilityElementsHidden={!dismissible}
        importantForAccessibility={dismissible ? 'auto' : 'no-hide-descendants'}
        accessibilityState={{ disabled: !dismissible }}
        disabled={!dismissible}
        style={[styles.backdrop, sheet.backdropStyle]}
        onPress={onPress}
      />
    </Animated.View>
  );
}

function SheetFrame({
  presentation,
  visible,
  dismissible,
  onClose,
  onNativeDismiss,
  containerTestID,
  modalOverlayExtra,
  children,
}: {
  presentation: BottomSheetPresentation;
  visible: boolean;
  dismissible: boolean;
  onClose: () => void;
  onNativeDismiss?: () => void;
  containerTestID?: string;
  modalOverlayExtra?: React.ReactNode;
  children: React.ReactNode;
}) {
  if (presentation === 'overlay') {
    if (!visible) return null;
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
      onRequestClose={withConfirmBack(dismissible ? onClose : NOOP)}
      onDismiss={onNativeDismiss}
    >
      {visible ? (
        <GestureHandlerRootView style={styles.modalRoot}>
          {children}
          {modalOverlayExtra}
          <ModalFeedbackSlot />
        </GestureHandlerRootView>
      ) : null}
    </Modal>
  );
}

/** Counts the sheet's scroll views, which turn on drag-to-dismiss over the body. */
function useScrollContextValue(
  { scrollOffsetY, bodyPanGesture }: ReturnType<typeof useBottomSheetGestures>,
  setRegisteredScrollables: React.Dispatch<React.SetStateAction<number>>,
): BottomSheetScrollContextValue {
  const registerScrollable = useCallback(() => {
    scrollOffsetY.value = 0;
    setRegisteredScrollables((count) => count + 1);
    return () => {
      scrollOffsetY.value = 0;
      setRegisteredScrollables((count) => Math.max(0, count - 1));
    };
  }, [scrollOffsetY, setRegisteredScrollables]);
  return useMemo(
    () => ({ scrollOffsetY, bodyPanGesture, registerScrollable }),
    [bodyPanGesture, registerScrollable, scrollOffsetY],
  );
}

/**
 * Shared UI-thread bottom sheet primitive supporting both in-tree `overlay` mode
 * (preserving live sessions and avoiding nested iOS `<Modal>` collisions) and
 * `modal` mode (wrapping inside `<GestureHandlerRootView>`).
 */
export function BottomSheet(liveProps: BottomSheetProps) {
  const { visible, onClose, onDismiss, presentation = 'modal', dismissible = true } = liveProps;
  // While the sheet slides out it shows its last open content, whatever the owner resets on close.
  const openProps = useRef(liveProps);
  if (visible) openProps.current = liveProps;
  const props = openProps.current;
  const insets = useSafeAreaInsets();
  const { height: viewportHeight } = useWindowDimensions();
  const [availableHeight, setAvailableHeight] = useState(0);
  const [registeredScrollables, setRegisteredScrollables] = useState(0);
  const reducedMotion = useReduceMotionPreference();
  const nativeDismiss = awaitsNativeDismiss({
    platform: Platform.OS,
    presentation,
    hasOnDismiss: Boolean(onDismiss),
  });
  const presence = useSheetPresence(visible, onDismiss, nativeDismiss);
  const onScreen = isSheetOnScreen(presence.phase);
  const open = presence.phase === 'open';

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
  const gestures = useBottomSheetGestures({
    visible: open,
    cycle: presence.cycle,
    dismissible,
    bodyDragEnabled: dismissible && mountBodyGesture,
    onClose,
    onCloseStart: liveProps.onCloseStart,
    onCloseFinished: presence.finishClose,
    viewportHeight: effectiveHeight,
    detentHeights,
    initialDetentIndex: clampedInitialIndex,
    reducedMotion,
  });
  const scrollContextValue = useScrollContextValue(gestures, setRegisteredScrollables);
  const { requestDismiss } = gestures;
  const interactive = open && !gestures.dismissing;
  const requestClose = useCallback(() => requestDismiss(), [requestDismiss]);
  useBottomSheetLifecycle(open, presence.phase !== 'closed', dismissible, requestClose);

  const handleBoundsLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    if (nextHeight > 0) setAvailableHeight((cur) => (cur === nextHeight ? cur : nextHeight));
  }, []);

  // A closed `<Modal>` stays mounted only for its owner's `onDismiss`: unmounted, iOS never reports it.
  if (!onScreen && !(presentation === 'modal' && onDismiss)) return null;

  const hasDetents = detentHeights.length >= 2;
  const resolvedMaxHeight = hasDetents
    ? undefined
    : (props.maxHeight ?? Math.round(effectiveHeight * 0.88));
  const safeBottomPadding =
    (props.useSafeAreaBottom ?? true) ? Math.max(insets.bottom, spacing.md) : undefined;

  return (
    <SheetFrame
      presentation={presentation}
      visible={onScreen}
      dismissible={dismissible}
      onClose={requestClose}
      onNativeDismiss={nativeDismiss ? presence.handleNativeDismiss : undefined}
      containerTestID={props.containerTestID}
      modalOverlayExtra={props.modalOverlayExtra}
    >
      {onScreen ? (
        // A sheet on its way out takes no more taps, so a double tap cannot run an action twice.
        <View style={StyleSheet.absoluteFill} pointerEvents={interactive ? 'box-none' : 'none'}>
          <SheetBackdrop
            sheet={props}
            dismissible={dismissible}
            animatedStyle={gestures.backdropAnimatedStyle}
            onPress={requestClose}
          />
          <BottomSheetDismissContext.Provider value={requestDismiss}>
            <SheetAlignedCard
              interactive={interactive}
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
              header={props.header}
              bodyStyle={[hasDetents ? styles.bodyDetented : styles.bodyAuto, props.bodyStyle]}
            >
              {props.children}
            </SheetAlignedCard>
          </BottomSheetDismissContext.Provider>
        </View>
      ) : null}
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
    ...screenDim,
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
    borderTopLeftRadius: BOTTOM_SHEET_CORNER_RADIUS,
    borderTopRightRadius: BOTTOM_SHEET_CORNER_RADIUS,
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
