import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  FadeInDown,
  FadeInUp,
  FadeOutDown,
  FadeOutUp,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, fonts, radii, spacing } from '../lib/theme';
import { type Toast, toastController, type ToastPlacement, type ToastTone } from '../lib/toast';

/** A flick this far sideways, or half as far off its own edge, dismisses the toast. */
const SWIPE_DISMISS_DISTANCE = 56;

const TONE: Record<ToastTone, { color: string; icon: keyof typeof Ionicons.glyphMap }> = {
  info: { color: colors.accentHover, icon: 'information-circle' },
  success: { color: colors.statusOk, icon: 'checkmark-circle' },
  warning: { color: colors.statusWarn, icon: 'warning' },
  error: { color: colors.statusFail, icon: 'alert-circle' },
};

function ToastCard({ toast }: { toast: Toast }) {
  const tone = TONE[toast.tone];
  const offsetX = useSharedValue(0);
  const offsetY = useSharedValue(0);
  const bottom = toast.placement === 'bottom';
  const spoken = toast.message ? `${toast.title}. ${toast.message}` : toast.title;

  // Android reads the live region itself; iOS needs the announcement.
  useEffect(() => {
    if (Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(spoken);
  }, [spoken]);

  const pan = useMemo(() => {
    const dismiss = () => toastController.dismiss(toast.id);
    return Gesture.Pan()
      .activeOffsetX([-12, 12])
      .activeOffsetY([-12, 12])
      .onUpdate((event) => {
        offsetX.value = event.translationX;
        offsetY.value = bottom ? Math.max(0, event.translationY) : Math.min(0, event.translationY);
      })
      .onEnd((event) => {
        if (
          Math.abs(event.translationX) > SWIPE_DISMISS_DISTANCE ||
          (bottom ? event.translationY : -event.translationY) > SWIPE_DISMISS_DISTANCE / 2
        ) {
          runOnJS(dismiss)();
          return;
        }
        offsetX.value = withSpring(0);
        offsetY.value = withSpring(0);
      });
  }, [bottom, offsetX, offsetY, toast.id]);

  const dragStyle = useAnimatedStyle(() => ({
    opacity: 1 - Math.min(0.6, Math.abs(offsetX.value) / 200),
    transform: [{ translateX: offsetX.value }, { translateY: offsetY.value }],
  }));

  return (
    <Animated.View
      entering={(bottom ? FadeInDown : FadeInUp).duration(180)}
      exiting={(bottom ? FadeOutDown : FadeOutUp).duration(160)}
    >
      <GestureDetector gesture={pan}>
        <Animated.View style={dragStyle}>
          <Pressable
            testID={`toast-${toast.tone}`}
            accessibilityRole="alert"
            accessibilityLabel={spoken}
            accessibilityHint="Tap to dismiss"
            accessibilityLiveRegion="polite"
            onPress={() => toastController.dismiss(toast.id)}
            style={[styles.card, { borderLeftColor: tone.color }]}
          >
            <Ionicons name={tone.icon} size={18} color={tone.color} style={styles.icon} />
            <View style={styles.copy}>
              <Text style={styles.title} numberOfLines={2}>
                {toast.title}
              </Text>
              {toast.message ? (
                <Text style={styles.message} numberOfLines={4}>
                  {toast.message}
                </Text>
              ) : null}
            </View>
          </Pressable>
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}

/**
 * Draws the app-wide toast queue near the top and bottom safe-area edges. `bottomClearance` lifts
 * the bottom ones over whatever the host's window keeps there.
 */
export function ToastHost({ bottomClearance = 0 }: { bottomClearance?: number }) {
  const toasts = useSyncExternalStore(
    toastController.subscribe,
    toastController.getSnapshot,
    toastController.getSnapshot,
  );
  const insets = useSafeAreaInsets();
  const viewport = (placement: ToastPlacement, edge: ViewStyle, testID: string) => {
    const placed = toasts.filter((toast) => toast.placement === placement);
    if (placed.length === 0) return null;
    return (
      <View pointerEvents="box-none" style={[styles.viewport, edge]} testID={testID}>
        {placed.map((toast) => (
          <ToastCard key={toast.id} toast={toast} />
        ))}
      </View>
    );
  };
  return (
    <>
      {viewport('top', { top: insets.top + spacing.md }, 'toast-host')}
      {viewport(
        'bottom',
        { bottom: insets.bottom + spacing.md + bottomClearance },
        'toast-host-bottom',
      )}
    </>
  );
}

const styles = StyleSheet.create({
  viewport: {
    alignItems: 'stretch',
    gap: spacing.md,
    left: spacing.xl,
    maxWidth: 520,
    position: 'absolute',
    right: spacing.xl,
    zIndex: 100,
    elevation: 30,
  },
  card: {
    alignItems: 'flex-start',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderStrong,
    borderLeftWidth: 3,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.lg,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.lg,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
  },
  icon: {
    marginTop: 1,
  },
  copy: {
    flex: 1,
    gap: spacing.xs,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  message: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 17,
  },
});
