import type { ViewStyle } from 'react-native';

/**
 * Fills the screen behind a sheet or dialog, one point taller than it on purpose.
 *
 * iOS takes a see-through view of exactly the screen's size for a dimming view and caches that on the
 * native view. React Native recycles the view, and the next full-screen view to get it counts as
 * accessibility-modal, which hides the views beside it, such as an open sheet, from VoiceOver.
 */
export const screenDim = {
  bottom: 0,
  left: 0,
  position: 'absolute',
  right: 0,
  top: -1,
} as const satisfies ViewStyle;
