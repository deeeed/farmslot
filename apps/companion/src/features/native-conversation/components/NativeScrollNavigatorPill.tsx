import { Ionicons } from '@expo/vector-icons';
import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import { Animated, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors, spacing } from '../../../lib/theme';
import type { ScrollPill } from '../native-scroll-pill';
import { outlineStyles as styles } from '../styles/native-outline.styles';

const FADE_IN_MS = 120;
const FADE_OUT_MS = 240;

/**
 * A way into the navigator that is there only while the reader scrolls. Its lane ends above the
 * jump-to-latest pill, and it takes no touch from the moment it starts to fade.
 */
export const NativeScrollNavigatorPill = memo(function NativeScrollNavigatorPill({
  pill,
  onPress,
}: {
  pill: ScrollPill;
  onPress: () => void;
}) {
  const visible = useSyncExternalStore(pill.subscribe, pill.read, pill.read);
  const insets = useSafeAreaInsets();
  const [opacity] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const fade = Animated.timing(opacity, {
      toValue: visible ? 1 : 0,
      duration: visible ? FADE_IN_MS : FADE_OUT_MS,
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [opacity, visible]);

  return (
    <View
      testID="companion-native-scroll-navigator"
      pointerEvents={visible ? 'box-none' : 'none'}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
      style={[styles.pillLane, { right: insets.right + spacing.md }]}
    >
      <Animated.View pointerEvents="box-none" style={{ opacity }}>
        <Pressable
          testID="companion-native-scroll-navigator-open"
          accessibilityRole="button"
          accessibilityLabel="Jump in chat"
          disabled={!visible}
          hitSlop={spacing.md}
          style={styles.pill}
          onPress={() => {
            triggerSelectionHaptic();
            pill.send('leave');
            onPress();
          }}
        >
          <Ionicons name="swap-vertical" size={14} color={colors.textPrimary} />
          <Text style={styles.pillText}>Jump</Text>
        </Pressable>
      </Animated.View>
    </View>
  );
});
