import { Platform, StyleSheet } from 'react-native';

import type { BottomSheetProps } from '../../../components/BottomSheet';
import { spacing } from '../../../lib/theme';

const isIos = Platform.OS === 'ios';

/** Height and keyboard behavior the settings sheets share; iOS insets the scroll view instead. */
export const settingsSheetProps = {
  detents: [0.6, 0.9],
  keyboardAvoiding: !isIos,
} as const satisfies Partial<BottomSheetProps>;

export const settingsSheetStyles = StyleSheet.create({
  content: {
    gap: spacing.xl,
    padding: spacing.xl,
    paddingBottom: spacing.xxxl,
  },
});

export const settingsSheetScrollProps = {
  automaticallyAdjustKeyboardInsets: isIos,
  contentContainerStyle: settingsSheetStyles.content,
  keyboardShouldPersistTaps: 'handled',
  showsVerticalScrollIndicator: false,
} as const;
