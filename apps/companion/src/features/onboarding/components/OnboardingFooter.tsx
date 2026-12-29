import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { ONBOARDING_SLIDES } from '../onboarding-model';
import { onboardingStyles as styles } from '../styles/onboarding.styles';

import { SlideDots } from './SlideDots';

export function OnboardingFooter({
  index,
  onNext,
  onConnect,
  onPreview,
}: {
  index: number;
  onNext: () => void;
  onConnect: () => void;
  onPreview: () => void;
}) {
  const isLast = index === ONBOARDING_SLIDES.length - 1;
  return (
    <View style={styles.footer}>
      <View style={styles.progressRow}>
        <SlideDots count={ONBOARDING_SLIDES.length} index={index} />
        {isLast ? null : (
          <Pressable
            testID="companion-onboarding-next"
            accessibilityRole="button"
            hitSlop={12}
            onPress={onNext}
          >
            <Text style={styles.next}>Next</Text>
          </Pressable>
        )}
      </View>
      <ScalePressable
        testID="companion-onboarding-connect"
        accessibilityRole="button"
        haptic="light"
        style={styles.primary}
        onPress={onConnect}
      >
        <Text style={styles.primaryText}>Connect gateway</Text>
      </ScalePressable>
      <ScalePressable
        testID="companion-onboarding-preview"
        accessibilityRole="button"
        haptic="selection"
        style={styles.secondary}
        onPress={onPreview}
      >
        <Text style={styles.secondaryText}>Try interactive preview</Text>
      </ScalePressable>
    </View>
  );
}
