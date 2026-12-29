import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Image, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { onboardingStyles as styles } from '../styles/onboarding.styles';

const CHIPS = [
  { icon: 'checkmark-circle', color: colors.statusOk, label: 'Tests passed', place: 'chipTop' },
  { icon: 'hand-left', color: colors.statusWarn, label: 'Needs your OK', place: 'chipRight' },
  { icon: 'pulse', color: colors.accentHover, label: 'Agent working', place: 'chipBottom' },
] as const;

export function WelcomeSlide() {
  return (
    <>
      <View
        style={styles.hero}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        <View style={styles.heroRingOuter} />
        <View style={styles.heroRingInner} />
        <Image source={require('../../../../assets/icon-production.png')} style={styles.heroMark} />
        {CHIPS.map((chip) => (
          <View key={chip.label} style={[styles.chip, styles[chip.place]]}>
            <Ionicons name={chip.icon} size={14} color={chip.color} />
            <Text style={styles.chipText}>{chip.label}</Text>
          </View>
        ))}
      </View>
      <View style={styles.copy}>
        <Text accessibilityRole="header" style={styles.headline}>
          The remote control for your coding agents
        </Text>
        <Text style={styles.body}>
          Your agents run on your own machines. Companion connects to your self-hosted Farmslot
          gateway, so you can follow and steer them from your phone.
        </Text>
      </View>
      <View style={styles.promise}>
        <Ionicons name="lock-closed-outline" size={15} color={colors.statusOk} />
        <Text style={styles.promiseText}>No hosted account required</Text>
      </View>
    </>
  );
}
