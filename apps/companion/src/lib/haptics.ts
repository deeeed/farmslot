import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

/** Subtle tick for tab switches, segmented controls, and quick pill taps. */
export function triggerSelectionHaptic(): void {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;
  void Haptics.selectionAsync();
}

/** Light impact for card actions, swipe reveals, and destructive confirmations. */
export function triggerImpactLight(): void {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
}
