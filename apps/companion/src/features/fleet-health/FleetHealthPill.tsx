import { useRouter } from 'expo-router';
import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  FLEET_HEALTH_SEVERITY_LABELS,
  fleetHealthPillLabel,
  summarizeFleetHealth,
} from '@farmslot/protocol';

import { ScalePressable } from '../../components/ui/ScalePressable';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import { SEVERITY_COLORS } from './fleet-health-colors';
import { useFleetHealth } from './use-fleet-health';

/** `Gateway + N/M Nodes`, colored by the worst of them; opens the health screen. */
export function FleetHealthPill() {
  const router = useRouter();
  const { snapshot, connected } = useFleetHealth();
  // Nothing read yet, or an account that may not read fleet health.
  if (!snapshot) return null;
  const summary = summarizeFleetHealth(snapshot);
  const label = fleetHealthPillLabel(summary);
  // A lost connection leaves the last verdict unconfirmed.
  const current = connected && summary.checked;
  const verdict = !connected
    ? 'Not connected to the gateway'
    : current
      ? FLEET_HEALTH_SEVERITY_LABELS[summary.severity]
      : 'Checking';
  return (
    <ScalePressable
      testID="companion-fleet-health-pill"
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${verdict}`}
      accessibilityHint="Opens fleet health"
      haptic="selection"
      hitSlop={10}
      style={styles.pill}
      onPress={() => router.push('/fleet-health')}
    >
      <View
        style={[
          styles.dot,
          { backgroundColor: current ? SEVERITY_COLORS[summary.severity] : colors.textMuted },
        ]}
      />
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </ScalePressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  dot: { borderRadius: radii.pill, height: 7, width: 7 },
  label: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
});
