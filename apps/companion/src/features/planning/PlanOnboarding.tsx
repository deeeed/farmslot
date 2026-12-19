import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { PLAN_GUIDE_STEPS, PLAN_GUIDE_TITLE } from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../lib/theme';

/** Plan guide toggle and Co-Pilot call to action; the numbered steps show while the guide is open. */
export const PlanOnboarding = React.memo(function PlanOnboarding({
  open,
  connected,
  onToggle,
  onDraft,
}: {
  open: boolean;
  connected: boolean;
  onToggle: () => void;
  onDraft: () => void;
}) {
  return (
    <View style={open ? styles.card : null} testID="companion-plan-onboarding">
      <View style={styles.row}>
        <Pressable
          testID="companion-plan-guide-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          hitSlop={8}
          style={styles.toggle}
          onPress={onToggle}
        >
          <Text style={styles.title}>{PLAN_GUIDE_TITLE}</Text>
          <Text style={styles.link}>{open ? 'Hide' : 'Show'}</Text>
        </Pressable>
        <Pressable
          testID="companion-plan-draft-copilot"
          accessibilityRole="button"
          accessibilityHint="Opens Co-Pilot with a request you can finish before sending"
          accessibilityState={{ disabled: !connected }}
          disabled={!connected}
          style={[styles.cta, !connected && styles.ctaDisabled]}
          onPress={onDraft}
        >
          <Text style={styles.ctaText}>Draft with Co-Pilot</Text>
        </Pressable>
      </View>
      {open
        ? PLAN_GUIDE_STEPS.map((step) => (
            <View key={step.step} testID={`companion-plan-guide-step-${step.step}`}>
              <Text style={styles.stepTitle}>
                {step.step}. {step.title}
              </Text>
              <Text style={styles.stepText}>{step.description}</Text>
            </View>
          ))
        : null}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.accent,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.md,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  toggle: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  title: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '800' },
  link: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  cta: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  ctaDisabled: { opacity: 0.5 },
  ctaText: { color: colors.bgBase, fontSize: fonts.sizeXs, fontWeight: '800' },
  stepTitle: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
  stepText: { color: colors.textSecondary, fontSize: fonts.sizeXs },
});
