import { StyleSheet, Text } from 'react-native';

import type { WorkGraphProjection } from '@farmslot/protocol';

import { colors, fonts } from '../../lib/theme';

/** Header AFK state, read from the gateway goal (never a client flag). */
export function PlanAfkStatus({ graph }: { graph: WorkGraphProjection | undefined }) {
  return (
    <Text
      testID="companion-plan-afk-status"
      accessibilityLabel={`AFK goal ${graph ? 'on' : 'off'}`}
      style={[styles.label, graph ? styles.on : null]}
    >
      AFK {graph ? 'ON' : 'OFF'}
    </Text>
  );
}

/** Banner for the graph whose active goal drives AFK dispatch. */
export function PlanAfkHint({ graph }: { graph: WorkGraphProjection | undefined }) {
  const policy = graph?.graph.executionPolicy;
  if (!graph || !policy) return null;
  return (
    <Text style={styles.hint} testID="companion-plan-afk-hint">
      {graph.graph.title}: auto-park {policy.waitPolicy} · onFailure: {policy.onFailure} · off-slot
      reviews
    </Text>
  );
}

const styles = StyleSheet.create({
  label: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  on: { color: colors.accent },
  hint: { color: colors.accent, fontSize: fonts.sizeXs, fontFamily: fonts.mono },
});
