import React from 'react';
import { View } from 'react-native';

import { onboardingStyles as styles } from '../styles/onboarding.styles';

export function SlideDots({ count, index }: { count: number; index: number }) {
  return (
    <View
      testID="companion-onboarding-dots"
      accessible
      accessibilityLabel={`Step ${index + 1} of ${count}`}
      style={styles.dots}
    >
      {Array.from({ length: count }, (_, dot) => (
        <View key={dot} style={[styles.dot, dot === index && styles.dotActive]} />
      ))}
    </View>
  );
}
