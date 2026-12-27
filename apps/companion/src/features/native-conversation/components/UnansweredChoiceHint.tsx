import { useRef } from 'react';
import { StyleSheet, Text } from 'react-native';

import { colors, fonts } from '../../../lib/theme';

/** The muted footer note saying which answers a choice card still needs before submit. */
export function UnansweredChoiceHint({
  cardKey,
  hint,
  locked,
}: {
  cardKey: string;
  hint: string;
  locked: boolean;
}) {
  // The last hint stays in place, invisible, once it clears: the card keeps its height at any text
  // size, so Submit does not move under the reader's finger.
  const lastHint = useRef(hint);
  if (hint) lastHint.current = hint;
  const hidden = locked || !hint;
  return (
    <Text
      testID={`companion-interactive-unanswered-${cardKey}`}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
      style={[styles.hint, hidden && styles.hidden]}
    >
      {lastHint.current}
    </Text>
  );
}

const styles = StyleSheet.create({
  hint: {
    flex: 1,
    minWidth: 120,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  hidden: {
    opacity: 0,
  },
});
