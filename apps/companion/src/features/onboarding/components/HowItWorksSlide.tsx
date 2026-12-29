import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { onboardingStyles as styles } from '../styles/onboarding.styles';

const STEPS = [
  {
    icon: 'desktop-outline',
    title: 'Run a gateway',
    body: 'Install Farmslot on the Mac or Linux machine where your agents work.',
  },
  {
    icon: 'qr-code-outline',
    title: 'Pair your phone',
    body: 'Scan the QR in Command Center or open a pairing link, over your LAN or Tailscale.',
  },
  {
    icon: 'navigate-outline',
    title: 'Steer from anywhere',
    body: 'Guide agents, answer their decisions and inspect the proof they bring back.',
  },
] as const;

export function HowItWorksSlide() {
  return (
    <>
      <View style={styles.copy}>
        <Text accessibilityRole="header" style={styles.headline}>
          Three steps to connected
        </Text>
        <Text style={styles.body}>Your phone talks directly to the gateway you run.</Text>
      </View>
      <View style={styles.steps}>
        {STEPS.map((step, index) => (
          <View key={step.title} style={styles.step}>
            <View style={styles.stepRail}>
              <View style={styles.stepBadge}>
                <Ionicons name={step.icon} size={20} color={colors.textAccent} />
              </View>
              {index < STEPS.length - 1 ? <View style={styles.stepLine} /> : null}
            </View>
            <View style={styles.stepCopy}>
              <Text style={styles.stepTitle}>
                {index + 1}. {step.title}
              </Text>
              <Text style={styles.stepBody}>{step.body}</Text>
            </View>
          </View>
        ))}
      </View>
    </>
  );
}
