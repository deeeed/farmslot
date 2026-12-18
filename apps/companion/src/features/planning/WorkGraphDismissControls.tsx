import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  workGraphDeleteConfirmText,
  type WorkGraphDismissRun,
  workGraphExecutingRunCount,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing } from '../../lib/theme';

import type { PlanGraphDismiss, PlanGraphDismissMode } from './use-plan-graph-dismiss';

/** Dismiss (archive) and confirmed Delete for one plan, with an explicit Force retry on refusal. */
export const WorkGraphDismissControls = React.memo(function WorkGraphDismissControls({
  projection,
  runs,
  busy,
  onDismiss,
}: {
  projection: WorkGraphProjection;
  runs: readonly WorkGraphDismissRun[];
  busy: boolean;
  onDismiss: PlanGraphDismiss;
}) {
  const graphId = projection.graph.id;
  const [confirming, setConfirming] = useState(false);
  const [refusal, setRefusal] = useState<{ mode: PlanGraphDismissMode; error: string } | null>(
    null,
  );
  const run = (mode: PlanGraphDismissMode, force: boolean) => {
    setConfirming(false);
    void onDismiss(graphId, mode, force).then((outcome) =>
      setRefusal(outcome.ok ? null : { mode, error: outcome.error }),
    );
  };
  return (
    <View style={styles.box}>
      <View style={styles.row}>
        <Pressable
          testID={`companion-plan-dismiss-${graphId}`}
          accessibilityRole="button"
          disabled={busy}
          style={styles.btn}
          onPress={() => run('archive', false)}
        >
          <Text style={styles.btnText}>Dismiss</Text>
        </Pressable>
        <Pressable
          testID={`companion-plan-delete-${graphId}`}
          accessibilityRole="button"
          disabled={busy}
          style={styles.btn}
          onPress={() => setConfirming((open) => !open)}
        >
          <Text style={styles.dangerText}>Delete</Text>
        </Pressable>
      </View>
      {confirming ? (
        <View style={styles.box}>
          <Text style={styles.meta}>
            {workGraphDeleteConfirmText(projection, workGraphExecutingRunCount(graphId, runs))}
          </Text>
          <Pressable
            testID="companion-plan-delete-confirm"
            accessibilityRole="button"
            disabled={busy}
            style={styles.btn}
            onPress={() => run('delete', false)}
          >
            <Text style={styles.dangerText}>Delete plan</Text>
          </Pressable>
        </View>
      ) : null}
      {refusal ? (
        <View style={styles.box}>
          <Text style={styles.error}>{refusal.error}</Text>
          <Pressable
            testID={
              refusal.mode === 'delete'
                ? 'companion-plan-delete-force'
                : 'companion-plan-dismiss-force'
            }
            accessibilityRole="button"
            accessibilityHint="Executing runs keep running; only the plan is removed"
            disabled={busy}
            style={styles.btn}
            onPress={() => run(refusal.mode, true)}
          >
            <Text style={styles.dangerText}>
              Force {refusal.mode === 'delete' ? 'delete' : 'dismiss'}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

/** "Clear stale/settled (N)": archives each eligible plan without force; hidden when none. */
export function PlanClearSettledButton({
  count,
  busy,
  onPress,
}: {
  count: number;
  busy: boolean;
  onPress: () => void;
}) {
  if (!count) return null;
  return (
    <Pressable
      testID="companion-plan-clear-settled"
      accessibilityRole="button"
      disabled={busy}
      style={styles.btn}
      onPress={onPress}
    >
      <Text style={styles.btnText}>Clear stale/settled ({count})</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  box: { gap: spacing.xs },
  row: { flexDirection: 'row', gap: spacing.sm },
  btn: {
    alignSelf: 'flex-start',
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  btnText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  dangerText: { color: colors.statusFail, fontSize: fonts.sizeXs, fontWeight: '800' },
  meta: { color: colors.textMuted, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
});
