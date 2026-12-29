import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { onboardingStyles as styles } from '../styles/onboarding.styles';

const FEATURES = [
  {
    icon: 'home-outline',
    color: colors.statusWarn,
    title: 'Home and approvals',
    body: 'See what is running and answer what needs you.',
  },
  {
    icon: 'chatbubbles-outline',
    color: colors.accentHover,
    title: 'Live chat and Co\u2011Pilot',
    body: 'Talk to any agent while it works.',
  },
  {
    icon: 'shield-checkmark-outline',
    color: colors.statusOk,
    title: 'Proof and diffs',
    body: 'Check evidence and code before you approve.',
  },
  {
    icon: 'phone-portrait-outline',
    color: colors.lifecycleCustom,
    title: 'Live devices',
    body: 'Watch simulators and devices on your machines.',
  },
] as const;

export function FeaturesSlide() {
  return (
    <>
      <View style={styles.copy}>
        <Text accessibilityRole="header" style={styles.headline}>
          What you can do
        </Text>
        <Text style={styles.body}>Everything you need while you are away from your desk.</Text>
      </View>
      <View style={styles.grid}>
        {FEATURES.map((feature) => (
          <View key={feature.title} style={styles.feature}>
            <View style={[styles.featureIcon, { backgroundColor: feature.color + '1F' }]}>
              <Ionicons name={feature.icon} size={20} color={feature.color} />
            </View>
            <Text style={styles.featureTitle}>{feature.title}</Text>
            <Text style={styles.featureBody}>{feature.body}</Text>
          </View>
        ))}
      </View>
    </>
  );
}
