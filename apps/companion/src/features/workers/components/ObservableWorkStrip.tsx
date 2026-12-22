import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
} from '@farmslot/protocol';

import { colors, radii, spacing } from '../../../lib/theme';

/** A chat's Observable Work unit under its row, in the look of a run's checklist strip. */
export const ObservableWorkStrip = React.memo(function ObservableWorkStrip({
  work,
}: {
  work: NativeSessionObservableWork;
}) {
  const view = nativeSessionObservableWorkView(work);
  return (
    <View
      testID={`sessions-work-${work.id}`}
      accessible
      accessibilityLabel={view.accessibleLabel}
      style={styles.strip}
    >
      <View style={styles.labelRow}>
        {view.counts ? <Text style={styles.text}>{view.counts}</Text> : null}
        <Text style={[styles.text, styles.label]} numberOfLines={1}>
          {view.label}
        </Text>
        {view.needsDecision ? (
          <Text style={[styles.text, styles.decision]}>Needs decision</Text>
        ) : null}
        {view.verified ? <Text style={[styles.text, styles.verified]}>Verified</Text> : null}
        <Text style={styles.text}>{view.stateLabel}</Text>
      </View>
      {view.progress ? (
        <View testID={`sessions-work-bar-${work.id}`} style={styles.track}>
          <View style={[styles.fill, { width: `${view.progress.percent}%` }]} />
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  strip: { marginTop: spacing.xs },
  labelRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs + 2 },
  text: { color: colors.textSecondary, fontSize: 11 },
  label: { flex: 1 },
  decision: { color: colors.statusWarn, fontWeight: '700' },
  verified: { color: colors.statusOk, fontWeight: '700' },
  track: {
    backgroundColor: colors.borderSubtle,
    borderRadius: radii.pill,
    height: 2,
    marginTop: 2,
    overflow: 'hidden',
  },
  fill: { backgroundColor: colors.accent, height: 2 },
});
