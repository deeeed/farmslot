import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { summarizeFleetHealth } from '@farmslot/protocol';
import { fleetPillLabel, skewedNodes } from '@farmslot/review-dispatch';

import { colors } from '../../../lib/theme';
import { useFleetStore } from '../../../store/fleet';
import { SEVERITY_COLORS } from '../../fleet-health/fleet-health-colors';
import { useFleetHealth } from '../../fleet-health/use-fleet-health';
import { homeStyles as styles } from '../styles/progress-home.styles';

/** `Fleet · 3 nodes · 1 skew`, or how many slots are ready while every node matches. */
export function FleetPill({ onPress }: { onPress: () => void }) {
  const { snapshot, connected } = useFleetHealth();
  // The label alone, so slot updates that leave it as it is draw nothing.
  const label = useFleetStore((state) =>
    snapshot || state.fleet ? fleetPillLabel(snapshot, state.fleet?.slots ?? []) : 'Fleet',
  );
  const health = snapshot && summarizeFleetHealth(snapshot);
  // A lost connection leaves the last verdict unconfirmed.
  const color = connected && health?.checked ? SEVERITY_COLORS[health.severity] : colors.textMuted;
  return (
    <Pressable
      testID="home-fleet-pill"
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint="Opens Fleet Health"
      hitSlop={8}
      style={[styles.pill, snapshot && skewedNodes(snapshot).length ? styles.pillWarn : undefined]}
      onPress={onPress}
    >
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={styles.pillText} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}
